import { heldAppointmentAnswered } from './heldAppointmentAsk';
import { ticketIdentityFields } from './ticketIdentity';
import { recordsLineDestination, withoutRecordsSubjects } from './recordsAsk';
import {
  recordsLinePurpose, recordsRequestText, recordsLineRedirect, recordsWorkNotAccess, type RecordsWorkNotAccess,
} from '../../shared/records-request-intent';
import { callerUtterances } from '../services/symptomCorroboration';
/**
 * The tools a Medical Records agent needs, and nothing else.
 *
 * WHAT IS DIFFERENT FROM THE OTHER QUEUES
 *
 *   Optical hard-requires a LOCATION, because one optician per office is the
 *   assignment rule. Tech Support asks for the PRESCRIBER, because somebody has
 *   to sign a prescription. Medical Records turns on two different facts:
 *
 *     WHO IS ASKING     a patient, a clinic, a health plan, an attorney
 *     WHERE IT GOES     a fax number, an office, an address, or the patient
 *
 *   Those two decide the paperwork, and both are routinely lost between the
 *   call and the ticket. Neither is a gate — a records request that arrives
 *   needing a callback is recoverable; a caller turned away is not.
 *
 * WHAT THIS AGENT MUST NOT DO
 *
 *   Release of records requires a signed authorization. Staff say so inside
 *   these tickets — "Please advise the patient that a signed Auth for Release
 *   of Medical Records is required". The agent takes the request and says the
 *   records team will follow up with what is needed. It does NOT quote the
 *   requirement as procedure, does not promise anything will be sent by any
 *   date, and never reads a record back to anyone.
 *
 *   OPEN QUESTION FOR THE OPERATOR, deliberately not invented here: should the
 *   agent proactively tell a caller an authorization form is coming? The
 *   ticket text shows staff doing it, which is evidence of practice but not an
 *   instruction to an agent.
 *
 * NO HANDOFF. Operator ruling 2026-08-12: only PCP and Scheduling transfer.
 */
import { registerDraftCorrector } from './draftedRequest';
import { registerTool, missing, refuseDob, dobRefusalCopy, type ToolResult } from './registry';
import {
  EMAIL_ASK,
  EMAIL_FIELD_DESCRIPTION,
  LAST_NAME_ASK,
  LAST_NAME_FIELD_DESCRIPTION,
} from './contactCaptureGuidance';
import { str, isTwilioCallSid, normalizePhone } from './sharedPatientTools';
import { splitCallbackExtension } from '../utils/phone';
import { decideDobEscape, dobStatusNote, dobEscapeMarker, type DobStatus } from './dobEscape';
import { createTicketDurable, postFailureToolResult, repeatFilingFields } from '../services/durableTicketFiling';
import { SWEPT_TICKET_DESCRIPTION } from '../runtime/requestSweep';
import { otherReasonFor } from './otherReason';
import { loggableLookupError } from '../services/loggableTicketingError';
import { verifiedDobFor, verifiedIdentityFor } from './verifiedIdentity';
import { spokenDobAnywhereFor } from './spokenDob';
import { recordsDeliveryHeard } from './spokenRecordsDelivery';
import { RECORDS_FILES_WITHOUT_DOB } from '../config/surgeryIntakeRules';
import { assessUrgentSymptom, onsetClarifyResult, urgentSymptomOnLine, URGENT_FILING_REASON } from '../services/urgentSymptomOnLine';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import { RECORDS_REQUEST } from '../services/afterHoursEscalationGate';
import type { QueueRedirect } from './queueRouting';
import {
  DELIVERY_METHOD_QUESTION,
  DELIVERY_DESTINATION_QUESTION,
  normalizeDeliveryMethod,
  caseDeliveryMethod,
  deliveryLine,
} from './recordsDeliveryMethod';
import {
  gateRefusalsSoFar, gateRefusalAgeMs, noteGateRefusal, noteCallFact, callFactNoted,
  noteCallValue, callValue, forgetCallValue,
  PATIENT_NAME_ASKED_FACT,
} from './gateAttempts';
import { decideCallback, callbackAlternateLine, PHONE_NOT_PROVIDED, REJECTED_NUMBER_NOTE } from './callbackConfirm';

/**
 * The per-patient suffix PCP passes for a call's second and later patients.
 * Only the `-p<n>` shape is accepted, so nothing else can reach a key.
 */
export function patientScope(value: unknown): string {
  return typeof value === 'string' && /^-p\d{1,3}$/.test(value) ? value : '';
}

/**
 * Correct a model's invented records summary only from an actual caller request.
 * An employer or a surname containing a queue word is not contrary evidence.
 * Keep turn boundaries: identity answers must not become the request/SMS body.
 * A PCP patient scope owns its own narrative, independent of the other patients.
 */
function requestDescription(input: Record<string, unknown>): string {
  const supplied = recordsRequestText(str(input.request_description));
  if (patientScope(input.patient_scope) || recordsLinePurpose(supplied) !== 'records') return supplied;
  const turns = callerUtterances(str(input.call_sid));
  if (recordsLinePurpose(turns.join('\n')) === 'records') return supplied;
  const requests = turns.filter(turn => {
    const purpose = recordsLinePurpose(turn);
    return purpose !== 'unknown' && purpose !== 'records'
      && /\b(?:need|want|would like|please|question|what time|when|how|can you|has my|reschedul\w*|schedul\w*|cancel\w*|confirm\w*|reprogram\w*|necesit\w*|quiero|cambiar)\b/i.test(turn);
  });
  return requests.length ? recordsRequestText(requests.join('\n')) : supplied;
}

registerDraftCorrector('file_records_ticket', requestDescription);
registerDraftCorrector('classify_records_request', requestDescription);

// ---------------------------------------------------------------- what kind

/**
 * HOW OFTEN THIS LINE MAY ASK BEFORE IT FILES ANYWAY.
 *
 * Operator, 2026-09-27, approving the records-line review's points 2 and 3:
 * *"go ahead and flip records to the runtime and the other 5 points."*
 *
 * Measured over 09-08..09-25 on the records line (RECORDS-LINE-REVIEW-20260927):
 * 21 real conversations were refused by this tool and never filed — eleven
 * for a NAME (`first_name`+`last_name` were `required`, so `validateInput`
 * refused before the handler could look at anything, and there was no escape
 * of any kind), five for the on-clock `deliver_to`/`date_range` gate (whose
 * only exit, `on_clock_ask_exhausted`, was opt-in and PCP-only by design),
 * one for a date of birth (whose escape already existed and was working).
 * Twenty of the twenty-one lasted ninety seconds or more. On the old core
 * nothing sweeps them up afterwards.
 *
 * ONE is a judgement, and it is the same one `decideDobEscape` made on
 * 2026-09-04 and `RESOLVE_ASK_LIMIT` made on 2026-09-10: the tool asks, the
 * caller answers or does not, and the second invocation files with the gap
 * written on the ticket rather than refusing again. The measured shape on
 * these lanes is that the second invocation often never comes at all (42 of
 * 75 refusals were the last tool event of their call), which is the
 * argument for the runtime's teardown sweep, not for a second ask here.
 *
 * Keyed on the CallSid through `gateAttempts`, so a sentinel or missing SID
 * keeps the old ask-every-time behaviour rather than sharing a counter
 * across calls.
 */
export const RECORDS_ASK_LIMIT = 1;
const RECORDS_TOOL = 'file_records_ticket';
const PATIENT_NAME_ASK = 'patient_name';
/**
 * The name is asked one field per question (RULE ZERO 2b): the first name
 * first, then the last name. Each budget belongs to the field asked
 * (Codex P2 x2 on #551): PATIENT_NAME_ASK is the first-name question, spent
 * whenever the first name is missing; PATIENT_NAME_HALF_ASK is the last-name
 * question, spent once the first name is in hand. A caller who answers the
 * first question is asked the second; one who never gives the first name is
 * asked for it once.
 */
const PATIENT_NAME_HALF_ASK = 'patient_name_half';
/**
 * v313: THE DESTINATION AND THE DATES ARE TWO QUESTIONS, EACH WITH ITS OWN ASK.
 *
 * They were one ask, `on_clock_fields`, put as one compound question ("where
 * should these be sent, and which dates do you need covered?"). VA-96098
 * (2026-12-09, v309): the caller answered the dates, the one ask was spent,
 * and the next invocation filed "Send to: NOT CAPTURED" about an email
 * request whose address the caller gave a turn later. 8 of 239 email or fax
 * records tickets in the 30 days to 2026-12-10 carry the same mismatch. Now
 * the destination is asked on its own, and only that question spends the
 * destination's ask; the dates are asked after it, on their own. Keyed per
 * method, like the off-clock ask: a caller who switches from fax to email is
 * asked for the address, which is a different question.
 */
const ON_CLOCK_DESTINATION_ASK = 'on_clock_deliver_to';
const ON_CLOCK_DATES_ASK = 'on_clock_date_range';
const DATES_MISSING_AT_DESTINATION_ASK = 'dates_missing_when_asked';
const DESTINATION_REASKED = 'reasked';
const FORM_EMAIL_ASK = 'form_email';
const FORM_CHANNEL_ASK = 'form_channel';
const DELIVERY_METHOD_ASK = 'delivery_method';
const DELIVERY_DESTINATION_ASK = 'delivery_destination';

/**
 * A REFUSAL NOTED LESS THAN THIS LONG AGO WAS NOTED FOR A BATCH SIBLING, NOT
 * FOR A TURN THE CALLER HAS HAD.
 *
 * Codex P1 on #338, and it is the surgeon-claim shape (v57) on a new ask: when
 * the model emits two `file_records_ticket` calls in ONE response, the runtime
 * dispatches them side by side, the first notes the channel ask, and the
 * sibling reads it as spent milliseconds later — before the refusal has been
 * returned, let alone spoken — so under the first v79 build it defaulted to a
 * text and filed before the caller had answered the question. Measured on the
 * records lane's first runtime day (2026-09-27 19:00 → 09-28 22:00 UTC), the
 * gaps between consecutive `file_records_ticket` events on one call: FOURTEEN
 * sibling gaps of 3 · 12 · 16 · 19 · 21 · 80 · 87 · 103 · 111 · 221 · 468 ·
 * 625 · 702 · 1,178 ms (end-to-end, so an upper bound on how far apart two
 * siblings START), then NOTHING until the first genuine re-ask at 4,807 ms;
 * the rest run 5 s → 6 min. The two populations do not touch, and 2 s sits in
 * the gap with room either side. A sibling inside the window is answered with
 * the SAME question and spends no second ask; only an invocation past it is
 * the model coming back with no answer, which is the fallback v79 built. It
 * is NOT the serialisation v57 tried and withdrew after six review rounds —
 * nothing here waits on anything, so nothing can interleave.
 *
 * SCOPED TO THE TWO FORM ASKS AND THE NAME ASK. The on-clock ask keeps
 * spending on a sibling: its fallback FILES the request with NOT CAPTURED,
 * which is the direction a records request must err in. The form asks'
 * fallback SENDS something, to a channel the caller has not chosen. The name
 * ask joined 2026-12-04 (Codex P2 on #551): its fallback is now a final
 * refusal (no name, no ticket or case), so a batched duplicate must not reach
 * it before the caller has heard the question.
 */
export const ASK_BATCH_WINDOW_MS = 2_000;

type FormAsk = 'ask' | 'sibling' | 'spent';

/**
 * Ask (and spend the one ask), answer a batched sibling with the same question
 * (spending nothing), or fall back. Sync by design — see ASK_BATCH_WINDOW_MS.
 */
function formAskOutcome(callSid: string | undefined, field: string): FormAsk {
  if (gateRefusalsSoFar(callSid, RECORDS_TOOL, field) < RECORDS_ASK_LIMIT) {
    noteGateRefusal(callSid, RECORDS_TOOL, field);
    return 'ask';
  }
  const age = gateRefusalAgeMs(callSid, RECORDS_TOOL, field);
  if (age !== undefined && age < ASK_BATCH_WINDOW_MS) {
    console.warn(
      `[RECORDS] a batched sibling of the ${field} ask, ${age}ms after it — answered with the same ` +
        `question, nothing spent (${callSid || 'no sid'})`,
    );
    return 'sibling';
  }
  return 'spent';
}
/** Per-call latch: a records request has been filed on this call, so a re-send has something to re-send. */
const RECORDS_FILED_FACT = 'records_ticket_filed';
/**
 * v313: the records request filed on this call went out with no destination.
 * A later filing on the call that carries one (VA-96098: the address came a
 * turn after the ticket) writes it as its own staff-note line, which the
 * post-call sync carries onto the ticket (`callbackExtensionNote.ts`) whether
 * or not the ticketing app took the repeat filing as an addition.
 */
const RECORDS_FILED_NO_DESTINATION_FACT = 'records_ticket_filed_no_destination';
/** The staff-note line a destination given after filing travels on. */
export const DESTINATION_AFTER_FILING_PREFIX = 'Records send to (given after filing): ';
/** One line, bounded: a staff-note line is read by a regex that stops at the line break. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200);
/**
 * The signing link already went out on this call, by this channel. A repeat
 * filing reads it so it never tells the model to send the link again: a
 * re-send mints a new single-use token and kills the link the caller has
 * (Codex P2 on #404).
 */
const RECORDS_FORM_SENT_FACT = 'records_form_sent';

/**
 * Per-call latch: the request filed on this call was ROUTED OUT of Medical
 * Records (an appointment, a glasses order), so no signing form applies to it.
 *
 * The prompt tells the model to offer the link once classify_records_request
 * confirms a records request, and the route out is only decided at filing — so
 * the model can have offered a link the ticket can never carry. Measured
 * 2026-09-28..10-19 on the records lane: 24 of 462 calls were routed away, 8 of
 * those 24 were offered a signing link, and 3 then heard "the records team
 * will send the form to you instead" from a re-send the ticketing app had
 * correctly refused (CAcd3cb871e27852961800131082473100 to Optical,
 * CA84db2ea14706c3594cd31b1293f53c58 to the HVA Hub). Kept apart from
 * RECORDS_FILED_FACT so the re-send can refuse with the true reason instead of
 * asking the app and repeating a promise nobody will keep.
 */
const RECORDS_ROUTED_AWAY_FACT = 'records_ticket_routed_away';

/**
 * Per-call latch: the request filed on this call READ as another team's but
 * was KEPT in Medical Records because it carries no patient name (v127), so no
 * signing form applies to it either. Its own fact, because the routed-away
 * refusal's true line — "this request went to another team" — is false here.
 */
const RECORDS_HELD_NO_FORM_FACT = 'records_ticket_held_no_form';

/**
 * Per-call latch: the filing on this call was REFUSED by the ticketing app and
 * logged instead as a general Medical Records recovery ticket (v127, Codex P2
 * on #376). No link can go out from this call — the app never opened the case
 * the form belongs to — but a person classifies the ticket and a patient's
 * request still gets its form from the records team, so "no form to sign"
 * would be false here.
 */
const RECORDS_RECOVERED_FACT = 'records_ticket_recovered_after_refusal';

/**
 * THE HALVES OF THE NAME THIS CALL HAS ALREADY HANDED THE TOOL — v127.
 *
 * CA63467308b45e3e7f9118cde1b67be7bf, 2026-10-26: the caller spelled the
 * patient's last name, gave the date of birth twice, and gave the first name
 * later, and the create-ticket POST carried neither name. Each invocation of
 * this tool saw only its own arguments, so a name given in two parts could
 * arrive as two halves in two invocations; and once the one name ask was
 * spent, the handler blanked a half name to nothing (the app takes both names
 * or, on Medical Records, neither). A name the caller gave and the model
 * relayed was lost inside the tool.
 *
 * So a half the model passes is kept for the call (RULE ZERO 2c: carry the
 * answer forward so it is never asked again) and fills the other half's gap on
 * a later invocation. Only a gap — a half the model sends again replaces it,
 * because the caller corrected it. Scoped by `patient_scope` so PCP's second
 * patient never inherits the first one's surname, and forgotten once the
 * request files.
 */
const NAME_CARRY_FIRST = 'records_first_name';
const NAME_CARRY_LAST = 'records_last_name';

function carryNameHalves(
  callSid: string,
  scope: string,
  first: string,
  last: string,
): { first: string; last: string } {
  const firstKey = `${NAME_CARRY_FIRST}${scope}`;
  const lastKey = `${NAME_CARRY_LAST}${scope}`;
  if (first) noteCallValue(callSid, firstKey, first);
  if (last) noteCallValue(callSid, lastKey, last);
  return {
    first: first || callValue(callSid, firstKey) || '',
    last: last || callValue(callSid, lastKey) || '',
  };
}

function forgetNameHalves(callSid: string, scope: string): void {
  forgetCallValue(callSid, `${NAME_CARRY_FIRST}${scope}`);
  forgetCallValue(callSid, `${NAME_CARRY_LAST}${scope}`);
}

/**
 * WHAT HAPPENS WHEN THE TICKETING APP REFUSES THE FILING — v127.
 *
 * The refusal used to come back as `HTTP 400 (response text withheld …)` and
 * nothing else, so the model improvised a line for the caller — on the seven
 * records-lane calls of 2026-10-12..10-26, that the system was not accepting
 * the entry, and on CA63467308b45e3e7f9118cde1b67be7bf *"I'd recommend calling
 * back shortly so we can get it filed"*: standing instruction 10, *nobody is
 * told to call back*, broken by a sentence the code never wrote.
 *
 * THE REQUEST IS LOGGED BEFORE THE CALLER IS TOLD IT IS (Codex P2 on #376).
 * The first version of this answer told the model "nothing is lost … will be
 * logged" and persisted nothing: a terminal refusal bypasses the outbox, and
 * the teardown sweep is no guarantee — it skips a call where
 * `check_open_tickets` found an existing ticket, a call whose caller said
 * only their name, and every lane but records. So a refusal now files a
 * RECOVERY ticket in Medical Records first, in the shape the teardown sweep
 * has filed nameless records requests in since 2026-09-27 (department 16, its
 * own "Other - See Description", no name, the sweep's SMS-safe description,
 * everything from the call on the staff side), on the same idempotency key, so
 * the sweep and this collapse to one ticket. Only a recovery the app took —
 * or the outbox holds — earns the assurance. If the recovery is refused too,
 * the model is told the truth: nothing was logged.
 *
 * Both in `fix`, never in `message` (v43): they are instructions to the model.
 */
export const RECOVERED_AFTER_REFUSAL_FIX =
  'The ticketing system turned the first filing down, so this request was logged as a general ' +
  'ticket for the Medical Records team instead, who will route it. Nothing the caller can say ' +
  'would change the refusal, so do not ask them to repeat anything, do not call ' +
  'file_records_ticket again, and do not tell them the system is not accepting it. No link goes ' +
  'out from this call: do not offer one, do not ask text or email, and do not call ' +
  'send_records_form; if you already offered a link, tell the caller the team will follow up ' +
  'about it. Tell the caller their request has been taken and the team will follow up with them. ' +
  'Never tell them to call back.';

/**
 * A NAMELESS RECORDS REQUEST ENDS WITHOUT "CALL BACK". Wayne, 2026-12-16
 * (card, "No ticket, but stop 'call back'"): a health plan or other third
 * party that will not name the patient (Optum, Humana, Blue Shield cite HIPAA
 * on a recorded line) still gets no ticket, but is never told to call back
 * with the name. Observatory `records:actionable_request_needs_ticket` (brief
 * of 2026-12-14): 11 of 114 health-plan records calls in the 30 days to
 * 2026-12-16 were not filed; on them the model improvised "if you can call
 * back with that information", "share it with a live representative when one
 * is available" and "it's captured in this call's recording for the team".
 */
export const NAMELESS_RECORDS_CLOSE =
  "I understand. Without the patient's name I can't put in a records request, so nothing was filed from this call. Thank you for calling Azul Vision.";
export const NAMELESS_RECORDS_CLOSE_FIX =
  'If the caller still cannot or will not give the name, close with exactly: "' +
  NAMELESS_RECORDS_CLOSE +
  '" Never tell them to call back, to call again with the name, or to give it to a live ' +
  'representative later, and never say the call recording or a note will reach the team.';

export const REFUSAL_NOT_LOGGED_FIX =
  'The ticketing system turned this filing down, and the backup filing was not taken either, so ' +
  'this request is NOT logged. Do not tell the caller it was taken or that the team will follow ' +
  'up, do not call file_records_ticket again, and do not tell them the system is not accepting ' +
  'it. Tell them plainly that you were not able to log the request on your end, and apologise. ' +
  'Never tell them to call back.';

/**
 * The staff side of a recovery ticket. `callData.transcript`, never the
 * description (an SMS body) — so the caller's name and what they asked for
 * may sit here, where only staff read it, exactly as the teardown sweep's
 * note carries the caller's words.
 */
export function recoveryAfterRefusalNote(r: {
  statusCode?: number;
  redirect?: { departmentName: string; requestReason: string } | null;
  name?: string;
  dob?: string;
  requester?: string;
  request: string;
  phone: string;
  callSid: string;
  staffLines: ReadonlyArray<string | undefined>;
  /**
   * What the caller already gave that the recovery payload does not carry.
   * The destination and the date range need no field: they are already lines
   * of `request`, the body this tool builds.
   */
  office?: string;
  provider?: string;
  email?: string;
}): string {
  return [
    `RECOVERED AFTER A REFUSAL — the ticketing app refused this records filing` +
      `${r.statusCode ? ` (HTTP ${r.statusCode})` : ''}, so the request is held here and is not lost. ` +
      'Route it to the right team if it is not a Medical Records request.',
    r.redirect
      ? `The request read as one for ${r.redirect.departmentName} (${r.redirect.requestReason}).`
      : undefined,
    ...r.staffLines,
    r.name ? `Patient name given on the call: ${r.name}.` : undefined,
    r.dob ? `Date of birth given on the call: ${r.dob}.` : undefined,
    r.requester ? `Requester: ${r.requester}.` : undefined,
    `What was asked, as the agent described it: ${r.request}`,
    // Collected on the call and NOT on the recovery payload, which carries
    // the sweep's shape only — so they ride here or nobody sees them (Codex
    // P2 on #376, head 48dde27).
    r.office ? `Office given on the call: ${r.office}.` : undefined,
    r.provider ? `Provider given on the call: ${r.provider}.` : undefined,
    r.email ? `Email given on the call: ${r.email}.` : undefined,
    // Never the rejected number (Codex P1 on #577, 8be0a3aa; Wayne's ruling).
    r.phone && r.phone !== PHONE_NOT_PROVIDED
      ? `Call back on ${r.phone}. Call reference ${r.callSid || 'not captured'}.`
      : `No usable callback number: ${REJECTED_NUMBER_NOTE}. Call reference ${r.callSid || 'not captured'}.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** v313: said when the filed ticket carries no complete delivery (VA-96098). */
export const RECORDS_DELIVERY_NOT_ON_TICKET_LINE =
  ' The ticket has no complete delivery destination. Do NOT tell the caller how or where the records ' +
  'will be sent; say the records team will contact them to confirm delivery.';

/** The HVA Hub, where `recordsLineRedirect` sends scheduling (and unknown) requests. */
const HVA_HUB_DEPARTMENT_ID = 9;

/**
 * THE FORM AT CALL TIME — owner, 2026-09-27.
 *
 * *"Any patient that is requesting their records should be redirected directly
 * to the digital form … We can log the records in the medical records as
 * Pending Auth so we can track it but it shouldn't start the clock and when he
 * does sign the auth it should attach right to that original request."*
 *
 * So for a PATIENT (or personal representative) who takes the link, this tool
 * files the request as `pending_authorization` — logged and trackable, off the
 * clock — and sends `formChannel`, which makes the ticketing app text or email
 * the signing link in the same request that opens the case. The signed form
 * completes that case and starts the clock. Destination and date range come
 * from the form, so the on-clock gate does not ask for them when a link is
 * going out. Third parties are untouched: no link, no form, no question added.
 *
 * `WEBSITE_DIRECTIONS` is the third channel — the caller with no mobile and no
 * email hears where to find the form. One constant, so the spoken domain can
 * be corrected in one place.
 */
/**
 * A CORRECTION, OR WITHDRAWING A REQUEST, IS NOT A REQUEST FOR COPIES — v225.
 *
 * The ticketing app files both on the records line under their own reasons
 * ('Records Amendment', 'Records Request Cancellation') and strips every
 * access field from them: no pathway, no CAP clock, no signing form
 * (`lib/voice-agent/records-intake.ts`, #406). Until v225 this repo's copy of
 * the classifier did not know either, read "I need to correct my medical
 * records" as an access request, and the tool asked for a signing-link
 * channel, how and where to send records and which dates, and stated
 * `roa_patient` on the clock for it.
 *
 * The header line starts `Request Type:`, which both copies of
 * `recordsRequestText` strip, so it is never read as the caller's words.
 */
export const NOT_ACCESS_HEADER: Record<RecordsWorkNotAccess, string> = {
  amendment: 'Request Type: Records Amendment — a correction to the records, not a request for copies. NOT on the records clock.',
  cancellation: 'Request Type: Records Request Cancellation — withdrawing a records request, not a new one. NOT on the records clock.',
};
const NOT_ACCESS_WORK: Record<RecordsWorkNotAccess, string> = {
  amendment: 'a correction to the records',
  cancellation: 'withdrawing a records request',
};
/** For the model (`fix`, never `message`, v43). */
export function notAccessFix(work: RecordsWorkNotAccess, filed: boolean): string {
  return (
    `This is ${NOT_ACCESS_WORK[work]}: Medical Records work, but not a request for copies, so no signing ` +
    'form applies and it is not on the records clock. Do not offer a link, do not ask text or email, do ' +
    'not call send_records_form, and do not ask how or where records should be sent or which dates. ' +
    (filed
      ? 'If you already offered a link, tell the caller no form is needed for this request and that the ' +
        'Medical Records team will follow up.'
      : "File it with file_records_ticket, with the caller's own words in the description.")
  );
}

export const WEBSITE_DIRECTIONS =
  'go to azul vision dot com, click Useful Links, then Medical Records, and fill out the request form there';
export type FormChannel = 'sms' | 'email' | 'verbal' | 'declined';

registerTool({
  name: 'classify_records_request',
  layer: 'agent',
  timeoutMs: 1000,
  description:
    "Work out which kind of records request this is, in the practice's own " +
    "categories. Call it with the caller's own words once you understand what they " +
    'need, and before filing. It knows the difference between a copy for the ' +
    'patient, records going to another doctor, records for a health plan or an ' +
    'attorney, a letter or form, and an in-person review — so it always returns ' +
    'something. A non-records request returns is_records_request false: do not offer a records form. ' +
    'Pass its request_reason_id to file_records_ticket.',
  input_schema: {
    type: 'object',
    properties: {
      request_description: {
        type: 'string',
        description:
          "What the caller wants, in their words. e.g. 'I need my records from " +
          "the July visit faxed to Dr. Warn's office'.",
        askAs: 'Can you tell me a bit more about what you need?',
      },
    },
    required: ['request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const { classifyRecordsRequest, MEDICAL_RECORDS_DEPARTMENT_ID, RECORDS_CATCHALL } = await import(
      './medicalRecordsTaxonomy'
    );
    const description = requestDescription(input);
    // v313: a records ask stays in Medical Records (recordsAsk.ts).
    const redirect = recordsLineDestination(description);
    if (redirect) return {
      success: true, classified: recordsLinePurpose(description) !== 'unknown', is_records_request: false,
      department_id: redirect.departmentId, request_type_id: redirect.requestTypeId,
      request_reason_id: redirect.requestReasonId, request_reason: redirect.requestReason,
      fix: 'This is not a records request. Take the callback request with file_records_ticket; do not offer a records form or ask for delivery details. Preserve the caller request in the description.',
    };
    // v225: Medical Records work that is not access. It stays here, under the
    // department's own catch-all (this side holds no amendment reason; the app
    // files it under its own), and `form_applies: false` is what tells the
    // model the prompt's "offer the link" step does not apply.
    const purpose = recordsLinePurpose(description);
    if (recordsWorkNotAccess(purpose)) return {
      success: true, classified: true, is_records_request: true, records_work: purpose, form_applies: false,
      department_id: MEDICAL_RECORDS_DEPARTMENT_ID,
      request_type: RECORDS_CATCHALL.requestType, request_type_id: RECORDS_CATCHALL.requestTypeId,
      request_reason: RECORDS_CATCHALL.requestReason, request_reason_id: RECORDS_CATCHALL.requestReasonId,
      fix: notAccessFix(purpose, false),
    };
    const { classification, isCatchAll } = classifyRecordsRequest(description);

    return {
      success: true,
      classified: !isCatchAll,
      is_records_request: true,
      department_id: MEDICAL_RECORDS_DEPARTMENT_ID,
      request_type: classification.requestType,
      request_type_id: classification.requestTypeId,
      request_reason: classification.requestReason,
      request_reason_id: classification.requestReasonId,
      ...(isCatchAll
        ? {
            // For the model, not the caller — `message` is what gets spoken.
            fix:
              'Nothing matched, so this is filed as "Other - See Description". That is a ' +
              'real category, not a guess — but it means the description is the only thing ' +
              'the team has. Make sure it says what they actually asked for, and who is ' +
              'asking.',
          }
        : {}),
    };
  },
});

// ---------------------------------------------------------------- file it

registerTool({
  name: 'file_records_ticket',
  layer: 'agent',
  timeoutMs: 30000,
  description:
    'File the request for the medical records team. This is the last step of the ' +
    "call. It needs the patient's name, date of birth and a callback number. Also " +
    'get WHO IS ASKING (the patient themselves, another doctor\'s office, a health ' +
    'plan, an attorney) and WHERE IT SHOULD GO (a fax number, an office, or to the ' +
    'patient) — those two decide what paperwork the team needs. Pass the ' +
    'request_reason_id from classify_records_request.',
  input_schema: {
    type: 'object',
    properties: {
      first_name: { type: 'string', description: "Patient's first name.", askAs: 'May I please have the patient\'s first name?' },
      last_name: { type: 'string', description: LAST_NAME_FIELD_DESCRIPTION, askAs: LAST_NAME_ASK },
      /**
       * LEAD THE ASK, AND ALWAYS SEND IT BACK. Two separate 2026-09-03 findings
       * in one field; see sharedPatientTools for the operator's wording.
       *
       * The ORDER in the question is the guard — *"if you just say can I have
       * your date of birth, people give it to you in any format they want"*.
       *
       * The description is the other half. dobShape went live at 23:18 and the
       * first three filing calls after it all recorded "(none)": the model was
       * not sending this field AT ALL. Those three filed anyway because
       * lookup_patient had made a certain match and the handler fell back to the
       * verified record — which is exactly why the loss looked random. It stays
       * out of `required` (validateInput refuses before the handler, and that
       * would kill the fallback), so the description is where it gets said.
       */
      date_of_birth: { type: 'string', description: 'What the caller said, exactly as they said it. ALWAYS pass this when they have given it — leaving it out is what refuses the ticket.', askAs: 'And may I please have the date of birth, starting with the month, then the day, then the year?' },
      callback_number: { type: 'string', description: 'Best number to reach the caller.', askAs: 'What is the best number to reach you?' },
      request_description: { type: 'string', description: 'What they need, in their words.', askAs: 'What records do you need?' },
      request_reason_id: { type: 'string', description: 'From classify_records_request.' },
      requester: {
        type: 'string',
        description:
          'REQUIRED. Who is asking, in their own words — the patient themselves, a ' +
          'relative or someone with power of attorney, another doctor\'s office, a health ' +
          'plan, an attorney or records company. Include the organisation name when there ' +
          'is one. This decides whether a statutory records clock applies, so it cannot ' +
          'be guessed or left out.',
        askAs: 'And just so I route this correctly — are you the patient yourself, or calling on someone\'s behalf?',
      },
      /**
       * THE SAME ANSWER, STATED RATHER THAN INFERRED — added 2026-09-13.
       *
       * `requester` is prose and `classifyRequester` reads it. That works when
       * a caller introduces themselves, and it is the ONLY input a caller-facing
       * lane can offer. It does not work for a lane that already KNOWS: PCP
       * holds `callerIsThePatient` and `statedRelationship` on its director,
       * and its one attempt to express that knowledge as prose produced
       * "…calling on the patient's behalf", which matched SPEAKING_FOR_ANOTHER
       * and resolved to `other` — a family member taken OFF a clock that
       * applies to them. Round-tripping a known fact through a text classifier
       * is what broke; this is the field that stops it.
       *
       * NEVER LETS A REQUEST OFF THE CLOCK. See `resolveRequesterType`: a
       * stated type is trusted except where it would move a request the prose
       * puts ON the clock to one that is off it. That asymmetry is the
       * taxonomy's own — being wrongly on costs a self-imposed deadline, being
       * wrongly off is a CAP violation on the obligation the CAP polices.
       */
      requester_type: {
        type: 'string',
        description:
          'OPTIONAL, and only when you actually know rather than infer: patient | ' +
          'personal_representative | provider | health_plan | legal | other. Send it when the ' +
          'caller has told you plainly who they are. Leave it out and it is read from `requester`.',
      },
      /**
       * THE ASK IS SPENT — file with the gap rather than refuse. See the gate
       * in the handler for why, and for why it is opt-in. Operator, 2026-09-13.
       */
      on_clock_ask_exhausted: {
        type: 'boolean',
        description:
          'Only for a lane that cannot ask for a delivery destination or date range. Files the ' +
          'case with the gap recorded on it instead of refusing. Do not set this to skip a question ' +
          'you are able to ask.',
      },
      delivery_method: {
        type: 'string',
        description:
          'How the requester wants the records: "fax", "email", "mail", or "pickup" — or ' +
          '"unspecified" if they do not know. Not needed when a signing link was sent ' +
          '(form_channel sms or email): the form asks it.',
        askAs: DELIVERY_METHOD_QUESTION,
      },
      deliver_to: {
        type: 'string',
        description:
          'Where it should go, for the method they chose: the fax number, the email address, the ' +
          'mailing address, or an office and city.',
        askAs: 'Where should these be sent?',
      },
      date_range: {
        type: 'string',
        description: 'Which visits or dates they need, if they said.',
        askAs: 'Which dates do you need covered?',
      },
      location: { type: 'string', description: 'The office they attend, if it came up.' },
      provider: { type: 'string', description: 'The doctor they saw, if it came up.' },
      email: {
        type: 'string',
        description: EMAIL_FIELD_DESCRIPTION,
        askAs: EMAIL_ASK,
      },
      form_channel: {
        type: 'string',
        description:
          'ONLY when the requester is the patient or their personal representative, after ' +
          'classify_records_request confirmed a records request: how they want the signing link — ' +
          '"sms" (a mobile that receives texts), "email" (then send `email` too), "verbal" (no mobile ' +
          'or email — you read them the website directions), or "declined". Never for a provider, ' +
          'health plan, attorney or records company.',
        askAs:
          'I can send you a short link to finish and sign this request — is this a mobile number ' +
          'that receives texts, or would you rather have it by email?',
      },
      call_sid: { type: 'string', description: 'The call id, so a retry cannot double-file.' },
      caller_phone: { type: 'string', description: 'The number they called from.' },
      dialed_number: { type: 'string', description: 'The number they dialled.' },
    },
    /**
     * `date_of_birth` is NOT in this list, and the gate on it is unchanged.
     *
     * `validateInput` refuses before the handler runs, so while it sat here the
     * handler could never consult the record `lookup_patient` had already
     * matched — and the caller was asked for a date of birth the process was
     * holding. 45 calls in the fourteen days to 2026-09-01 were refused for one
     * and ended with no ticket; on 23 of them the patient had already been
     * identified.
     *
     * The handler still refuses when it has neither the caller's answer nor a
     * verified record for that same name, in the same words as before.
     */
    /**
     * `first_name` and `last_name` LEFT this list on 2026-09-27. While they sat
     * here `validateInput` refused before the handler ran, so a call whose
     * patient had already been identified by `lookup_patient` was refused for
     * a name the process was holding, and a caller who would not give one was
     * refused for ever — eleven real conversations in fourteen business days,
     * none of them filed. The handler now asks ONCE and then files without.
     */
    required: ['callback_number', 'request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const callSid = str(input.call_sid);
    const scope = patientScope(input.patient_scope);
    // A half handed over on an earlier invocation fills this one's gap — see
    // NAME_CARRY_FIRST. Before the record and before the ask, so neither the
    // record nor the caller is consulted for a name this call already gave.
    let { first, last } = carryNameHalves(callSid, scope, str(input.first_name), str(input.last_name));
    const dob = str(input.date_of_birth);
    const phone = str(input.callback_number);
    const description = requestDescription(input);
    // The records line's own reading of the request (v147, #381), decided once
    // on these words. A third party's document request or a request with no
    // name... (no longer: see the name gate) — `redirect` is the decision
    // after the third-party hold.
    /**
     * R-008 (v296): A PCP-LINE CALL ALREADY CLASSIFIED AS A RECORDS REQUEST
     * STAYS IN MEDICAL RECORDS. The routing table files records to dept 16
     * whoever calls. This reading belongs to the records line, where the
     * caller has not been classified yet; read over a PCP narrative it sent
     * "medical notes" / "clinic note" requests to the HVA Hub (17 of the
     * replayed 30 days) and a "pre-op exam faxed" one to Surgery. Set only by
     * pcpAgent's `fileToMedicalRecords` for a records-classified call. It is
     * NOT a schema field (like `patient_scope`), so no model can send it, and
     * the urgent route below is untouched.
     */
    const lineRedirect = input.pcp_classified_records === true ? null : recordsLineDestination(description);
    // v225: a correction, or withdrawing a request, on the same words. Never a
    // redirect (`recordsLineRedirect` is null for both), and never access: see
    // NOT_ACCESS_HEADER for everything below that stands down for it.
    const linePurpose = recordsLinePurpose(description);
    const notAccess: RecordsWorkNotAccess | null = recordsWorkNotAccess(linePurpose) ? linePurpose : null;

    /**
     * THE NAME: the record first, one ask second, the request regardless.
     *
     * 1. RULE ZERO — if `lookup_patient` established WHO this is on this call,
     *    the name is on file and nobody is asked for it. `verifiedIdentityFor`
     *    answers only a CERTAIN match (a phone candidate is refused by design,
     *    standing instruction 6), which is the same source `verifiedDobFor`
     *    already trusts for the date of birth two screens down.
     * 2. Otherwise the caller is asked ONCE, one field per question (RULE ZERO
     *    2b), and the refusal's `fix` tells the model this is the one ask.
     * 3. The next invocation with no name files NOTHING (Wayne, 2026-12-04:
     *    "if the agent is asking and a name is not provided, no ticket or
     *    case"). Until then it filed nameless with a staff note (v73).
     */
    if (!first || !last) {
      const known = verifiedIdentityFor(callSid);
      if (known) {
        first = known.firstName;
        last = known.lastName;
        // No name in the log line: this is the one place a masked identifier
        // would still be the patient.
        console.info('[records] patient name taken from the verified record for this call');
      } else if (
        // Per patient on a call (PCP's patient_scope), as the carried name
        // halves are: one patient's spent ask is not another's (Codex P2 on #551).
        formAskOutcome(callSid, `${!first ? PATIENT_NAME_ASK : PATIENT_NAME_HALF_ASK}${scope}`) === 'spent'
      ) {
        // NO NAME, NO TICKET OR CASE — Wayne, 2026-12-04, after reading the
        // 23 nameless records tickets of 11-30..12-04: "same rule applies, if
        // the agent is asking and a name is not provided, no ticket or case".
        // This ends the v73 exception (asked once, then filed nameless with
        // NAME_NOT_CAPTURED_NOTE). A half name is not a name either.
        console.warn(
          `[RECORDS] patient name not given after the one ask — nothing filed (ruling 2026-12-04) (${callSid || 'no sid'})`,
        );
        noteCallFact(callSid, PATIENT_NAME_ASKED_FACT);
        return refuse('patient_name_not_given', {
          fix:
            'Nothing was filed: no records request is taken without the patient\'s first and last name ' +
            '(operator ruling 2026-12-04). Do NOT call file_records_ticket again unless the caller now gives ' +
            'both names. Do not promise a callback or say anything was logged. ' +
            NAMELESS_RECORDS_CLOSE_FIX,
          message:
            "I'm sorry, I can't put in a records request without the patient's name. If you can give me the " +
            "patient's first and last name, I'll take it down now.",
        });
      } else {
        // 'ask' spent the one ask; 'sibling' is a batched invocation inside
        // ASK_BATCH_WINDOW_MS that gets the same question and spends nothing,
        // so a duplicate call cannot refuse before the caller hears the ask
        // (Codex P2 on #551).
        noteCallFact(callSid, PATIENT_NAME_ASKED_FACT);
        const absent = [!first ? 'first_name' : null, !last ? 'last_name' : null].filter(
          (f): f is string => f !== null,
        );
        return missing(
          absent,
          !first ? "May I please have the patient's first name?" : 'May I please have the last name?',
          'Ask exactly that, ONCE, and call file_records_ticket again with each answer as it arrives ' +
            '(first_name on its own is fine): the tool then asks for the other half. If they cannot or ' +
            'will not give the name, nothing is filed: no records request is taken without the patient\'s ' +
            'first and last name (operator ruling 2026-12-04).',
        );
      }
    }

    const { base: callbackBase, extension: callbackExtension } = splitCallbackExtension(phone);
    const digits = callbackBase.replace(/\D/g, '');
    if (digits.length < 10) {
      return missing(['callback_number'], 'I only caught part of that number — can I get all ten digits?');
    }
    /**
     * THE CEILING THAT WAS MISSING, NOT JUST THE WRONG VALUE SENT.
     *
     * A floor with no ceiling let a second number through as
     * a plausible-looking phone. Sending it (even normalized) would have
     * filed a ticket with a callback number nobody could reach — worse than
     * the loud 400 it replaces, and invisible in the ticket count. 90-day
     * distribution of real filed patient_phone digit lengths: 10 (180), 11
     * (1219), 12 (1 — an outlier, not evidence to widen this). 11 covers
     * >99.9% of real captures; refuse above it rather than guess.
     *
     * 11 digits not starting with 1 is refused too — normalizePhone() is
     * slice(-10), correctly loose for the lookup use it was written for, but
     * an 11-digit capture with a wrong leading digit (a mis-heard digit, a
     * stray keypress) would silently drop that digit and produce a
     * plausible, wrong, 10-digit number. Same failure shape as the raw
     * string this fix replaced, one digit narrower.
     */
    if (digits.length > 11 || (digits.length === 11 && digits[0] !== '1')) {
      return missing(
        ['callback_number'],
        "That's more digits than one phone number — can you give me just the callback number, without a second number?",
      );
    }
    /**
     * AN OUTSIDE OFFICE'S CALLBACK IS NOT THE PATIENT'S PHONE. The app texts
     * the patient welcome SMS to a dialable `patientPhone`, so filing the
     * office's number there texted the office a message meant for the
     * patient: 110 of 112 PCP professional records tickets in 31 days carried
     * the caller ID as `patientPhone`. Set only by pcpAgent's
     * `fileToMedicalRecords` on its professional route; NOT a schema field
     * (like `pcp_classified_records`), so no model can send it. The number
     * still has to pass the checks above: staff need a real callback, and it
     * reaches them on the staff-only note, never the description.
     */
    const callbackReachesOffice = input.callback_reaches_office === true;

    /**
     * ai-bridge #124 (VA-94247): this line cannot transfer, so an urgent
     * symptom files to After Hours (urgentSymptomOnLine.ts), standing down
     * every records gate below as a redirect does. Not on a records request:
     * records name eye conditions ("records for my retinal detachment
     * repair"), and records requests never ring (operator ruling 2026-11-09,
     * the after-hours gate's RECORDS_REQUEST).
     */
    const asksForRecords = RECORDS_REQUEST.test(` ${description.toLowerCase().replace(/[’‘]/g, "'")} `);
    // v313 (Wayne, 2026-12-10): an urgent symptom beside a records ask still
    // wins. Read with the records' own subject taken out, from the request and
    // the caller's own lines; on a records ask only 'urgent' counts (no
    // clarifying question for a condition the records merely name).
    const urgentBesideRecords = asksForRecords &&
      assessUrgentSymptom({ texts: [description, ...callerUtterances(callSid)].map(withoutRecordsSubjects) }).status === 'urgent';
    const onLine = asksForRecords
      ? (urgentBesideRecords ? { status: 'urgent' as const, categories: [] } : null)
      : urgentSymptomOnLine({ callSid, callId: str(input.call_id), texts: [description] });
    if (onLine?.status === 'clarify') return onsetClarifyResult('file_records_ticket', onLine.ask);
    // v313 (VA-96102): a question about a visit the agent can read is answered,
    // not filed. Never a records ask: those always log (CAP SOP, v203).
    const answeredHere = asksForRecords ? undefined : heldAppointmentAnswered(callSid, description, onLine?.status === 'urgent');
    if (answeredHere) return answeredHere;
    const urgentRoute: QueueRedirect | null = onLine?.status === 'urgent'
      ? {
          departmentId: URGENT_NON_TRANSFER_FILING.departmentId,
          departmentName: 'After Hours Call Service',
          requestTypeId: URGENT_NON_TRANSFER_FILING.requestTypeId,
          requestReasonId: URGENT_NON_TRANSFER_FILING.requestReasonId,
          requestReason: URGENT_FILING_REASON,
          // Nothing added to the description: it is a patient-facing SMS body.
          note: '',
        }
      : null;

    const { MEDICAL_RECORDS_DEPARTMENT_ID, RECORDS_CATCHALL, recordsReasonById, classifyRecordsRequest,
            classifyRequester, determineCapClock, resolveRequesterType,
            normalizeRequesterType, requesterProseFor } = await import('./medicalRecordsTaxonomy');

    // WHO IS ASKING IS HARD-REQUIRED ON THIS QUEUE, the way LOCATION is on
    // Optical — and for a stronger reason than assignment.
    //
    // Azul Vision is under a Corrective Action Plan with HHS OCR over late
    // medical records. A PATIENT's request runs on a statutory clock the
    // practice must report on; a health plan's or an attorney's does not.
    // Measured 2026-08-13: all 470 mr_cases rows are pathway 'roa_patient',
    // 421 of them minted by the voice agent, and NOT ONE has a requestor
    // captured. At least 77 are demonstrably third-party. Nothing downstream
    // can reconstruct this after the call ends, so the call is the only place
    // it can be got.
    // v166, ticket 70298: the model put the caller's answer in `requester_type`
    // ("patient", "self") and left `requester` empty, and this refused for the
    // requester field on every attempt — the caller had already said "I'm the
    // patient". A stated type the enum can read IS the answer.
    const statedRequesterType = normalizeRequesterType(str(input.requester_type));
    const requesterRaw = str(input.requester) || (statedRequesterType ? requesterProseFor(statedRequesterType) : '');
    if (!requesterRaw && !lineRedirect && !urgentRoute) {
      return missing(
        ['requester'],
        'And just so I route this correctly — are you the patient yourself, or calling on someone\'s behalf?',
      );
    }
    const requesterType = resolveRequesterType(statedRequesterType, classifyRequester(requesterRaw));
    // Who is asking is still asked and still sent: the app keeps the requester
    // on a correction or a cancellation. The CLOCK is what stands down. With
    // `onClock` false, the signing-link ask, the link, the spoken directions
    // and the destination-and-dates gate all stay off, and the payload below
    // states no pathway (v225).
    const cap = notAccess
      ? { ...determineCapClock(requesterType), onClock: false }
      : determineCapClock(requesterType);

    // A CALLER WHO PRESSED THE WRONG OPTION IS NOT SENT AWAY — and is not
    // offered a records form either. Decided above, before the channel ask,
    // on the same words the redirect below reads, so the one question this
    // tool adds is never put to somebody who rang about an appointment.
    const { namesADocument, scheduledOnlyByAnExamName } = await import('./queueRouting');
    /**
     * A THIRD PARTY ASKING FOR A PATIENT'S RECORDS OR REPORT IS NOT BOOKING
     * AN EXAM — v127.
     *
     * Measured 2026-10-12..10-26 (Support Center `voice_agent_api_logs`, Hub
     * `call_logs`): seven records-lane calls sent a doctor's office's, a
     * health plan's or another third party's request for a patient's exam
     * REPORT to the HVA Hub (dept 9, type 32, reason 146) six times and to
     * department 3 once. Every one carried `requestPathway` third_party_*.
     * The cause was in `detectCrossQueue`: scheduling is checked FIRST and
     * `'eye exam'` is a reason-146 cue — so "the most recent eye exam report"
     * left Medical Records before the word "report" was read. The records
     * line's own reading since v147 (#381, `recordsLineRedirect`) has the
     * same gap: its document vocabulary has no "exam report", so that request
     * still reads as scheduling and goes to the HVA Hub.
     *
     * So on THIS line, a provider, plan or other third party whose words name
     * a document stays in Medical Records when the records line would send it
     * to the HVA Hub — and only then; every other redirect `recordsLineRedirect`
     * decides stands. Nothing changes for a patient, nor for a third party who
     * names no document — a doctor's office booking a mutual patient's exam
     * still reaches the Hub. `detectCrossQueue`'s cue lists are untouched
     * fleet-wide; changing them is open item #99.
     *
     * THE DOCUMENT WORD IS THE NARROW ONE, `namesADocument`, NOT THE
     * RECORDS-LINE HOLD'S (Codex P1 on #376). That hold is substring matching
     * over `note`, `report` and `record`, safe only while scheduling is read
     * first; read here, ahead of scheduling, it kept "please note the patient
     * needs to reschedule", "calling to report that the patient needs an eye
     * exam" and "calling on a recorded line" out of the Hub.
     *
     * AND ONLY WHEN THE EXAM'S NAME WAS THE WHOLE SCHEDULING SIGNAL (Codex P2
     * on #376, head `8e11d5e`). A third party who mentions a document and
     * also asks to book, move, cancel or confirm — "we received the eye exam
     * report and need to reschedule the patient" — is scheduling, and goes to
     * the Hub as it always has. See `EXAM_NAME_CUES`.
     */
    const thirdPartyRecordsHold =
      lineRedirect !== null &&
      lineRedirect.departmentId === HVA_HUB_DEPARTMENT_ID &&
      cap.pathway !== 'roa_patient' &&
      namesADocument(description) &&
      scheduledOnlyByAnExamName(description);
    if (thirdPartyRecordsHold) {
      console.info(
        `[records] a third party's records request held in Medical Records against the ` +
          `${lineRedirect.requestReason} reading (${cap.pathway})`,
      );
    }
    const redirect = urgentRoute ?? (thirdPartyRecordsHold ? null : lineRedirect);
    // v127's BELT AND BRACES (a nameless request routed away was kept in
    // Medical Records, the one department the app files nameless) is gone:
    // since 2026-12-04 no request reaches here without both names.
    const routedAway = redirect;

    // THE LINK, decided here so the on-clock gate below can stand down for it.
    // Only an on-clock requester ever gets one; a third party's `form_channel`
    // is ignored rather than refused, because the model may send it and the
    // answer is simply "no form for you".
    let formChannelRaw = str(input.form_channel).toLowerCase();

    /**
     * THE CHANNEL IS ASKED BY THE TOOL, NOT LEFT TO THE PROMPT — v79.
     *
     * The records lane's first business day on the runtime, 2026-09-28: the
     * prompt told the model to offer the link (RULE ZERO 2c, the format in
     * the question), and on the four real patient calls of the first hour it
     * did not — every create-ticket POST answered `form: {requested:false}`,
     * every patient case opened ON the fifteen-day clock with no signing link,
     * and the transcripts carry no funnel line at all. What the model DID do
     * was file with no channel, take the on-clock refusal for destination and
     * dates, and walk down the old path: a refusal is a question, and the
     * question it was asked was the wrong one. So the FIRST refusal on a
     * patient's request with no channel stated is now the channel question
     * itself, in the prompt's own words (askAs on the schema), and only a
     * spoken "verbal" or "declined" reaches the destination-and-dates gate.
     *
     * ONCE, keyed on the call like every other ask here (`RECORDS_ASK_LIMIT`) —
     * and a batched sibling inside `ASK_BATCH_WINDOW_MS` is the SAME invocation,
     * not a second one (Codex P1, #338; that constant's docblock has the numbers).
     * A second invocation still carrying no channel is the model failing to
     * relay the answer, not the caller failing to give one — and the
     * fallback is the one the email ask already uses: a text to the callback
     * number, which a landline turns into a delivery failure on the case for
     * the staff button to pick up. The alternative — an on-clock case with no
     * link — is the thing the operator called unacceptable (2026-09-28,
     * *"these are cap cases"*).
     *
     * Not asked of a third party (no form for them), not asked when the
     * request is redirected out of Medical Records (no form on a ticket that
     * left), NOT asked of a lane that has declared it cannot ask
     * (`on_clock_ask_exhausted` — PCP, which sets it on every records filing
     * because it collects neither a destination nor a range; its patients
     * get the form from the app's backfill, not from a question the lane
     * has no place to put), and a sentinel CallSid asks every time —
     * gateAttempts' own rule.
     */
    const askExhausted = input.on_clock_ask_exhausted === true;
    const channelStated =
      formChannelRaw === 'sms' || formChannelRaw === 'email' ||
      formChannelRaw === 'verbal' || formChannelRaw === 'declined';
    if (cap.onClock && !redirect && !channelStated && !askExhausted) {
      if (formAskOutcome(callSid, FORM_CHANNEL_ASK) === 'spent') {
        console.warn(
          `[RECORDS] form channel not stated after one ask — sending the link by text to the ` +
            `callback number rather than opening an on-clock case with no link (${callSid || 'no sid'})`,
        );
        formChannelRaw = 'sms';
      } else {
        // 'ask' has spent the one ask; 'sibling' is a batched invocation that
        // gets the same question and spends nothing.
        return missing(
          ['form_channel'],
          'I can send you a short link to finish and sign this request — is this a mobile number ' +
            'that receives texts, or would you rather have it by email?',
          'Ask exactly that, ONCE. Then call file_records_ticket again with form_channel "sms", ' +
            'or "email" plus the address spelled out, or "verbal" if they have neither or decline ' +
            'the link. Do not ask where the records should be sent or which dates — the form ' +
            'collects both.',
        );
      }
    }

    // Never a link for an outside office's filing. PCP cannot reach one today:
    // it never sends `form_channel` and always sets `on_clock_ask_exhausted`,
    // so the defaulted 'sms' above is not taken. Guarded anyway, because the
    // link goes to the patient's phone and this filing has none.
    let formChannel: 'sms' | 'email' | undefined =
      cap.onClock && !callbackReachesOffice && (formChannelRaw === 'sms' || formChannelRaw === 'email')
        ? (formChannelRaw as 'sms' | 'email')
        : undefined;
    // Neither the email question nor the spoken directions belong on a request
    // routed out of Medical Records: no form applies to it, so the model
    // having offered the link earlier must not cost the caller a question
    // about an address nobody will use (Codex P2 on #356).
    const spokenDirections = cap.onClock && !redirect && formChannelRaw === 'verbal';
    if (formChannel === 'email' && !str(input.email) && !redirect) {
      if (formAskOutcome(callSid, FORM_EMAIL_ASK) === 'spent') {
        // Asked once and no address came. A text to the callback number is the
        // fallback the caller can still act on; if it is a landline the delivery
        // failure lands on the case and the staff button is the fallback.
        formChannel = 'sms';
      } else {
        return missing(
          ['email'],
          "What's the email address? Please spell it out for me.",
          'Ask ONCE and read it back. If they cannot give one, call file_records_ticket again with ' +
            'form_channel "sms" (or "verbal" if this is not a mobile).',
        );
      }
    }

    /**
     * HOW THEY WANT THE RECORDS, THEN WHERE — v188. Operator, 2026-11-08:
     * *"we are never asking, how would you like to receive the records and
     * that is never being passed back to the request."* Measured 2026-10-25..
     * 11-07: asked on 0 of 152 records-line calls, and set on no voice case.
     *
     * Asked of every records request this tool keeps in Medical Records —
     * on the clock or off it — EXCEPT when a signing link is going out (the
     * form asks it), and except on a lane that has declared it cannot ask
     * (`on_clock_ask_exhausted`: PCP, which asks its own and forwards the
     * answer as `delivery_method`). A redirected request is never asked: no
     * records leave on a ticket that left Medical Records.
     *
     * ONE FIELD PER QUESTION (RULE ZERO 2b): the method first, in PCP's own
     * words, then the destination in the words of that method. Each ONCE,
     * keyed on the call like every other ask here; a spent ask files with the
     * gap written on the ticket, never a refusal.
     */
    let deliveryMethod = normalizeDeliveryMethod(input.delivery_method);
    const formCollectsDelivery = Boolean(formChannel) && !redirect;
    // Nothing is being sent on a correction or a cancellation, so how and
    // where are not asked (v225).
    const deliveryAsked = !redirect && !notAccess && !formCollectsDelivery && !askExhausted;
    // `formAskOutcome`, not a bare count: a batched sibling inside
    // ASK_BATCH_WINDOW_MS gets the same question and spends nothing, so two
    // filing calls in one response cannot file with the method NOT CAPTURED
    // before the caller has heard the question (the #338 shape).
    /**
     * WHAT THE CALLER SAID, WHEN THE MODEL DID NOT PASS IT ON (v232). After
     * the method ask the model mostly calls this tool again with its first
     * arguments, word for word, so the caller's "By fax." never arrived and
     * the spent ask filed "Delivery: NOT CAPTURED". The bridge keeps the
     * method the caller answered, and whether they answered the destination
     * question, per call (spokenRecordsDelivery.ts). An argument the model
     * DID send always wins; the transcript only fills a method the model
     * omitted, and only on a request this tool would have asked. No
     * destination is ever read from it: the one on the ticket is the model's.
     */
    const heard = deliveryAsked ? recordsDeliveryHeard(callSid) : undefined;
    let methodHeard = false;
    if (deliveryAsked && !deliveryMethod && heard?.method) {
      deliveryMethod = heard.method;
      methodHeard = true;
    }
    if (deliveryAsked && !deliveryMethod) {
      if (formAskOutcome(callSid, DELIVERY_METHOD_ASK) === 'spent') {
        deliveryMethod = 'unspecified';
        console.warn(
          `[RECORDS] delivery method not stated after one ask — filing with it NOT CAPTURED ` +
            `(${callSid || 'no sid'})`,
        );
      } else {
        return missing(
          ['delivery_method'],
          DELIVERY_METHOD_QUESTION,
          'Ask exactly that, ONCE. Then call file_records_ticket again with delivery_method "fax", ' +
            '"email", "mail" or "pickup" — or "unspecified" if they do not know — and everything ' +
            'else you have.',
        );
      }
    }
    // A pickup needs no destination, and an email address the caller already
    // spelled for the form is the destination for an email of the records.
    const statedDeliverTo = str(input.deliver_to);
    const effectiveDeliverTo =
      statedDeliverTo ||
      (deliveryMethod === 'pickup' ? 'pick up at the office' : '') ||
      (deliveryMethod === 'email' && str(input.email) ? str(input.email) : '');
    // The caller answered the destination question, and the model did not
    // pass it on. The destination is never read from the transcript (a fax
    // number read back and confirmed was, and was withdrawn after three review
    // rounds on #482, the #476 ruling): the caller is not asked again, and the
    // ticket points the clerk at the recording (v232).
    const destinationHeard =
      deliveryAsked && !effectiveDeliverTo && Boolean(deliveryMethod && deliveryMethod !== 'unspecified' && heard?.given.includes(deliveryMethod));
    const destinationQuestion =
      deliveryMethod === 'fax' || deliveryMethod === 'email' || deliveryMethod === 'mail'
        ? DELIVERY_DESTINATION_QUESTION[deliveryMethod]
        : null;
    // Off the clock the destination was never asked before v188; with a method
    // in hand it is one question, once. On the clock the gate below asks it.
    // The ask is counted PER METHOD: a caller who says fax, hears the fax-number
    // question and then switches to email is asked for the email address — a
    // different question — once. Three methods bound it at three (Codex P2, #438).
    if (deliveryAsked && !cap.onClock && destinationQuestion && !effectiveDeliverTo && !destinationHeard) {
      if (formAskOutcome(callSid, `${DELIVERY_DESTINATION_ASK}:${deliveryMethod}`) !== 'spent') {
        return missing(
          ['deliver_to'],
          destinationQuestion,
          'Ask ONCE and read it back. Then call file_records_ticket again with deliver_to set to ' +
            'what they gave, or with nothing if they cannot — it will file with the gap noted.',
        );
      }
      console.warn(
        `[RECORDS] delivery destination not given after one ask — filing with it NOT CAPTURED ` +
          `(${callSid || 'no sid'})`,
      );
    }

    // ON THE CLOCK MEANS THE FIELDS ARE NOT OPTIONAL.
    //
    // Operator, 2026-08-13: "can we hard gate the records to require the
    // appropriate fields". For a patient right-of-access request the practice
    // must report on timing under the CAP, and an `mr_cases` row is built from
    // exactly these: what records, over what dates, delivered how. A case
    // opened without them starts a statutory clock that nobody can actually
    // work, which is the worst of both.
    //
    // GATED ONLY WHEN THE CLOCK APPLIES. A health plan or an attorney asking
    // for a chart is not on the clock, and refusing their request over a
    // missing date range would turn a reporting requirement into a reason to
    // turn callers away — the thing this queue exists not to do.
    //
    // The gate is on PRESENCE, not content. "All of it" and "I'm not sure" are
    // both valid answers; the agent asks once, the caller says something, it
    // files. What is not acceptable is silence in a column the CAP report reads.
    // THE FORM COLLECTS DESTINATION AND DATES, better than the phone does
    // (owner, 2026-09-27, doc 17 decision 2), so the gate stands down when a
    // link is going out. A caller who declines the link still gets both asks.
    //
    // AND IT STANDS DOWN FOR A REQUEST ROUTED OUT OF MEDICAL RECORDS (v103).
    // Destination and dates exist for the `mr_cases` row, and a ticket filed
    // with another team never opens one — so asking a caller who rang to
    // confirm an appointment "where should these be sent, and which dates?"
    // is a records question about a request that is not one. Measured
    // 2026-09-28..10-19: 16 of the 24 records-lane calls routed out of
    // Medical Records took this refusal (CA84db2ea14706c3594cd31b1293f53c58,
    // an appointment confirmation, is the worked example). `redirect` is
    // decided above, once, on the same words.
    if (cap.onClock && !formChannel && !redirect) {
      const gaps: string[] = [];
      // An "unspecified" method is an answer about delivery (or the one ask spent),
      // so the destination is not asked again; the dates still are (Codex P2, #438).
      if (!effectiveDeliverTo && !destinationHeard && deliveryMethod !== 'unspecified') gaps.push('deliver_to');
      if (!str(input.date_range)) gaps.push('date_range');
      /**
       * THE UNASSIGNED EXIT, FOR A RECORDS CASE. Operator ruling, 2026-09-13,
       * choosing this over adding the question to the PCP lane.
       *
       * The gate below is his own (2026-08-13, *"can we hard gate the records
       * to require the appropriate fields"*) and it is right for a lane that
       * can ask: an `mr_cases` row with no destination starts a statutory clock
       * nobody can work. But PCP has never collected a date range, so applied
       * there the gate does not produce an answer — it produces a REFUSAL, and
       * the request stays in department 18 where Medical Records never sees it.
       * Measured: 54 PCP records tickets in department 18 against 2 in
       * department 16, both of those predating the route that was supposed to
       * fix it.
       *
       * So a caller that has nothing left to ask sets this flag and the request
       * lands in department 16 with the gap written on it, rather than not
       * landing at all. Exactly the shape of optical's `routingAskExhausted`
       * (#288): take the request unassigned and let a human triage it, because
       * a row a clerk can chase beats a row in the wrong queue.
       *
       * OPT-IN, and until 2026-09-27 the records lane was untouched by it: that
       * lane CAN ask and does, so only a caller that said it had exhausted the
       * ask got the exit. The records lane now has its own exit — the
       * per-call ask below — and this flag stays for PCP, which never asks.
       *
       * AND IT FIRES ON THE FIRST INVOCATION, not the second. That is the whole
       * lesson of `decideDobEscape` and of #291's Codex P1: an escape reachable
       * only on a retry is unreachable on these lanes, where 42 of 75 refusals
       * were the LAST tool event of their call. An escape that needs the model
       * to come back is not an escape.
       */
      /**
       * AND THE EXIT IS NO LONGER OPT-IN ON THIS LANE. Operator, 2026-09-27
       * (point 3 of the records-line review): five patients' own requests in
       * fourteen business days were refused here and never filed. The gate
       * still asks — once — and the next invocation files with the gap written
       * on the ticket in the same words the PCP exit uses, so a clerk chases
       * the destination instead of a request that never existed.
       */
      const destinationAsk = `${ON_CLOCK_DESTINATION_ASK}:${deliveryMethod || 'any'}`;
      const destinationAskSpent = gateRefusalsSoFar(callSid, RECORDS_TOOL, destinationAsk) >= RECORDS_ASK_LIMIT;
      const datesAskSpent = gateRefusalsSoFar(callSid, RECORDS_TOOL, ON_CLOCK_DATES_ASK) >= RECORDS_ASK_LIMIT;
      const askFix =
        'Ask ONLY that, ONCE, and wait for the answer. Whatever they answer — or if they cannot — call ' +
        'file_records_ticket again with everything you have; it will file with any gap noted for the records team.';
      // v313 (VA-96098): the destination ask is not used up by an answer that
      // was not a destination. When the dates arrived after the destination
      // was asked and the destination still did not, the caller answered the
      // other half — so the destination is asked once more, on its own.
      const answeredWithDatesInstead =
        destinationAskSpent &&
        gaps.includes('deliver_to') &&
        !gaps.includes('date_range') &&
        callFactNoted(callSid, `${destinationAsk}:${DATES_MISSING_AT_DESTINATION_ASK}`) &&
        !callFactNoted(callSid, `${destinationAsk}:${DESTINATION_REASKED}`);
      if (answeredWithDatesInstead && !askExhausted) {
        noteCallFact(callSid, `${destinationAsk}:${DESTINATION_REASKED}`);
        return missing(
          ['deliver_to'],
          destinationQuestion ?? 'And where should these be sent — to you, or to an office?',
          `${askFix} The dates are captured; this is the destination only.`,
        );
      }
      if (gaps.includes('deliver_to') && !askExhausted && !destinationAskSpent) {
        noteGateRefusal(callSid, RECORDS_TOOL, destinationAsk);
        if (gaps.includes('date_range')) noteCallFact(callSid, `${destinationAsk}:${DATES_MISSING_AT_DESTINATION_ASK}`);
        return missing(
          ['deliver_to'],
          destinationQuestion ?? 'And where should these be sent — to you, or to an office?',
          `${askFix} Do not ask about dates in the same question; that comes next, on its own.`,
        );
      }
      if (gaps.includes('date_range') && !askExhausted && !datesAskSpent) {
        noteGateRefusal(callSid, RECORDS_TOOL, ON_CLOCK_DATES_ASK);
        return missing(
          ['date_range'],
          'And which dates do you need covered? "Everything" is a fine answer.',
          askFix,
        );
      }
      if (gaps.length) {
        console.warn(
          `[RECORDS] on-clock fields not captured (${gaps.join(', ')}) and the ask is spent ` +
            `(${askExhausted ? 'caller flagged it' : 'asked once each on this call'}) — ` +
            `filing to Medical Records with the gap recorded rather than refusing (${callSid || 'no sid'})`,
        );
      }
    }

    // The reason must be one of THIS department's, whatever we were handed.
    const named = input.request_reason_id ? Number(input.request_reason_id) : NaN;
    // A correction or a cancellation never files under an access reason
    // ("Copies of Records"), whatever the model names: this side holds no
    // reason for either, so it is the department's own catch-all (v225).
    const cls = notAccess
      ? RECORDS_CATCHALL
      : (Number.isFinite(named) ? recordsReasonById(named) : null) ??
        classifyRecordsRequest(description).classification;

    // Who is asking and where it goes are the two facts this queue turns on.
    // On their own lines so a records clerk reads them rather than hunting
    // through a paragraph for a fax number.
    const deliverTo = effectiveDeliverTo;
    // v313: this call already filed the request with no destination, and the
    // caller has given one since (VA-96098). See RECORDS_FILED_NO_DESTINATION_FACT.
    const destinationAfterFiling =
      Boolean(deliverTo) && !redirect && !notAccess && callFactNoted(callSid, RECORDS_FILED_NO_DESTINATION_FACT);
    const dateRange = str(input.date_range);
    // The clock line goes FIRST. A records clerk opening this ticket should not
    // have to read to the bottom to learn whether it is CAP-reportable.
    const body = redirect ? description : notAccess ? [
      // v225: no clock line, no delivery lines. Nothing is being sent, so a
      // "Send to: NOT CAPTURED" line would be a chase for a clerk to drop.
      NOT_ACCESS_HEADER[notAccess],
      `\n\n${description}`,
      `\n\nRequested by: ${requesterRaw} [${requesterType}]`,
    ].join('') : [
      `${cap.note}`,
      `\n\n${description}`,
      `\n\nRequested by: ${requesterRaw} [${requesterType}]`,
      /**
       * A GAP SAYS SO, IN THE PLACE THE ANSWER WOULD HAVE BEEN.
       *
       * These two lines used to vanish when empty, which is fine when the gate
       * guarantees they are filled — and is exactly wrong once the on-clock
       * exit above can file without them. A missing line reads as "not
       * applicable"; a clerk chasing nothing is how a case sits until the
       * statutory clock runs out.
       *
       * A MISSING DESTINATION SAYS SO WHETHER OR NOT THE CLOCK APPLIES, and
       * that is a change from the first version of this line — which read
       * "only spelled out when the clock applies, because that is when
       * somebody has to act on the absence."
       *
       * True while the only off-clock cases came from the records lane, which
       * asks. It stopped being true on 2026-09-14, when professional records
       * requests began reaching this queue from PCP: those are off the clock
       * by definition, PCP can run out of asks, and nobody can send a chart
       * anywhere without knowing where. An empty line reads as "not
       * applicable" and the case sits.
       *
       * The DATE RANGE below is deliberately still keyed on the clock. A plan
       * or a clinic usually wants one specific encounter, so a chase line for
       * a range nobody needs is noise on a ticket rather than a gap in it.
       *
       * Same wording as `ticketDeliveryNote`, so a staffer sees one phrase
       * whichever path filed the case.
       */
      // v188: how they want it, on its own line, before where.
      deliveryLine(deliveryMethod, formCollectsDelivery),
      deliverTo
        ? `\nSend to: ${deliverTo}`
        : formChannel
          ? '\nSend to: on the signed form (link sent during the call).'
          : destinationHeard
            ? '\nSend to: given by the caller on the call, in the call transcript on this ticket — confirm with the requester before sending anything.'
            : '\nSend to: NOT CAPTURED — confirm with the requester before sending anything.',
      dateRange
        ? `\nDates needed: ${dateRange}`
        : formChannel
          ? '\nDates needed: on the signed form.'
          : cap.onClock ? '\nDates needed: NOT CAPTURED — confirm the range with the requester.' : '',
    ].join('');

    // Free text becomes the body of a patient-facing SMS on the other side. One
    // character outside GSM-7 turns a 160-character segment into 70 and makes
    // the message far more exposed to US carrier A2P filtering.
    const { sanitizeForSms } = await import('../services/gsm7');
    const cleanDescription = sanitizeForSms(body);
    if (cleanDescription.changed) {
      console.info('[Records] description normalised to GSM-7 before filing');
    }

    const { sanitizeProviderName, sanitizeLocationName } = await import(
      '../services/ticketFieldSanitizers'
    );
    const cleanProvider = sanitizeProviderName(str(input.provider)).value;
    const cleanLocation = sanitizeLocationName(str(input.location)).value;

    const { ticketingApiClient, lookupWasUnavailable } = await import(
      '../../server/services/ticketingApiClient'
    );
    const { normalizeDobParts } = await import('./dobParts');
    let parts = normalizeDobParts(dob);
    if (!parts) {
      /**
       * ASK ONCE, NOT TWICE. Operator instruction, 2026-09-01: *"if we do our
       * job and validate and pass the patient records along, you will not have
       * this issue."*
       *
       * `lookup_patient` found this caller — it does on 95% of queue calls —
       * and the service returned their date of birth with the match. Nothing
       * carried it here, so the agent asked for something the process already
       * held, and 45 calls in fourteen days ended with no ticket because the
       * caller could not answer. On 23 of those we already knew who they were.
       *
       * Only ever for the SAME NAME as the verified match, and only from a
       * match the lookup was certain about. See verifiedIdentity.ts.
       */
      const known = verifiedDobFor(callSid, first, last);
      parts = known ? normalizeDobParts(known) : null;
      if (parts) {
        // No name in the log line: this is the one place a masked identifier
        // would still be the patient.
        console.info('[records] date of birth taken from the verified record for this call');
      }
    }
    if (!parts) {
      /**
       * THE CALLER ALREADY ANSWERED — STOP DEPENDING ON THE MODEL TO RELAY IT.
       *
       * 2026-09-08, the queue lanes, one full business day: 75 substantive
       * calls hit this gate and 53 of them filed nothing. It is the single
       * biggest cause of a call producing no ticket, and the measurement says
       * the gate is not where it fails:
       *
       *  - On 75 of 75, the model called this tool with NO `date_of_birth`
       *    argument at all. `dobShape` reads "(none)" on every refusal, across
       *    surgery, tech and optical.
       *  - In 51 of the 75, the caller's own transcribed words contain a birth
       *    year or a month name. They answered the question that was asked.
       *  - In 42 of the 75 the refusal is the LAST TOOL CALL OF THE CALL, so
       *    the ask-once-then-file escape below never gets its second attempt.
       *    It is unreachable in the majority of cases.
       *
       * The two sources above both go through the model or the record. This
       * one does not: it is what the caller said on this call, taken from the
       * transcript the bridge was already keeping and nothing else could see.
       *
       * ONLY FROM THE TURN THAT ANSWERED THE QUESTION. A caller says surgery
       * dates and appointment dates too, and filing a wrong birthday is worse
       * than filing none — see spokenDob.ts for the adjacency rule and what it
       * still cannot catch.
       */
      const heard = spokenDobAnywhereFor(callSid);
      parts = heard ? normalizeDobParts(heard) : null;
      if (parts) {
        // The line names neither the value nor the patient, for the same
        // reason as the one above it.
        console.info('[records] date of birth taken from what the caller said on this call');
      }
    }
    /**
     * ASK ONCE, THEN FILE IT ANYWAY. Operator ruling 2026-09-04, and the same
     * ruling he gave for optical's office on 2026-09-01. The measurement that
     * settles it: the location gate has this escape and recovered 9 of 11; this
     * gate did not and recovered 0 of 23. See dobEscape.ts.
     */
    let dobStatus: DobStatus | null = null;
    if (!parts) {
      const escape = decideDobEscape(callSid, 'file_records_ticket', dob);
      if (escape.askAgain) {
        /**
         * The first refusal only, and it carries BOTH channels: `message` is
         * the coaching line the agent says, `fix` is what the model itself got
         * wrong. The two branches of `fix` need OPPOSITE corrections — telling
         * the model "ask the caller again" when it simply omitted the argument
         * is what built the loop.
         */
        const copy = dobRefusalCopy(dob);
        return refuseDob(callSid, first, last, copy.message, copy.fix);
      }
      /** Wayne, 2026-12-08, the surgery line's Rule 1 (#562); an urgent symptom is exempt. */
      if (!RECORDS_FILES_WITHOUT_DOB && !urgentRoute) {
        const copy = dobRefusalCopy(dob);
        return refuseDob(callSid, first, last, copy.message, copy.fix);
      }
      dobStatus = escape.status;
      console.info(dobEscapeMarker('file_records_ticket', dobStatus, callSid));
    }

    const lookup =
      cleanProvider || cleanLocation
        ? await ticketingApiClient.lookupProviderAndLocation({
            ...(cleanProvider ? { providerName: cleanProvider } : {}),
            ...(cleanLocation ? { locationName: cleanLocation } : {}),
          })
        : // Nothing to look up. That is a ran-and-matched-nothing, not an
          // outage — say so explicitly so `lookupWasUnavailable` cannot read
          // a bare object as a failure.
          {
            success: true,
            outcome: 'no_match' as const,
            providerId: undefined,
            locationId: undefined,
            locationMatches: [],
            error: undefined,
          };

    /**
     * A LOOKUP THAT NEVER RAN IS NOT AN OFFICE THAT DOES NOT EXIST.
     *
     * `lookupProviderAndLocation` used to catch its own error and answer
     * `{success:false}` — the same shape as a name that matched nobody. Optical
     * read only `locationId`, collapsed the two, and on 2026-08-31 told 43
     * callers their real office did not exist; see `LookupOutcome` in
     * ticketingApiClient. This queue said nothing at all, which on a department
     * under a Corrective Action Plan with HHS OCR is its own problem: the
     * office and doctor a caller named were dropped, and the ticket looks
     * exactly like one where they were never asked.
     *
     * Nothing here refuses. Neither field is a gate on this queue — the module
     * header says so, and a records request that arrives needing a callback is
     * recoverable where a refused caller is not. What changes is that the loss
     * is visible: the caller's words still travel in `locationOfLastVisit` /
     * `lastProviderSeen`, the ids are omitted rather than sent null, this logs
     * loudly, and the priority is raised so the ticket is not filed away as
     * routine with a hole in it.
     *
     * NOT in the description. It carries the CAP clock line and the caller's
     * own words, and it becomes the body of a patient-facing SMS —
     * `docs/BACKEND_HANDOFF.md` lists annotating it under changes that made
     * things worse. There is no staff-notes field on `CreateTicketParams`.
     */
    const lookupUnavailable = lookupWasUnavailable(lookup);
    const lostToOutage =
      lookupUnavailable &&
      ((Boolean(cleanLocation) && !lookup.locationId) ||
        (Boolean(cleanProvider) && !lookup.providerId));
    if (lostToOutage) {
      console.error(
        `[records] ✗ LOOKUP UNAVAILABLE — filing ` +
          `'${cleanLocation || cleanProvider}' with no id. Cause: ${loggableLookupError(lookup)}`,
      );
    }

    // A CALLER WHO PRESSED THE WRONG OPTION IS NOT SENT AWAY.
    //
    // On this line the detector mostly stays quiet on purpose: a records
    // request names other departments' subjects constantly ("the notes from my
    // cataract surgery"), and queueRouting holds those here. What it still
    // catches is the genuinely different request — someone who reached records
    // and wants an appointment.
    // `redirect` was decided above the channel ask, on these same words;
    const filedDepartmentId = routedAway?.departmentId ?? MEDICAL_RECORDS_DEPARTMENT_ID;
    const filedTypeId = routedAway?.requestTypeId ?? cls.requestTypeId;
    const filedReasonId = routedAway?.requestReasonId ?? cls.requestReasonId;
    const filedDescription = routedAway?.note
      ? `${routedAway.note}\n\n${cleanDescription.value}`
      : cleanDescription.value;
    /**
     * THE STATUS GOES FIRST, ABOVE THE CALLER'S OWN WORDS.
     *
     * Operator, 2026-09-04: *"where date of birth would be, you just put
     * unavailable or unmatched, so this way we know what was happening."*
     * It cannot go in the birth columns — they are varchar(2)/(2)/(4) — so it
     * goes where staff actually look, and first, because the point is that
     * nobody matches this to a chart without checking the recording.
     */
    /**
     * THE STATUS DOES NOT GO IN THE DESCRIPTION.
     *
     * That field becomes the body of a patient-facing SMS — `opticalTools`
     * sanitizes it to GSM-7 for exactly that reason, and BACKEND_HANDOFF
     * section 6 lists "annotating unrouted tickets in description" among the
     * changes caught in review. Prepending "Confirm identity from the call
     * recording before matching this to a chart" would have texted the
     * caller an instruction meant for staff (Codex, PR #268 round 5).
     *
     * The operator's ruling — *"where date of birth would be, you just put
     * unavailable or unmatched, so this way we know what was happening"* —
     * is about STAFF knowing. `callData` carries it to the ticket's own
     * call-metadata columns, which no message to the patient reads.
     */
    const filedDescriptionWithDobStatus = filedDescription;
    const dobStaffNote = dobStatus ? dobStatusNote(dobStatus) : undefined;
    if (routedAway) {
      console.info(
        `[records] routed to ${routedAway.departmentName} (dept ${routedAway.departmentId}) — ` +
          `${routedAway.requestReason}`,
      );
    }

    // v313: the callback number is read back before the ticket files, and a
    // number the caller stated beats the caller ID (callbackConfirm.ts).
    const callback = decideCallback('file_records_ticket', callSid, callbackBase);
    if (callback.kind === 'ask') return callback.result;
    const filedCallback = callback.reason === 'not_read' ? normalizePhone(callbackBase) : callback.digits || PHONE_NOT_PROVIDED;
    // An extension belongs to the number it was said with: none when the gate filed another (Codex P2 on #577).
    const filedExtension = callback.reason !== 'not_read' && callback.digits !== callbackBase.replace(/\D/g, '').slice(-10) ? undefined : callbackExtension;
    // An outside office's number is never the patient's phone (see `callbackReachesOffice`): file
    // "not provided" (the ticketing app's non-dialable value, no welcome SMS) and carry the number the
    // office can be reached at on the staff-only note.
    const filedPatientPhone = callbackReachesOffice ? PHONE_NOT_PROVIDED : filedCallback;
    const requesterCallbackNote = callbackReachesOffice && filedCallback !== PHONE_NOT_PROVIDED
      ? `Requester callback: ${filedCallback} reaches the requesting office, not the patient ` +
        `(${input.callback_source === 'given' || callback.reason === 'stated_confirmed' || callback.reason === 'stated_unconfirmed' ? 'given by the caller' : 'caller ID, unverified'})`
      : undefined;

    // ONE ENDPOINT, ALWAYS. create-ticket, with the department stated.
    // Never submit-ticket: it re-derives the DEPARTMENT server-side and
    // defaults to 8.
    const res = await createTicketDurable({
      ...ticketIdentityFields(callSid, first, last, str(input.date_of_birth)),
      departmentId: filedDepartmentId,
      requestTypeId: filedTypeId,
      requestReasonId: filedReasonId,
      // Omitted, not blanked, when the ask was spent: the app treats a missing
      // name as missing and a blank one as a name.
      ...(first ? { patientFirstName: first } : {}),
      ...(last ? { patientLastName: last } : {}),
      // Last ten digits, not the raw string and not all of `digits` — see
      // normalizePhone() in utils/phone.ts. The floor+ceiling above already
      // refused anything that isn't one plausible phone number, so this is
      // exactly ten digits or it wasn't reached. Traced 2026-08-21: the raw
      // string is what filed zero tickets across 3 calls / 32 POSTs over 14
      // days (their schema caps patientPhone at 20 chars, the raw string has
      // no upper bound). Safe format-wise: their own sendSMS() normalizer
      // strips non-digits and re-derives this same string before dialing out.
      patientPhone: filedPatientPhone,
      patientEmail: str(input.email) || undefined,
      preferredContactMethod: 'phone',
      // Omitted entirely when the escape was taken. create-ticket takes these
      // as optional (traced 2026-09-03), and the columns are varchar(2)/(2)/(4)
      // so a word like "unavailable" could not be stored there even if we tried
      // — the status rides in the description instead, which is what staff read.
      ...(parts
        ? {
            patientBirthMonth: parts.month,
            patientBirthDay: parts.day,
            patientBirthYear: parts.year,
          }
        : {}),
      ...(lookup.providerId ? { providerId: lookup.providerId } : {}),
      ...(lookup.locationId ? { locationId: lookup.locationId } : {}),
      ...(cleanLocation ? { locationOfLastVisit: cleanLocation } : {}),
      locationSource: input.locationSource === 'history' ? 'history' : 'caller',
      locationIdSource: input.locationSource === 'history' ? 'history' : 'caller',
      lastProviderSeen: cleanProvider || undefined,
      description: filedDescriptionWithDobStatus,
      // Raised only when an outage cost us an id we had the name for — never
      // for a name the lookup ran and rejected, which is an ordinary fact
      // about the call. See the block above the lookup for why this is the
      // signal rather than a note in the text.
      priority: urgentRoute ? URGENT_NON_TRANSFER_FILING.priority : lostToOutage ? 'high' : 'medium',
      // Structured, so the ticketing app can stop defaulting mr_cases to
      // 'roa_patient'. Extra fields are ignored by an endpoint that does not
      // read them yet, which is why they are safe to send today — but the
      // ticketing app is the half that has to change for the clock to be right.
      //
      // A ticket ROUTED AWAY carries no records metadata at all (v147, #381):
      // it left Medical Records, so no pathway, clock, form or requestor.
      //
      // NOT SENT for a request KEPT here for want of a name whose requester is
      // ON the clock (v127). It reads as another team's — an appointment, a
      // pair of glasses — and the app takes a pathway the voice side states
      // as a classification no person needs to confirm (`decidePathway`,
      // `needsReview: false`), so sending `roa_patient` would open a clocked
      // case on the § V.B population for something that is not an access
      // request. Left off, the app puts the case on `pathway_review` and a
      // person decides — where the teardown stub for the same call lands
      // today. A third party's stays: off the clock, off that report, and
      // who asked is what this tool knows on every filing.
      ...(routedAway
        ? {}
        : {
            ...(notAccess
              // v225: who asked, and nothing that states a pathway or a
              // clock: what the app's intake keeps for a correction or a
              // cancellation. A stated pathway is the one field `decidePathway`
              // takes without review, so it is never sent for a request that
              // is not access.
              ? { requestorType: cap.requesterType }
              : {
                  requestorType: cap.requesterType,
                  // LOGGED, CLOCK NOT STARTED when the link goes out: the signed form is
                  // the written request and starts the clock on the same case (owner,
                  // 2026-09-27). A redirected ticket never carries a form — it left
                  // Medical Records.
                  requestPathway: formChannel && !redirect ? 'pending_authorization' : cap.pathway,
                  capClockApplies: formChannel && !redirect ? false : cap.onClock,
                }),
            ...(formChannel && !redirect ? { formChannel } : {}),
            // v188: onto the records case as `delivery_method_requested`, which
            // no voice path set before. `deliveryMethodRequested` is the field
            // ticketing-app #443 (merged 2026-11-08) added to create-ticket and
            // writes onto the case it opens. That field is an enum with no
            // fallback, so a value outside CASE_DELIVERY_METHODS is a 400:
            // caseDeliveryMethod only ever returns one of four values in it.
            // An app without #443 strips the field (its schema is not strict).
            ...(caseDeliveryMethod(deliveryMethod) && !notAccess
              ? { deliveryMethodRequested: caseDeliveryMethod(deliveryMethod) }
              : {}),
            // A NAME, not a description. The ticketing agent, 2026-08-13: "Send
            // requestorName even when the requester is the patient. Zero of 470 rows
            // carry one. The name is the evidence that a classification was made;
            // without it an audit cannot tell 'confirmed patient' from 'defaulted to
            // patient', which is the hole we are climbing out of."
            //
            // "I am the patient" is not evidence of anything. When the requester IS
            // the patient the name is theirs; otherwise it is whatever they said,
            // which is where the organisation usually sits ("SCAN Health Plan",
            // "an attorney at Lexitas").
            requestorName:
              cap.requesterType === 'patient' ? `${first} ${last}`.trim() || undefined : requesterRaw,
          }),
      callData: {
        agentUsed: 'records',
        ...(callSid ? { callSid } : {}),
        // Staff-only. Never the description — that is an SMS body.
        ...(dobStaffNote || filedExtension || destinationAfterFiling || callbackAlternateLine(callback) || requesterCallbackNote
          ? {
              transcript: [
                dobStaffNote,
                filedExtension ? `Callback extension: ${filedExtension}` : null,
                callbackAlternateLine(callback),
                requesterCallbackNote,
                destinationAfterFiling ? `${DESTINATION_AFTER_FILING_PREFIX}${oneLine(deliverTo)}` : null,
              ]
                .filter(Boolean)
                .join('\n'),
            }
          : {}),
      },
      // Guarded: callSid can be a sentinel ("unknown", "latest", ...), never
      // a real Twilio SID, when the retry lands on someone else's key.
      // `patient_scope` is PCP's: a clinic asking for two patients' records on
      // one call needs two keys, or the second comes back as the first's
      // ticket. Not a schema field, so no model on any lane is offered it.
      // Codex P1, #351.
      ...(isTwilioCallSid(callSid) ? { idempotencyKey: `call-${callSid}${scope}` } : {}),
    }, { addsDestination: destinationAfterFiling });

    if (!res.success || !res.ticketNumber) {
      const failed = postFailureToolResult(res, 'file_records_ticket');
      // A field the tool can ask for is a question, and an outage the outbox
      // is holding is already persisted: both are answered as before. A
      // queued filing is filed as far as this call is concerned, so its
      // carried name halves are forgotten like a filed one's — or the next
      // patient on the call inherits this one's surname (Codex P2 on #376).
      if (!res.terminal || 'missingFields' in failed) {
        if (res.queued) forgetNameHalves(callSid, scope);
        return failed;
      }

      // A refusal the caller cannot fix. Log the request BEFORE anybody is
      // told it is logged — see RECOVERED_AFTER_REFUSAL_FIX.
      const other = otherReasonFor(MEDICAL_RECORDS_DEPARTMENT_ID)!;
      /**
       * THE REQUEST TRAVELS ON THE RECOVERY — v166, ticket 70217.
       *
       * The recovery used to send only the sweep placeholder as its
       * description, which the ticketing app reads as "Callback needed -
       * reason not captured" (`no-reason.ts`). On 70217 the caller was read
       * their ticket number and the ticket said nobody knew why they called,
       * though the model had written the request into `request_description`.
       * The request in the model's own words is what every ordinary filing
       * sends as the description, so it goes here too (GSM-7 sanitised). A
       * name rides only when this call VALIDATED one — a half name or an
       * unconfirmed one stays on the staff line.
       *
       * If the app refuses THAT as well, the placeholder is sent once more:
       * the placeholder is the shape the app never re-routes or re-refuses,
       * and a logged request without its reason beats no request.
       */
      const known = verifiedIdentityFor(callSid);
      const requestText = sanitizeForSms(description).value.trim();
      const recoveryWith = (recoveryDescription: string) => createTicketDurable({
        departmentId: MEDICAL_RECORDS_DEPARTMENT_ID,
        requestTypeId: other.requestTypeId,
        requestReasonId: other.requestReasonId,
        // Only when the verified identity is THIS request's patient: same name
        // as given here, and not a scoped (multi-patient) filing. (Codex, PR #420.)
        ...(known?.firstName && known?.lastName && !patientScope(input.patient_scope)
          && known.firstName.trim().toLowerCase() === first.trim().toLowerCase()
          && known.lastName.trim().toLowerCase() === last.trim().toLowerCase()
          ? { patientFirstName: known.firstName, patientLastName: known.lastName }
          : {}),
        patientPhone: filedPatientPhone,
        preferredContactMethod: 'phone',
        description: recoveryDescription,
        priority: 'high',
        callData: {
          agentUsed: 'records',
          ...(callSid ? { callSid } : {}),
          transcript: recoveryAfterRefusalNote({
            statusCode: res.statusCode,
            redirect,
            name: `${first} ${last}`.trim() || undefined,
            dob: parts ? `${parts.month}/${parts.day}/${parts.year}` : undefined,
            requester: requesterRaw || cap.requesterType,
            request: cleanDescription.value,
            phone: filedCallback,
            callSid,
            staffLines: [
              dobStaffNote,
              filedExtension ? `Callback extension: ${filedExtension}` : undefined,
              callbackAlternateLine(callback) ?? undefined,
              requesterCallbackNote,
            ],
            office: cleanLocation || undefined,
            provider: cleanProvider || undefined,
            email: str(input.email) || undefined,
          }),
        },
        // The same key as the refused POST and as the teardown sweep: the app
        // stores a key only once a ticket exists, so the refusal left none,
        // and the sweep collapses onto this ticket instead of opening another.
        ...(isTwilioCallSid(callSid) ? { idempotencyKey: `call-${callSid}${scope}` } : {}),
      // Held with the outbox row too, so a recovery queued in an outage and
      // refused on its replay still files with the placeholder (v205). The
      // outbox stores it only beside a description it differs from.
      }, { refusalFallbackDescription: SWEPT_TICKET_DESCRIPTION });
      let recovery = await recoveryWith(requestText || SWEPT_TICKET_DESCRIPTION);
      if (requestText && !recovery.success && !(recovery as { queued?: boolean }).queued && recovery.terminal) {
        console.warn(
          `[records] the recovery with the request text was refused too — retrying with the placeholder ` +
            `(${callSid || 'no call reference'})`,
        );
        recovery = await recoveryWith(SWEPT_TICKET_DESCRIPTION);
      }
      const queued = (recovery as { queued?: boolean }).queued === true;
      if (!(recovery.success && recovery.ticketNumber) && !queued) {
        console.error(
          `[records] ✗✗ the filing AND its recovery were both turned down — this request is NOT logged ` +
            `(${callSid || 'no call reference'})`,
        );
        return { ...failed, fix: REFUSAL_NOT_LOGGED_FIX } as ToolResult;
      }
      console.warn(
        `[records] filing refused (HTTP ${res.statusCode ?? '?'}) — recovered as ` +
          `${recovery.ticketNumber ?? 'a queued ticket'} in Medical Records (${callSid || 'no call reference'})`,
      );
      forgetNameHalves(callSid, scope);
      // A general ticket for a person to route; no link goes out from here.
      noteCallFact(callSid, RECORDS_RECOVERED_FACT);
      return {
        success: true,
        ...(recovery.ticketNumber
          ? {
              ticket_number: recovery.ticketNumber,
              message:
                `Filed as ${recovery.ticketNumber}. Read the ticket number back to the caller and say the ` +
                'team will follow up. Do not promise a date.',
            }
          : {
              filed_pending: true,
              message:
                'Their request has been recorded and our team will follow up. Say that. There is no ticket ' +
                'number yet — do not read one back, do not invent one, and do not ask them to call back.',
            }),
        recovered_after_refusal: true,
        form_applies: false,
        fix: RECOVERED_AFTER_REFUSAL_FIX,
      } as ToolResult;
    }

    // The request filed, so the halves it carried have done their job.
    forgetNameHalves(callSid, scope);

    // A records request exists on this call: `send_records_form` may now
    // re-send. A request routed out of Medical Records is not one — it
    // carries no form — so it gets its own fact and the re-send refuses it;
    // so does one kept here for want of a name, which reads as another
    // team's and was never offered a form.
    // A correction or a cancellation carries no form either (v225), so the
    // re-send refuses it the same way: "there is no form to sign for this
    // request".
    noteCallFact(
      callSid,
      routedAway
        ? RECORDS_ROUTED_AWAY_FACT
        : notAccess ? RECORDS_HELD_NO_FORM_FACT : RECORDS_FILED_FACT,
    );
    // v313: a records request filed with no destination, so a destination
    // given later on this call is carried to the ticket (see the fact).
    if (!routedAway && !notAccess && !redirect && !formChannel && !deliverTo && !res.alreadyFiled) {
      noteCallFact(callSid, RECORDS_FILED_NO_DESTINATION_FACT);
    }

    const sendForm = Boolean(formChannel) && !redirect;
    const formSent = sendForm && res.form?.sent === true;
    const byText = formChannel === 'sms';
    const formMessage = redirect
      ? undefined
      : formSent
        ? `Filed as ${res.ticketNumber}. Tell them: your request is logged, and I've just sent a link by ` +
          `${byText ? 'text to this number' : 'email to that address'} — a short form, about four minutes, ` +
          `and you sign at the end; that is what lets us release the records. Read the ticket number back. ` +
          `Do not promise a date.`
        : sendForm
          ? `Filed as ${res.ticketNumber}. The link could NOT be sent just now. Tell them the request is ` +
            `logged and the records team will send them the authorization form. Read the ticket number back.`
          : spokenDirections
            ? `Filed as ${res.ticketNumber}. Tell them: your request is logged; to sign the authorization, ` +
              `${WEBSITE_DIRECTIONS}. Read the ticket number back. Do not promise a date.`
            : undefined;

    // A repeat filing never sends the signing form: the ticketing app only adds
    // the filing's details to the ticket it already has. So the model is told
    // what this filing did NOT do, and how to do it (Codex P2 on #404).
    const formAlreadySent = sendForm && callFactNoted(callSid, `${RECORDS_FORM_SENT_FACT}:${formChannel}`);
    if (formSent) noteCallFact(callSid, `${RECORDS_FORM_SENT_FACT}:${formChannel}`);
    const repeatFormNote = formAlreadySent
      ? `The signing link was already sent by ${byText ? 'text' : 'email'} earlier on this call. Do not ` +
        'send it again unless the caller says it has not arrived.'
      : sendForm
      ? `This filing did not send a signing form. If the caller wants the link, call send_records_form ` +
        `once with channel "${byText ? 'sms' : 'email'}".`
      : spokenDirections
        ? `If the caller has not yet heard how to sign the authorization, tell them: ${WEBSITE_DIRECTIONS}.`
        : undefined;

    /**
     * v313 (Support Desk, Dec 9: VA-96098 "by email" with no address): the
     * agent confirms a delivery only after this tool echoes it from what was
     * filed. Not on a link (the form collects it), a redirect or non-access
     * work, where no destination applies.
     */
    const echoApplies = !redirect && !notAccess && !routedAway && !sendForm && !spokenDirections;
    // A repeat filing echoes a delivery only when the app confirmed the
    // addition reached the ticket (Codex P2 on #577, 4db78b9e).
    const reachedTicket = !res.alreadyFiled || (res as { addition?: string }).addition === 'added';
    const methodOnTicket = deliveryMethod && deliveryMethod !== 'unspecified' ? deliveryMethod : undefined;
    const deliveryEcho = !echoApplies
      ? undefined
      : methodOnTicket && deliverTo && reachedTicket
        ? { delivery_on_ticket: 'method_and_destination',
            line: ` The ticket says: by ${methodOnTicket} to ${oneLine(deliverTo)}. You may confirm exactly that, nothing more.` }
        : { delivery_on_ticket: 'not_captured', line: RECORDS_DELIVERY_NOT_ON_TICKET_LINE };

    return {
      success: true,
      ticket_number: res.ticketNumber,
      ...(deliveryEcho ? { delivery_on_ticket: deliveryEcho.delivery_on_ticket } : {}),
      ...(sendForm || spokenDirections
        ? { form_channel: spokenDirections ? 'verbal' : formChannel, form_sent: formSent }
        : {}),
      ...(sendForm && !formSent && res.form?.error ? { fix: `The app did not send the link: ${res.form.error}. You may offer the other channel once with send_records_form.` } : {}),
      // REPORT WHAT WAS FILED, not what the home queue classified it as.
      //
      // These used to report `cls`, the home-queue classification, even when
      // the ticket had been redirected. A live curl on 2026-08-13 filed "my
      // glasses broke at the hinge" into Optical and reported reason 542 —
      // department 3's catch-all, which is not on the ticket and not the
      // department's. The number the agent reads back has to be the number a
      // person will find.
      request_reason: routedAway ? routedAway.requestReason : cls.requestReason,
      request_reason_id: filedReasonId,
      // Say plainly what is missing, so the agent can still ask before the call
      // ends rather than a clerk chasing it tomorrow.
      ...(!redirect ? { requester_type: cap.requesterType } : {}),
      cap_clock_applies: !redirect && cap.onClock,
      // Not on a routed-away ticket: there is no records destination to ask
      // for, and the note would contradict the `fix` below (Codex P2 on #356).
      ...(deliverTo || destinationHeard || redirect || notAccess ? {} : { note_destination: 'No destination captured — ask where these should be sent.' }),
      // v232: closed set, no PHI, on the timeline allow-list. How often the
      // transcript, not the model, carried the method or the destination.
      ...(methodHeard ? { method_heard: true } : {}),
      ...(destinationHeard ? { send_to_heard: 'stated' } : {}),
      // v225: closed set, no PHI, on the timeline allow-list: how many
      // records-line filings were a correction or a cancellation is a count.
      ...(notAccess ? { records_work: notAccess } : {}),
      ...(routedAway
        ? {
            routed_to: routedAway.departmentName,
            routed_department_id: routedAway.departmentId,
            form_applies: false,
            // The model channel, not `message` (v43). The link may already
            // have been offered on the prompt's say-so before this answer.
            fix:
              `This request was routed to the ${routedAway.departmentName} team, not Medical Records, so no ` +
              `signing form applies to it. Do not offer a link, do not ask text or email, and do not call ` +
              `send_records_form. If you already offered a link, tell the caller no form is needed for this ` +
              `request and that the ${routedAway.departmentName} team will follow up.`,
          }
        : notAccess
          ? { form_applies: false, fix: notAccessFix(notAccess, true) }
          : {}),
      // An urgent filing says nothing new to the caller: the plain line below.
      message: routedAway && !urgentRoute
        ? `Filed as ${res.ticketNumber} with our ${routedAway.departmentName} team. Read the ticket number back and say that team will follow up.`
        : formMessage ??
          `Filed as ${res.ticketNumber}. Read the ticket number back to the caller. Do not promise a date or say the records have been sent.${deliveryEcho?.line ?? ''}`,
      // A repeat filing on this call answers for the ticket that exists, last.
      ...repeatFilingFields(res, repeatFormNote),
    };
  },
});

// ---------------------------------------------------------------- re-send

/**
 * THE SECOND CHANCE. The first send rides inside `file_records_ticket`; this
 * is for the caller who says the text did not arrive or wants it by email
 * instead. Gated on a filing having SUCCEEDED on this call — a server-side
 * per-call fact, never a model argument (the v17 P1 lesson). The ticketing
 * app re-mints the single-use token, so the earlier link stops working, and
 * the URL never reaches this process.
 */
/**
 * A refusal that carries guidance for the MODEL (and, when there is something
 * true to say, a line for the caller). `ToolFailure` types only `error`; the
 * bridge JSON-stringifies the whole result, so the extra keys reach the model
 * exactly as `missing()`'s do. The cast is the price of a typed union that
 * predates the `fix` channel.
 */
function refuse(error: string, extra: { fix: string; message?: string }): ToolResult {
  return { success: false, error, ...extra } as ToolResult;
}

registerTool({
  name: 'send_records_form',
  layer: 'agent',
  // A network POST to the ticketing app, bounded like the filing tool's.
  timeoutMs: 20000,
  description:
    'Re-send the signing link for the records request already filed on THIS call — by text or by ' +
    'email — when the caller says it has not arrived or wants the other channel. Only after ' +
    'file_records_ticket has succeeded on this call.',
  input_schema: {
    type: 'object',
    properties: {
      channel: {
        type: 'string',
        description: '"sms" or "email".',
        askAs: 'Would you like it by text or by email?',
      },
      email: {
        type: 'string',
        description: EMAIL_FIELD_DESCRIPTION,
        askAs: EMAIL_ASK,
      },
      call_sid: { type: 'string', description: 'The call id, so the request filed on this call is the one re-sent.' },
    },
    required: ['channel'],
  },
  handler: async (input): Promise<ToolResult> => {
    const callSid = str(input.call_sid);
    const channel = str(input.channel).toLowerCase();
    if (channel !== 'sms' && channel !== 'email') {
      return refuse('channel must be "sms" or "email"', { fix: 'Call again with channel "sms" or "email".' });
    }
    if (!callFactNoted(callSid, RECORDS_FILED_FACT) && callFactNoted(callSid, RECORDS_RECOVERED_FACT)) {
      // The app refused the filing and a recovery ticket holds it (v127). It
      // opened no case for a link to belong to, and a person routes it — so
      // the caller is told the team will follow up, never that there is no
      // form, which is false for a patient's own request.
      return refuse('the request on this call was logged as a recovery ticket', {
        message: 'The team will follow up with you about that.',
        fix:
          'The filing on this call was refused and logged as a recovery ticket (recovered_after_refusal on the ' +
          'filing), so no link can be sent from this call. Do not offer one again and do not call ' +
          'send_records_form again.',
      });
    }
    if (!callFactNoted(callSid, RECORDS_FILED_FACT) && callFactNoted(callSid, RECORDS_HELD_NO_FORM_FACT)) {
      // Kept in Medical Records for want of a name, but it reads as another
      // team's and no form was ever offered for it (v127). Same refusal as
      // the routed-away one below, without its "another team", which is false
      // here.
      return refuse('the request on this call carries no signing form', {
        message: 'There is no form to sign for this request — the team will follow up with you.',
        fix:
          'The request filed on this call has no signing form (form_applies was false on the filing). ' +
          'Do not offer a link again and do not call send_records_form again.',
      });
    }
    if (!callFactNoted(callSid, RECORDS_FILED_FACT) && callFactNoted(callSid, RECORDS_ROUTED_AWAY_FACT)) {
      // The request on this call left Medical Records, so there is nothing to
      // sign. Refused here rather than asked of the ticketing app, whose
      // (correct) refusal used to come back as "the records team will send the
      // form to you instead" — a promise to a caller whose ticket is with
      // another team. The message is true, so it may be spoken.
      return refuse('the request on this call was routed out of Medical Records', {
        message: 'This request went to another team, so there is no form for you to sign — they will follow up with you.',
        fix:
          'The request filed on this call was routed out of Medical Records (see routed_to on the filing), so ' +
          'no signing form applies. Do not offer a link again and do not call send_records_form again.',
      });
    }
    if (!callFactNoted(callSid, RECORDS_FILED_FACT)) {
      // No `message`: an instruction to the model must never sit in the channel
      // the agent speaks (v43).
      return refuse('no records request filed on this call', {
        fix:
          'No records request has been filed on this call yet, so there is nothing to re-send. File it ' +
          'with file_records_ticket (with form_channel) — the link goes out with the filing.',
      });
    }
    const email = str(input.email);
    if (channel === 'email' && !email) {
      return missing(['email'], "What's the email address? Please spell it out for me.");
    }
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const r = await ticketingApiClient.sendRecordsIntakeLink({
      callSid,
      channel,
      ...(email ? { email } : {}),
    });
    if (!r.success) {
      return refuse(r.error ?? 're-send failed', {
        message: 'I was not able to send that just now. The records team will send the form to you instead.',
        fix: `The re-send failed (${r.error ?? 'unknown'}). Do not try again on this call; say the team will send it.`,
      });
    }
    noteCallFact(callSid, `${RECORDS_FORM_SENT_FACT}:${channel}`);
    return {
      success: true,
      form_channel: channel,
      form_sent: true,
      message:
        channel === 'sms'
          ? 'Sent. Tell them a text with the link is on its way to this number; it takes about four minutes and they sign at the end.'
          : 'Sent. Tell them the email with the link is on its way; it takes about four minutes and they sign at the end.',
    };
  },
});
