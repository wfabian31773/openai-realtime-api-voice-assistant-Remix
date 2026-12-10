/**
 * WHAT HAPPENS TO A REQUEST WHEN THE POST FAILS.
 *
 * Until now: nothing. The four queue tools — optical, surgery, tech, records —
 * called `createTicket`, and on a failure returned `{ success: false,
 * retryable: true }`. The payload existed only in that closure, so the moment
 * the tool returned, the request the caller had just spent four minutes giving
 * us was gone. The agent apologised, or retried into the same outage, and
 * nothing anywhere held the ticket.
 *
 * That is not hypothetical. On 2026-08-31 the n8n gateway hit its monthly
 * execution cap at 20:16 UTC and answered every create-ticket with a 200 and a
 * non-JSON body until the URL was flipped the next morning. 286 filing attempts
 * were rejected; 107 distinct requests had to be reconstructed by hand from
 * call transcripts, and 24 of them still cannot be filed.
 *
 * `TicketOutboxService` already existed and already did the durable half of
 * this — it was written for the answering-service path and the queue tools were
 * never wired into it. This is that wiring, and it is deliberately thin: the
 * payload the tool built goes into the outbox exactly as it was going to be
 * POSTed, and comes back out exactly the same (see CREATE_TICKET_PAYLOAD_KIND).
 *
 * TWO THINGS THIS DOES NOT COVER, so nobody reads more into it than it does:
 *
 *  - A caller who hangs up before the filing tool runs at all. Nothing has the
 *    payload in that case, because it was never built. That is the teardown
 *    sweep, and it is a separate piece of work.
 *  - A dead letter. After twelve attempts over ~3.5 hours the entry stops
 *    retrying. The payload is still there and still replayable, but nothing
 *    pages anyone — that is #46, the "tickets filed = 0" alarm, and until it
 *    exists a long outage is still found by a human noticing.
 */
import { withoutRejectedNumbers } from '../tools/rejectedNumberGuard';
import { ticketingApiClient } from '../../server/services/ticketingApiClient';
import { loggableTicketingError } from './loggableTicketingError';
// One-way edge: the registry does not import this module, the tools import both.
import { getTool } from '../tools/registry';
import { createHash } from 'node:crypto';
import { bareReplay, higherPriority, type TicketPriority } from './ticketPriority';
import type { CreateTicketParams, CreateTicketResponse } from '../../server/services/ticketingApiClient';
import { routeSpanishSchedulingToOcs } from './spanishSchedulingToOcs';
import { guardSurgeonTie, refileAfterSurgeonRefusal, type ProviderSpecialtyLookup } from './surgeonTie';

export interface DurableCreateResult extends CreateTicketResponse {
  /** The POST failed and the payload is now persisted; the worker owns it. */
  queued?: boolean;
  outboxId?: string;
  /** The server read the payload and refused it. Retrying changes nothing. */
  terminal?: boolean;
  /**
   * The field the server named, in the SERVER's vocabulary ("surgeon",
   * "office"). Translated to the invoking tool's own name in
   * `postFailureToolResult`, which is where the schema that decides is known.
   */
  missingField?: string;
  /** This call had already filed this ticket; the answer names that ticket. */
  alreadyFiled?: boolean;
  /** What happened to what the repeat carried — see `forwardRepeatFiling`. */
  addition?: RepeatAddition;
  /**
   * The lowest priority the ticket is known to hold after this filing, read
   * from the payload that was actually sent, never from the arguments of the
   * call that asked (Codex P1 on #504). An outbox row still `pending`,
   * `failed` or `sending` keeps its first payload, so a retry that asked for
   * high can send the medium one the row holds. The ticketing app only ever
   * raises a ticket's priority to an incoming one (`appendContactEntry`), so
   * a payload that landed is a floor. Undefined when it is not known, which
   * includes a bare replay (`bareReplay`): a cached answer the app did not
   * add this payload to.
   */
  filedPriority?: TicketPriority;
  /**
   * The department this filing was sent to, after the rules applied here
   * (the Spanish-to-OCS move). A tool names the team from this, never from the
   * department it asked for: a Spanish caller was told "the HVA Hub will follow
   * up" while the ticket filed to the OCS Hub (VA-95897, VA-95946, VA-96056,
   * VA-96067, VA-96085). Undefined on a repeat that answers with a ticket that
   * already exists, whose department this filing did not choose.
   */
  filedDepartmentId?: number;
  /**
   * The ticket came from a payload the outbox already held for this key, not
   * the one this call built, so `filedDepartmentId` is not reported for it.
   */
  sentStoredPayload?: boolean;
  /** The ticket exists but which department holds it is not known here: name no team. */
  filedDepartmentUnknown?: boolean;
}

function sentPriority(p: CreateTicketParams | undefined): TicketPriority | undefined {
  return p?.priority;
}

/**
 * - `added`: the ticketing app put this filing's details on the ticket.
 * - `nothing_new`: the same request as before, or an addition already sent.
 * - `not_confirmed`: sent or queued, and the app did not say it landed.
 */
export type RepeatAddition = 'added' | 'nothing_new' | 'not_confirmed';

/**
 * A REFUSAL IS NOT AN OUTAGE, and putting one in the outbox would be the worse
 * half of this module: it would fill with requests that can never send, trip
 * the filing alarm's outbox plane continuously, and tell the caller their
 * request was recorded when the server had refused it.
 *
 * The rule itself now lives in `./terminalRefusal`, because the outbox worker
 * re-sends these same payloads and needs the identical classification — see
 * that file.
 */
import { isTerminalRefusal, refusedFieldNamed } from './terminalRefusal';

/**
 * The ticketing app's hard-requires, mapped to whatever the INVOKING TOOL
 * actually calls that field.
 *
 * Found by Codex on PR #244, and production had already done it: `detectCrossQueue`
 * routes a request from optical, tech or records into Surgery, the API refuses it
 * with `Missing required information: surgeon` — and only `file_surgery_ticket`
 * has a `surgeon` property. The other three call the same person `provider`, and
 * every filing tool sets `additionalProperties: false`, so an agent told to
 * collect `surgeon` cannot put it anywhere. The caller answers the question and
 * the request still cannot be filed.
 *
 * It is not hypothetical: in the 14 days to 2026-09-01 optical took that refusal
 * on 2 calls (16 POSTs) and tech on 1.
 *
 * Candidates are in preference order and resolved against the tool's own schema.
 * `office` needs no alternatives — all four call it `location` — but it is listed
 * the same way so the next queue to be added is a data change, not a code change.
 */
const REMOTE_FIELD_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  surgeon: ['surgeon', 'provider'],
  office: ['location', 'office'],
  location: ['location', 'office'],
};

/**
 * The name THIS tool would accept for a field the server named, or undefined
 * when it has none — in which case the refusal stays a plain refusal rather
 * than sending the agent after something it cannot submit.
 */
function toolFieldFor(toolName: string | undefined, remoteField: string): string | undefined {
  if (!toolName) return undefined;
  const properties = getTool(toolName)?.input_schema.properties;
  if (!properties) return undefined;
  for (const candidate of REMOTE_FIELD_CANDIDATES[remoteField] ?? [remoteField]) {
    if (candidate in properties) return candidate;
  }
  return undefined;
}

/**
 * The tool's own wording for asking after a field.
 *
 * Read from the registry rather than copied, so the sentence the caller hears
 * when the ticketing app refuses is the same one they hear when our own gate
 * refuses. Returns undefined if the tool or field is unknown — a caller that
 * cannot be asked properly is better asked plainly than not at all.
 */
function askAsFor(toolName: string, field: string): string | undefined {
  const prop = getTool(toolName)?.input_schema.properties[field] as { askAs?: string } | undefined;
  return prop?.askAs;
}

/**
 * The field the SERVER named, in the server's own vocabulary. Translating it
 * happens later, in `postFailureToolResult`, because that is where the tool
 * whose schema decides the answer is known.
 */
export function missingFieldFromError(error?: string): string | undefined {
  const remote = refusedFieldNamed(error);
  return remote && remote in REMOTE_FIELD_CANDIDATES ? remote : undefined;
}

/**
 * A LATER FILING ON THE SAME CALL CARRIES SOMETHING, AND IT USED TO BE DROPPED.
 *
 * The outbox row for a call's key is `sent` once its ticket exists, and every
 * later filing on that call was answered from it — the first ticket's number,
 * with no POST — so whatever the later filing carried reached nobody. Measured
 * on the runtime, 2026-10-20..28, optical + surgery + tech + records: 254 calls
 * ran a second successful filing, 218 of them after the caller spoke again,
 * and in eight sampled calls the agent had told the caller it was adding
 * something (a second callback number, a pharmacy change, the doctor's name,
 * "can they also text?"). On the operator's pack-01 A1 test call
 * (`CAe121c3c176d626e8a679536788e58d63`) it was the office.
 *
 * Now a later filing that differs from what the row holds is sent on, through
 * the outbox under its own row (`<key>-add-<fingerprint>`, so a repeat of the
 * same addition is one row) but with the call's own idempotency key on the
 * payload, which is what makes the ticketing app treat it as the same
 * request: it adds the details to the ticket (ticketing-app #414) and says so
 * in `detailsAdded`. The same request again sends nothing.
 *
 * Never throws: the caller is told about the ticket that exists either way.
 */
export function filingFingerprint(p: CreateTicketParams): string {
  const requesterCallback = /^Requester callback: (\d+)/m.exec(p.callData?.transcript ?? '')?.[1];
  const canonical = JSON.stringify([
    (p.description ?? '').trim().replace(/\s+/g, ' '),
    (p.patientPhone ?? '').replace(/\D/g, '').slice(-10),
    p.priority ?? '',
    p.locationId ?? null,
    p.providerId ?? null,
    (p.locationOfLastVisit ?? '').trim().toLowerCase(),
    (p.lastProviderSeen ?? '').trim().toLowerCase(),
    p.preferredContactMethod ?? '',
    (p.patientEmail ?? '').trim().toLowerCase(),
    // Who the request is about, so a later filing that only adds a name or a
    // date of birth (the records lane can file unnamed first) is sent on, not
    // read as the same request (Codex P1 on #404).
    (p.patientFirstName ?? '').trim().toLowerCase(),
    (p.patientLastName ?? '').trim().toLowerCase(),
    [p.patientBirthYear, p.patientBirthMonth, p.patientBirthDay].map((x) => (x ?? '').trim()).join('-'),
    p.requestorType ?? '',
    (p.requestorName ?? '').trim().toLowerCase(),
    p.requestPathway ?? '',
    p.capClockApplies ?? null,
    // A record matched after the first filing is something new to carry.
    p.validatedPatient?.personId ?? null,
    // The callback extension rides in the staff-only note, not in
    // `patientPhone` (v132), so a later "it's extension 22" is read from there
    // (Codex P2 on #404). Only that line: the rest of the note is not a detail
    // the caller added.
    /^Callback extension: (.+)$/m.exec(p.callData?.transcript ?? '')?.[1]?.trim() ?? '',
    // An outside office's callback rides there too, with `patientPhone` "not
    // provided", so a later direct line from the office is still read as new.
    // Appended only when present, so every other filing keeps its key (Codex P2 on #581).
    ...(requesterCallback ? [requesterCallback] : []),
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}

async function forwardRepeatFiling(
  params: CreateTicketParams,
  outboxKey: string,
  firstOutboxId: string,
  addsDestination = false,
): Promise<{ addition: RepeatAddition; filedPriority?: TicketPriority }> {
  // The first filing's payload landed, so its priority is a floor, unless the
  // app answered that send with a bare replay, which the row records
  // (`storedFiling`; github-actions P1 on #504, head `5065f2d4`). An addition
  // raises it only once the app confirms the addition reached the ticket
  // (`detailsAdded`), and then to the addition's priority at most.
  let firstPriority: TicketPriority | undefined;
  try {
    const { TicketOutboxService, wrapCreateTicketPayload } = await import('./ticketOutboxService');
    const first = await TicketOutboxService.storedFiling(firstOutboxId);
    firstPriority = first.priority;
    const fingerprint = filingFingerprint(params);
    if (first.params && filingFingerprint(first.params) === fingerprint) {
      return { addition: 'nothing_new', filedPriority: firstPriority };
    }

    const write = await TicketOutboxService.writeToOutbox(
      wrapCreateTicketPayload(params),
      `${outboxKey}-add-${fingerprint}`,
    );
    if (write.alreadyExists && write.status === 'sent') {
      // This addition was sent before, perhaps by the worker after a live
      // attempt failed. Its row records whether the app confirmed it, so a
      // confirmed high addition is not reported as the first row's medium
      // (github-actions P2 on #504, head `07e615b6`).
      const added = await TicketOutboxService.storedFiling(write.outboxId);
      return { addition: 'nothing_new', filedPriority: higherPriority(firstPriority, added.priority) };
    }

    const sent = await TicketOutboxService.attemptSend(write.outboxId, { liveCaller: true });
    if (sent.success && sent.detailsAdded === true) {
      // The row is keyed on this payload's fingerprint, which carries its
      // priority, so what it sent asked for `params.priority`.
      return { addition: 'added', filedPriority: higherPriority(firstPriority, sentPriority(params)) };
    }
    if (sent.success && sent.cached === true && sent.detailsAdded === false) {
      // v313 (VA-96098): a records destination given after filing is new by
      // construction, so the app saying "nothing to add" is not the truth the
      // model may repeat. It is carried by the staff note instead
      // (`callbackExtensionNote.ts`), and the model hears not_confirmed:
      // "the team will see it in the record of this call", never "already filed,
      // nothing to add", which told the caller the address could not be taken.
      if (addsDestination) {
        console.info('[TICKET OUTBOX] a destination given after filing was not taken as an addition; the staff note carries it');
        return { addition: 'not_confirmed', filedPriority: firstPriority };
      }
      return { addition: 'nothing_new', filedPriority: firstPriority };
    }
    console.info(
      `[TICKET OUTBOX] a later filing on this call was ${sent.success ? 'sent' : 'queued'} ` +
        'and the ticketing app did not confirm it reached the ticket',
    );
    return { addition: 'not_confirmed', filedPriority: firstPriority };
  } catch {
    console.error('[TICKET OUTBOX] a later filing on this call could not be persisted');
    return { addition: 'not_confirmed', filedPriority: firstPriority };
  }
}

/**
 * The priority an outbox row's send confirmed, read from the row whoever sent
 * it. The row records the app's verdict on its own send (`priorityUnconfirmed`),
 * and only an explicit confirmation counts (`storedFiling`). Read even for a
 * row this call has just written: the worker can claim and send it first, and
 * the live attempt then answers with no replay metadata, so this filing's own
 * payload is not evidence of what the app did (github-actions P1 on #504, head
 * `670eef2a`). A row that cannot be read confirms nothing.
 */
async function heldPriority(write: { outboxId: string }): Promise<TicketPriority | undefined> {
  try {
    const { TicketOutboxService } = await import('./ticketOutboxService');
    return (await TicketOutboxService.storedFiling(write.outboxId)).priority;
  } catch {
    return undefined;
  }
}

/**
 * What a filing tool tells the model when the call had already filed. One
 * copy for the four queue tools. Spread LAST over the tool's success result,
 * so its `message` replaces the "read the ticket number back" line: the A1
 * agent, handed that line a second time, told the caller "that's the same
 * ticket" out loud.
 */
export function repeatFilingFields(res: DurableCreateResult, extraFix?: string): Record<string, unknown> {
  if (!res.alreadyFiled) return {};
  const fields = repeatFilingCopy(res);
  return extraFix ? { ...fields, fix: `${String(fields.fix)} ${extraFix}` } : fields;
}

/** The repeat-filing copy itself; `extraFix` is the calling tool's own addition. */
function repeatFilingCopy(res: DurableCreateResult): Record<string, unknown> {
  const n = res.ticketNumber;
  if (res.addition === 'added') {
    return {
      already_filed: true,
      details_added: true,
      message: `Added to ${n}.`,
      fix:
        `This was added to the request already filed on this call as ${n}. Tell the caller it is ` +
        'added to that same request. It is not a new ticket: do not read the number again unless ' +
        'they ask, and do not call it a second or new ticket.',
    };
  }
  if (res.addition === 'not_confirmed') {
    return {
      already_filed: true,
      details_added: false,
      message: `Already filed as ${n}.`,
      fix:
        `The request is filed as ${n}, but the ticket system did not confirm this addition reached ` +
        'the ticket. Do not say it was added to the ticket. You may say the team will see it in the ' +
        'record of this call. Do not file again.',
    };
  }
  return {
    already_filed: true,
    details_added: false,
    message: `Already filed as ${n}.`,
    fix:
      `This request was already filed on this call as ${n}, and the ticket system found nothing in ` +
      'this filing to add to it. Do not file ' +
      'it again, and do not tell the caller it is the same or a second ticket. If they have not ' +
      'heard the number yet, read it once; otherwise carry on with the call.',
  };
}

/**
 * Persist keyed filings before posting so the staff-only note can be restored
 * even if the process stops before call finalization. Unkeyed filings retain
 * the existing POST-first path because they cannot safely be deduplicated.
 *
 * Never throws — a filing tool that throws is a call that ends badly, and the
 * whole point of this function is to be the thing that does not lose the
 * request.
 */
export interface DurableFilingOptions {
  /**
   * The description this filer would send after a refusal (the teardown
   * sweep's placeholder). Held with the outbox row, never sent with `params`,
   * so a payload refused on its replay after an outage still files (v205).
   */
  refusalFallbackDescription?: string;
  /**
   * v313: "skip" leaves a department-2 payload as sent — no guard refile and
   * no refile after a surgeon refusal. Only the setup-failure floor sets it:
   * nobody was heard, so there is no other need to file by (VA-95996).
   */
  surgeonTie?: 'skip';
  /** Tests only: the ticketing app's provider-specialty answer (surgeonTie.ts). */
  specialtyLookup?: ProviderSpecialtyLookup;
  /**
   * v313: this filing carries a records destination the call's first filing
   * lacked (VA-96098). A repeat the app does not take as an addition is then
   * reported as not confirmed, never as nothing new; see forwardRepeatFiling.
   */
  addsDestination?: boolean;
}

/**
 * v307: A SURGERY TICKET NEEDS A SURGEON ON EVERY LINE (surgeonTie.ts). Before
 * anything is written or sent, a department-2 payload loses an optometrist
 * provider and, with the ask spent and no surgeon, refiles as an appointment
 * request. After the app refuses one for its surgeon on a line that cannot
 * ask (all but the surgery line), it refiles the same way, once. The Spanish
 * rule below then reads the refiled department, as it does for #562's.
 */
export async function createTicketDurable(
  requested: CreateTicketParams,
  options: DurableFilingOptions = {},
): Promise<DurableCreateResult> {
  // #577: sanitized BEFORE the outbox stores it, so a retry from another process
  // or after the call's record expired never sends a rejected number (Codex P1, 8be0a3aa).
  requested = withoutRejectedNumbers(requested, { stripCallerPhone: false });
  if (options.surgeonTie === 'skip') return fileOnce(requested, options);
  const tied = await guardSurgeonTie(requested, { lookup: options.specialtyLookup });
  const res = await fileOnce(tied.params, options);
  if (res.success || !res.terminal) return res;
  const refiled = refileAfterSurgeonRefusal(tied.params, res.missingField);
  return refiled ? fileOnce(refiled, options) : res;
}

async function fileOnce(
  requested: CreateTicketParams,
  options: DurableFilingOptions,
): Promise<DurableCreateResult> {
  const params = routeSpanishSchedulingToOcs(requested).params;
  const res = await fileRouted(params, options);
  if (!res.success || !res.ticketNumber || res.alreadyFiled) return res;
  // A stored outbox payload, or the app's cached answer for this key, may carry
  // an earlier department than this request's (Codex P2s on #584): the tool
  // then names no team rather than guess.
  if (res.sentStoredPayload || res.cached === true) return { ...res, filedDepartmentUnknown: true };
  return { ...res, filedDepartmentId: params.departmentId };
}

async function fileRouted(
  params: CreateTicketParams,
  options: DurableFilingOptions,
): Promise<DurableCreateResult> {
  /**
   * v297: a Spanish-speaking caller's appointment or consult files to the OCS
   * Hub (ticketing-app routing table R-028 / R-038), whichever line took it.
   * Here, before the outbox write, so a replay carries the same department.
   * Urgent filings and English calls come back unchanged (spanishSchedulingToOcs.ts).
   * Applied in `fileOnce`, which reports the department it chose.
   */
  /**
   * v279: every first filing carries the routing exit. `wrapCreateTicketPayload`
   * keeps it only on an Optical or Surgery payload that has not taken the exit
   * already, and the outbox uses it only when the worker's replay is refused
   * for that department's office or surgeon. A later filing on the call
   * (`forwardRepeatFiling`) carries none: it adds to a ticket that exists.
   */
  const fallback = {
    ...(options.refusalFallbackDescription ? { description: options.refusalFallbackDescription } : {}),
    routingExit: true,
  };
  const sid = params.callData?.callSid;
  const key = params.idempotencyKey;
  const scoped = sid && key && new RegExp(`^call-${sid}-p\\d{1,3}$`).test(key);
  if (sid && /^CA[0-9a-f]{32}$/i.test(sid) && key && (scoped || key === `call-${sid}`)) {
    let outboxId: string | undefined;
    try {
      const { TicketOutboxService, wrapCreateTicketPayload } = await import('./ticketOutboxService');
      const write = await TicketOutboxService.writeToOutbox(wrapCreateTicketPayload(params, fallback), key.slice(5));
      outboxId = write.outboxId;
      if (write.alreadyExists && write.status === 'sent' && write.ticketNumber) {
        const { addition, filedPriority } = await forwardRepeatFiling(params, key.slice(5), write.outboxId, options.addsDestination === true);
        return { success: true, ticketNumber: write.ticketNumber, alreadyFiled: true, addition, filedPriority };
      }
      const sent = await TicketOutboxService.attemptSend(write.outboxId, { liveCaller: true });
      if (sent.success && sent.ticketNumber) {
        // A row that already existed sends its STORED payload, which may predate
        // this request's department (Codex P2 on #584): name no department then.
        return {
          ...sent,
          filedPriority: bareReplay(sent) ? undefined : await heldPriority(write),
          ...(write.alreadyExists ? { sentStoredPayload: true } : {}),
        };
      }
      if (sent.terminal) return { ...sent, queued: false, missingField: missingFieldFromError(sent.error) };
      console.error(
        `[TICKET OUTBOX] Immediate filing failed: ${loggableTicketingError(sent.error, sent.statusCode)} — ` +
          'the persisted filing will be retried',
      );
      return { ...sent, queued: true };
    } catch {
      if (outboxId) {
        // The worker can reclaim a failed or interrupted send using this key.
        console.error('[TICKET OUTBOX] Immediate send failed; the persisted filing will be retried');
        return { success: false, queued: true, outboxId, error: 'ticket send unavailable' };
      }
      console.error('[TICKET OUTBOX] Could not persist the ticket before filing');
      return { success: false, queued: false, error: 'ticket persistence unavailable' };
    }
  }
  const res = await ticketingApiClient.createTicket(params);
  if (res.success && res.ticketNumber) {
    return { ...res, filedPriority: bareReplay(res) ? undefined : sentPriority(params) };
  }

  const agent = params.callData?.agentUsed ?? 'unknown';

  if (isTerminalRefusal(res.statusCode)) {
    const missingField = missingFieldFromError(res.error);
    // The app's refusal text is NOT printed: it can name the office on the
    // patient's record (`Location "<office>" not found`, v116 — Codex thread
    // PRRT_kwDORVukLs6vzaiN on #371). A missing FIELD name is safe and is the
    // part the console line is read for.
    const reason = missingField
      ? `missing ${missingField}`
      : res.error ? 'reason withheld (the app\'s text can name the patient\'s office)' : 'no reason given';
    console.warn(
      `[TICKET FILING] ${agent}: create-ticket REFUSED the payload (HTTP ${res.statusCode}) — ` +
        `${reason}. Not queued: retrying cannot change a refusal.`,
    );
    return { ...res, queued: false, terminal: true, missingField };
  }

  /**
   * The outbox key IS the API idempotency key, deliberately.
   *
   * The tools set `idempotencyKey: call-<sid>` only when the sid is a real
   * Twilio CallSid — `isTwilioCallSid` refuses the sentinels ("unknown",
   * "latest") that a retry can carry. Deriving the outbox key from the same
   * field rather than from `callData.callSid` inherits that guard: a sentinel
   * would produce the key `call-unknown`, which is unique across the whole
   * table, so the SECOND caller to fail on a sentinel sid would hit
   * onConflictDoNothing and have their request silently dropped — this
   * function's exact failure mode, reintroduced by its own de-duplication.
   *
   * No key means an unkeyed row, which is right: it is still persisted, still
   * retried, and simply not deduplicated.
   */
  const keyedCallSid = params.idempotencyKey?.startsWith('call-')
    ? params.idempotencyKey.slice('call-'.length)
    : undefined;

  console.error(
    `[TICKET OUTBOX] ✗ create-ticket FAILED for ${agent} ` +
      `(dept ${params.departmentId}/${params.requestTypeId ?? 'none'}/${params.requestReasonId ?? 'none'}) — ` +
      `capturing the request. Cause: ${loggableTicketingError(res.error, res.statusCode)}`,
  );

  try {
    // Imported here, not at the top: this module is on the tool path, and the
    // outbox pulls in the database. Tests that never fail a POST must not need
    // a DATABASE_URL to file a ticket.
    const { TicketOutboxService, wrapCreateTicketPayload } = await import('./ticketOutboxService');
    const write = await TicketOutboxService.writeToOutbox(wrapCreateTicketPayload(params, fallback), keyedCallSid);

    // An earlier attempt on this same call may already have gone out — the
    // worker retries every 60s, and a caller repeating themselves can drive a
    // second tool call. Give the caller the number rather than a second ticket.
    if (write.alreadyExists && write.status === 'sent' && write.ticketNumber) {
      console.info(
        `[TICKET OUTBOX] ✓ ${agent} request ${write.outboxId} was already sent as ${write.ticketNumber}`,
      );
      return { success: true, ticketNumber: write.ticketNumber, sentStoredPayload: true };
    }

    console.info(
      `[TICKET OUTBOX] ✓ CAPTURED ${agent} request as ${write.outboxId}` +
        `${write.alreadyExists ? ` (already held, status ${write.status})` : ''} — the worker will retry it`,
    );
    return { ...res, queued: true, outboxId: write.outboxId };
  } catch (err) {
    // Both the ticketing API and our own database are unreachable. There is
    // nowhere left to put this, and the only honest thing is to say so loudly
    // and let the tool refuse.
    console.error(
      `[TICKET OUTBOX] ✗✗ CAPTURE FAILED for ${agent} — the request is NOT persisted anywhere:`,
      err,
    );
    return { ...res, queued: false };
  }
}

/**
 * What the agent is told when the POST failed.
 *
 * Two outcomes, and the caller hears a different sentence for each, because
 * they are genuinely different situations.
 *
 * Standing instruction 10 — *"Nobody is told to call back"* — is why the queued
 * message does not offer that as the remedy. The request is taken; the ticket
 * number is the only thing missing, and it is not the caller's problem.
 *
 * There is no ticket number to read back, so the message says so explicitly.
 * A model handed "recorded" with no number will invent one if nothing stops it.
 */
export function postFailureToolResult(res: DurableCreateResult, toolName?: string) {
  /**
   * A refusal becomes a QUESTION, not a retry.
   *
   * The ticketing app enforces its own hard-requires — a surgery ticket needs
   * a surgeon, an optical ticket needs an office — and until now the agent was
   * told `retryable: true` and sent the same payload again. 602 POSTs across
   * 181 surgery calls in a fortnight, all identical, all refused.
   *
   * The wording comes from the tool's own `askAs`, so what the caller hears is
   * the sentence the library already teaches for that field rather than a
   * second one written here. Standing instruction 10 is why the fallback still
   * asks rather than deferring the caller.
   */
  if (res.terminal) {
    // The server's word for the field, translated into this tool's own — see
    // toolFieldFor. A field the tool has no property for is not askable, so it
    // falls through to the plain refusal below rather than sending the agent
    // after something `additionalProperties: false` will reject.
    const field = res.missingField ? toolFieldFor(toolName, res.missingField) : undefined;
    if (field) {
      const asked = askAsFor(toolName!, field);
      return {
        success: false as const,
        missingFields: [field],
        message: asked ?? `Can you tell me the ${field}?`,
      };
    }
    return {
      success: false as const,
      // Never the app's own text: a tool result's `error` is printed by the
      // adapter (`[TOOLS] ← … error:`) and persisted by `tool_timeline`, and
      // the app's text can name the office on the patient's record
      // (v116 — Codex thread PRRT_kwDORVukLs6vzltO on #371).
      error: res.error
        ? loggableTicketingError(res.error, res.statusCode)
        : 'the ticketing system refused this request',
      // Deliberately NOT retryable: the server read it and said no.
      retryable: false,
    };
  }

  if (res.queued) {
    return {
      success: true as const,
      filed_pending: true,
      message:
        'Their request has been recorded and our team will follow up. Say that. ' +
        'There is no ticket number yet — do not read one back, do not invent one, ' +
        'and do not ask them to call back.',
    };
  }
  return {
    success: false as const,
    // Same rule as the refusal above: the far side's text never becomes a
    // tool result.
    error: res.error ? loggableTicketingError(res.error, res.statusCode) : 'ticket creation failed',
    retryable: true,
  };
}
