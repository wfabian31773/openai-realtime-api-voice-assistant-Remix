import { PCP_HANDOFF_NOT_ATTEMPTED_REASONS } from './handoffNotAttempted';
import { z } from 'zod';
import { PCP_CALL_PURPOSE_SLUGS, PCP_DISPOSITIONS, assertPcpDisposition } from './policy';
import { PCP_FACILITY_TYPES } from './director';
import { spokenDates } from '../services/identityArgGuard';

const optionalText = (max: number) => z.string().trim().min(1).max(max).optional();

/**
 * The payload schema's own ceiling on `narrative`, EXPORTED so a caller that
 * builds a long one can trim to fit instead of discovering the limit as a
 * local safeParse failure.
 *
 * That failure mode is not hypothetical and it is the worst shape this path
 * has: `submitPcpTicket` safeParses BEFORE the wire, so an over-long
 * narrative files NOWHERE — no POST, no 400 in `voice_agent_api_logs`, just a
 * console line. The teardown sweep pastes the caller's own words into the
 * narrative precisely so a human can route a call nobody classified, which
 * makes the longest calls the ones most likely to be silently dropped by it.
 *
 * Exported rather than duplicated because a second hand-written 12000 is the
 * `explicitAsk.ts` noun-list shape: two copies that drift and nothing says so.
 */
export const NARRATIVE_MAX_CHARS = 12000;

export const PcpTicketPayloadSchema = z.object({
  callSid: z.string().trim().min(3).max(120),
  agentSlug: z.literal('pcp'),
  agentVersion: z.string().trim().min(1).max(50),
  callerName: z.string().trim().min(1).max(200),
  /**
   * OPTIONAL SINCE 2026-09-16, AND THIS SIDE MUST NOT BE STRICTER THAN THE
   * APP'S. Operator: "I think we need to address the ticketing application as
   * well to allow for this lightly gated department."
   *
   * Until now these four were required here AND in the app, and `buildPayload`
   * satisfied both by sending the literal string "Not provided" for fields the
   * caller had never been asked about. That string then sat in a column a
   * staffer reads. The fix is in both schemas at once, because this one
   * safeParses BEFORE the wire: a field the app would accept and this rejects
   * files NOWHERE, with no POST and no 400 in `voice_agent_api_logs`.
   *
   * SHIP ORDER IS LOAD-BEARING, and it runs the other way round. ticketing-app
   * #275 must deploy FIRST. Omitting a field the deployed app still requires
   * is an HTTP 400, which is exactly how 17 requests became nothing on
   * 2026-09-14.
   */
  callerRole: optionalText(160),
  callerOrganization: optionalText(255),
  callerFacilityType: z.enum(PCP_FACILITY_TYPES).optional(),
  callerCallbackNumber: optionalText(40),
  /**
   * How the caller wants the answer back — the operator's fifth field.
   * Deliberately NOT `.email()`; see the app-side schema for why a strict
   * validator here would lose the whole request rather than one field.
   */
  callerEmail: optionalText(320),
  deliveryPreference: optionalText(200),
  statedRelationship: optionalText(500),
  callPurpose: z.enum(PCP_CALL_PURPOSE_SLUGS),
  disposition: z.enum(PCP_DISPOSITIONS),
  /**
   * THE ONE SANCTIONED EXCEPTION to allowedDispositions — the operator's own
   * ruling, not a loophole.
   *
   * 2026-08-09: a professional who asks for a person gets one, "whatever the
   * call is about and whatever intake is still missing — the staffer who picks
   * up collects what they need." The director implements that by forcing
   * HAND_OFF regardless of the classified purpose.
   *
   * The ticket then has to record what actually happened. Without this flag
   * `assertPcpDisposition` rejected it, and on the operator's test call
   * CA62a1245d that produced a deadlock with no floor: the handoff needed a
   * durable ticket first, the ticket was refused for carrying HAND_OFF on
   * purpose `check_patient_scheduled`, and terminate_call then refused four
   * times because no disposition had been recorded. 188 seconds, nothing
   * filed, and the agent could not hang up.
   *
   * Set ONLY by the director's explicit-ask grant. It never widens what a
   * purpose allows anywhere else, and it travels with the ticket so a reviewer
   * can see why this one carries HAND_OFF.
   */
  dispositionGrantedByExplicitAsk: z.boolean().optional(),
  urgency: z.enum(['routine', 'normal', 'high', 'urgent']).default('normal'),
  verificationStatus: z.enum(['not_required', 'pending', 'verified', 'failed']).default('pending'),
  patientFirstName: optionalText(120),
  patientLastName: optionalText(120),
  patientDob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  patientMrn: optionalText(100),
  patientPhone: optionalText(40),
  providerRequested: optionalText(255),
  officeLocation: optionalText(255),
  narrative: z.string().trim().min(1).max(NARRATIVE_MAX_CHARS),
  transcript: optionalText(50000),
  handoff: z.object({
    requested: z.boolean(),
    requestedAt: z.string().datetime().optional(),
    attempted: z.boolean(),
    attemptedAt: z.string().datetime().optional(),
    destination: optionalText(80),
    humanAnswerStatus: optionalText(80),
    connectedAt: z.string().datetime().optional(),
    finalStatus: z.enum(['NOT_REQUESTED', 'REQUESTED', 'HANDOFF_UNAVAILABLE', 'DIALING', 'CONNECTED', 'NO_ANSWER', 'FAILED']),
    failureReason: optionalText(1000),
    fallbackTicketStatus: optionalText(80),
  }).optional(),
  /**
   * WHY NO DIAL WENT OUT. Declared here and set from `buildPayload`; the model
   * never supplies it. `src/pcp/handoffNotAttempted.ts` is the whole rule, and
   * the reason it exists.
   *
   * THIS SIDE MUST NOT BE STRICTER THAN THE APP'S, and the enum is REFERENCED
   * rather than retyped so it cannot drift from the one
   * `pcpPolicyTablesAgree.test.ts` reconciles against.
   */
  handoffNotAttemptedReason: z.enum(PCP_HANDOFF_NOT_ATTEMPTED_REASONS).optional(),
  failureInformation: optionalText(2000),
}).strict();

export type PcpTicketPayload = z.infer<typeof PcpTicketPayloadSchema>;
export type PcpTicketResponse = {
  success: boolean;
  ticketId?: number;
  ticketNumber?: string;
  cached?: boolean;
  error?: string;
  /** HTTP status of a failed POST; absent on a timeout, a network failure or a local refusal. */
  statusCode?: number;
};

export type PcpTicketClient = { createPcpTicket(payload: PcpTicketPayload): Promise<PcpTicketResponse> };
type Client = PcpTicketClient;

/**
 * HOW A PCP CALL ENDED, WHEN THAT ENDING TAKES ITS EMPTY TICKETS WITH IT.
 *
 * Operator, 2026-10-19: "any caller that hangs up will not get their ticket
 * submitted, plain and simple" — and, from 2026-10-01, a caller who goes to
 * the queue gets no ticket either. The ticketing app's
 * `/api/voice-agent/pcp-ticket/withdraw` closes and archives this call's PCP
 * Support tickets that name no patient and nobody has touched; it decides from
 * its own rows (`lib/pcp/withdraw-on-leave.ts` in that repo), so a ticket that
 * names a patient is kept whatever the agent sends here.
 */
export type PcpWithdrawReason = 'caller_hung_up' | 'sent_to_queue';

/**
 * Names the agent writes when it has none. The ticketing app's
 * `withdraw-on-leave.ts` carries the same list and is the authority; this copy
 * only decides what the caller is TOLD on the way to the queue, so a drift
 * here can cost a clause of the warning, never a ticket.
 */
const PLACEHOLDER_NAME =
  /^(unknown|patient|caller|none|n\/?a|unnamed|unnamed caller|unknown patient|unknown caller|not provided|not provided by caller|unclassified_caller|-)$/i;

/** Did the call name a patient — a real first or last name, or a date of birth? */
export function namesAPatient(state: { patientFirstName?: string; patientLastName?: string; patientDob?: string }): boolean {
  const real = (v?: string) => Boolean(v && v.trim() && !PLACEHOLDER_NAME.test(v.trim()));
  // The date of birth takes the same placeholder test: "unknown" or "not
  // provided" in that slot names nobody, and the app judges it the same way.
  return real(state.patientFirstName) || real(state.patientLastName) || real(state.patientDob);
}
export type PcpWithdrawRequest = { callSid: string; reason: PcpWithdrawReason };
export type PcpWithdrawResponse = {
  success: boolean;
  withdrawn?: string[];
  kept?: Array<{ ticketNumber: string; why: string }>;
  error?: string;
};
type WithdrawClient = { withdrawPcpTickets(params: PcpWithdrawRequest): Promise<PcpWithdrawResponse> };

/**
 * Never throws: it runs after the call is over, and a failed withdrawal leaves
 * the ticket where a staffer can close it, which is where it was before.
 */
export async function submitPcpWithdrawal(
  callSid: string,
  reason: PcpWithdrawReason,
  client?: WithdrawClient,
): Promise<PcpWithdrawResponse> {
  try {
    const effectiveClient = client ?? (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
    const res = await effectiveClient.withdrawPcpTickets({ callSid, reason });
    if (res.success && res.withdrawn?.length) {
      console.info(`[PCP-TICKET] ${reason}: withdrew ${res.withdrawn.join(', ')} — named no patient (${callSid})`);
    } else if (!res.success) {
      console.warn(`[PCP-TICKET] ${reason}: withdrawal not applied (${res.error ?? 'unknown'}) — any ticket stays (${callSid})`);
    }
    return res;
  } catch (e) {
    console.warn(`[PCP-TICKET] ${reason}: withdrawal failed — any ticket stays (${callSid}):`, e);
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Make a payload filable without losing the request.
 *
 * The schema is strict by design, but on 2026-08-06 that strictness was
 * throwing away whole tickets over ONE optional field. Two triggers seen in
 * production, both on calls where the caller had already given everything:
 *
 *   - an optional field present as '' or '   '. `optionalText` is
 *     .min(1).optional(), so an ABSENT key is fine and an EMPTY one is fatal.
 *   - patientDob carrying what the caller actually said — "11.11.1977",
 *     "November the eleventh, nineteen sixty-seven" — against a schema that
 *     demands YYYY-MM-DD.
 *
 * Either one made .parse() throw, the tool error reached the model, and the
 * caller was told "the system is consistently blocking the ticket" and, on one
 * call, to phone the medical records department themselves.
 *
 * A detail we cannot format is not a reason to drop a request. Blank optionals
 * become absent; an unparseable date of birth is normalised if we can and
 * otherwise moved into the narrative VERBATIM, so the human who works the
 * ticket still sees exactly what the caller said.
 */
export function sanitizePcpPayload(payload: PcpTicketPayload): PcpTicketPayload {
  const out: Record<string, unknown> = { ...payload };
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === 'string' && v.trim() === '') delete out[k];
  }
  const rawDob = typeof out.patientDob === 'string' ? out.patientDob.trim() : '';
  if (rawDob && !/^\d{4}-\d{2}-\d{2}$/.test(rawDob)) {
    const [iso] = spokenDates(rawDob);
    if (iso) {
      out.patientDob = iso;
    } else {
      delete out.patientDob;
      out.narrative = `${String(out.narrative ?? '')}\n\n[Date of birth as given by caller, not in a storable format: "${rawDob}"]`.trim();
    }
  }
  return out as PcpTicketPayload;
}

/**
 * The local half of `submitPcpTicket`: sanitise, parse, check the disposition.
 * Either the payload that would go on the wire, or the refusal that means
 * nothing was sent. Shared with the held path (v285) so a held row stores
 * exactly the bytes a live POST would have sent.
 */
export function preparePcpTicket(
  payload: PcpTicketPayload,
): { ok: true; payload: PcpTicketPayload } | { ok: false; response: PcpTicketResponse } {
  // safeParse, not parse. A throw here surfaces to the model as a tool error
  // and it improvises — telling the caller the system is broken. A structured
  // failure lets the agent take the fallback path it already has.
  const parsed = PcpTicketPayloadSchema.safeParse(sanitizePcpPayload(payload));
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))];
    console.error(`[PCP-TICKET] payload rejected, ticket NOT filed — fields: ${fields.join(', ')}`);
    return { ok: false, response: { success: false, error: `invalid_payload: ${fields.join(', ')}` } };
  }
  if (parsed.data.dispositionGrantedByExplicitAsk && parsed.data.disposition === 'HAND_OFF') {
    // The operator's ruling outranks the purpose's own list. Logged, never
    // silent — a ticket carrying a disposition its purpose does not normally
    // allow should be explainable from the logs alone.
    console.info(
      `[PCP-TICKET] HAND_OFF on purpose ${parsed.data.callPurpose} — granted by the caller's explicit ask for a person`,
    );
  } else {
    try {
      assertPcpDisposition(parsed.data.callPurpose, parsed.data.disposition);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[PCP-TICKET] disposition rejected for ${parsed.data.callPurpose}: ${detail}`);
      return { ok: false, response: { success: false, error: `disposition_not_allowed: ${detail}` } };
    }
  }
  return { ok: true, payload: parsed.data };
}

export async function submitPcpTicket(payload: PcpTicketPayload, client?: Client): Promise<PcpTicketResponse> {
  const prepared = preparePcpTicket(payload);
  if (!prepared.ok) return prepared.response;
  const effectiveClient = client ?? (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
  return effectiveClient.createPcpTicket(prepared.payload);
}
