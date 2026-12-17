/**
 * Azul Vision NextGen Scheduling Agent (San Diego pilot: Encinitas + Oceanside).
 *
 * Inbound scheduling line backed by the Eye Care scheduling service (Vercel),
 * which proxies NextGen Enterprise and enforces the admin-approved AI Rules
 * (si_* tables managed in the Patient Console → Admin → Scheduling
 * Intelligence). This agent does NOT make scheduling decisions:
 *
 *   - The five sage_* tools are the ONLY scheduling surface. Every one runs
 *     the rules-engine decision gate server-side (master kill switch,
 *     per-location / per-provider / per-appointment-type approvals).
 *   - There are no direct booking tools. Booking flows only through
 *     sage_book, which books in NextGen and then read-back-confirms before
 *     ever claiming success.
 *   - With the master switch OFF the agent can look up, cancel, and take
 *     callbacks — it cannot book.
 *
 * Every tool call is recorded to the per-call tool timeline
 * (src/services/azulToolTimeline.ts) — the SD Pilot dashboard's evidence
 * trail of what the agent actually did on each call.
 *
 * ── Required Replit Secrets ──────────────────────────────────────────────
 *   EYECARE_SCHEDULING_BASE_URL  (optional; defaults to the Vercel prod URL)
 *   EYECARE_AGENT_API_KEY        (bearer token for POST /api/tools/<name>)
 */

import { RealtimeAgent, tool } from '@openai/agents/realtime';
import { z } from 'zod';
import { getPacificTimeContext } from '../utils/timeAware';
import { medicalSafetyGuardrails } from '../guardrails/medicalSafety';
import { escalationDetailsMap } from '../services/escalationStore';
import { markCallConcluded, getCallConclusion } from '../services/callConclusion';
import { recordAzulToolEvent, getAzulTimeline, classifyAzulCall, flushAzulTimeline, type AzulToolEvent } from '../services/toolTimeline';
import { callMetadataForDB } from '../services/callMetadataStore';
import { onCallerSpeechRelease } from '../services/symptomCorroboration';
import { callerSpeech, guardIdentityArgs, surnameDisagrees, lastIdentityAttempt } from '../services/identityArgGuard';
// The prompt lives in its own module so a test can load it without a database.
// See the header of azulSchedulingPrompt.ts for why that matters.
import { ladderVerdict } from './azulHandoffLadder';
import {
  asksCallerToCallOffice,
  attemptRefFromBookAnswer,
  classifyHandoffAnswer,
  isRecordedOutcome,
  isUrgentHandoff,
  modelAnswerForUnrecorded,
  resolveAttemptRef,
  unwrapToolAnswer,
  urgentDialFailedInstruction,
  URGENT_SAFETY_ADVICE,
  supersededHandoffAnswer,
  withdrawnTransferAnswer,
  callbackOnlyAnswer,
} from './azulHandoffOutcome';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import { buildAzulSchedulingPrompt } from './azulSchedulingPrompt';
import type { AzulPrecontext, AzulSchedulingMetadata } from './azulSchedulingPrompt';
export { buildAzulSchedulingPrompt } from './azulSchedulingPrompt';
export type { AzulPrecontext, AzulSchedulingMetadata } from './azulSchedulingPrompt';
import { checkAppointmentOrdinal, checkHandoffIdentity, handoffIdentity, refusalJson } from '../services/azulToolGuards';
import { checkIdentityGrounding } from '../services/identityGrounding';
import { director, directorEnabledFor } from '../director/director';

const EYECARE_BASE_URL =
  process.env.EYECARE_SCHEDULING_BASE_URL ||
  'https://eyecare-scheduling-agent-wayne-fabians-projects.vercel.app';

/** Declared to the service on every tool call (X-Agent-Version), which is how
 *  server-side gates can tighten for new builds without breaking old ones.
 *  `azulSchedulingAgentConfig.version` below is the same value — this constant
 *  exists only because the config object is defined further down the file. */
const AZUL_AGENT_VERSION = '2.28.0';

// ─────────────────────────────────────────────────────────────────────────
// HTTP client — every scheduling tool executes on the Eye Care service.
// ─────────────────────────────────────────────────────────────────────────

// Per-tool client timeouts. Availability/booking can legitimately take
// 40-60s when NGE's gateway is slow (pilot call 2026-07-20: availability
// returned REAL slots at 46s, 16s after the old 30s abort had already
// bailed the caller to an api_failure callback). The prompt covers the
// wait verbally; Vercel's tools API allows 120s.
// ── No-dead-air heartbeat ────────────────────────────────────────────────
// While any Eye Care tool call is in flight, the caller must never sit in
// silence (operator requirement 2026-07-20). The session layer registers a
// per-call callback that makes the agent speak a brief holding update;
// tracked() fires it every 15s until the tool returns. Most tools finish
// well under 15s, so this only speaks on genuinely long waits.
// First update fires at 6s (catches the "model forgot the cover line"
// case — pilot call 10's awkward 5-8s silent chain), then every 15s.
const HOLDING_FIRST_MS = 6_000;
const HOLDING_UPDATE_MS = 15_000;
/**
 * Returns whether the update was actually SENT. It is skipped when the agent
 * is already speaking (there is no silence to fill), and the hold ladder needs
 * to know that so it can try the beat again rather than lose it.
 */
const holdingCallbacks = new Map<string, (instructionOverride?: string) => boolean | void>();

/**
 * Calls where verify_patient_identity came back verified. The server injects the
 * personId for these from its own call session, so sage_handoff must NOT also
 * send a patient name — see the patientName param description.
 */
const azulVerifiedCalls = new Set<string>();
/** sage_handoff refusals for want of identity, per call. */
const handoffIdentityRefusals = new Map<string, number>();
/**
 * Calls where the one permitted "I can do that for you" offer has been made.
 *
 * The operator's ladder allows exactly one push-back: *"on first iteration, we
 * should at least push back to try to minimize those calls that are moving
 * forward that shouldn't be."* A caller who asks again has told us the answer,
 * so this flag is what makes the second ask unconditional.
 */
const handoffOfferMade = new Set<string>();

/**
 * `callSid` is accepted too because `handoffOfferMade` is keyed by
 * `callId ?? callSid` — releasing only by callId leaked every callSid-keyed
 * entry for the lifetime of the process. Third review pass, 2026-08-17.
 */
export function releaseAzulCallState(callId: string | undefined, callSid?: string): void {
  for (const key of [callId, callSid]) {
    if (!key) continue;
    azulVerifiedCalls.delete(key);
    handoffIdentityRefusals.delete(key);
    handoffOfferMade.delete(key);
  }
}

/**
 * How many appointments the caller's own lookup returned on THIS call, or null
 * if no successful get_patient_appointments has run.
 *
 * The appointment-ordinal tools (sage_reschedule, sage_confirm_appointment,
 * get_appointment_details, cancel_appointment) all resolve their target from an
 * ordinal in that list, and the server answers `appointment_reference_unknown`
 * when it cannot. That refusal cost 15 blocked calls between 07-27 and 08-03,
 * and sage_reschedule alone burned 34 invocations across 9 calls — the model
 * re-sending an ordinal that could never resolve, roughly two seconds of caller
 * silence each time.
 *
 * The count is already in the timeline: get_patient_appointments records
 * `appointmentCount` in its outcome. So the precondition is answerable locally,
 * before the network call, exactly like guardIdentityArgs does for verification.
 */
function appointmentCountForCall(callId: string | undefined): number | null {
  if (!callId) return null;
  const events = getAzulTimeline(callId);
  if (!events) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.tool !== 'get_patient_appointments') continue;
    const n = (e.outcome as Record<string, unknown> | undefined)?.appointmentCount;
    if (typeof n === 'number') return n;
  }
  return null;
}

/**
 * Thin wrapper: look up this call's appointment count, then apply the pure
 * policy in services/azulToolGuards. Returns a tool-result string to return
 * INSTEAD of calling the service, or null to proceed.
 */
function guardAppointmentOrdinal(
  callId: string | undefined,
  tool: string,
  ordinal: unknown,
): string | null {
  const refusal = checkAppointmentOrdinal(appointmentCountForCall(callId), ordinal);
  return refusal ? refusalJson(tool, refusal) : null;
}
export function registerAzulHoldingCallback(callId: string, cb: (instructionOverride?: string) => boolean | void): void {
  holdingCallbacks.set(callId, cb);
}
export function unregisterAzulHoldingCallback(callId: string): void {
  holdingCallbacks.delete(callId);
}

/**
 * THE HOLD LADDER — 45 seconds, three beats, fixed words.
 *
 * Operator's spec, 2026-08-16, verbatim: *"45 seconds total before we give up,
 * like this, one moment while I try to connect you to the office, 15 seconds,
 * still trying, 15 seconds, my last attempt, 15 seconds, I apologize but it
 * seems our staff are attending other calls at the moment, I will have to take
 * a message for a call back."*
 *
 * `connecting` is spoken by the agent BEFORE the tool is called (it is in the
 * tool description, which is where the model reads it). The other three are
 * server-timed: two injected cut-ins, then the giving-up line on the failure
 * return.
 *
 * WHY FIXED WORDS. The previous instruction said "cut in with ONE short, warm
 * reassurance (vary the wording)". It did not vary — CAa9a11c3f heard "Still
 * trying the office for you — hang tight" repeatedly, and the PCP equivalent
 * on CAdd8ab6dd was word-for-word identical three times across 49 seconds. So
 * the licence bought nothing and cost control of the one script a caller hears
 * while they cannot tell us apart from a dead line.
 *
 * WHY IT NAMES THE END. "My last attempt" is the beat that makes the wait
 * finite. Without it the caller is being strung along and has no idea whether
 * to hang up.
 *
 * These are ENGLISH SOURCE. The agent speaks the caller's language, so the
 * directive says "in their language" — the words are the contract, the
 * language is the caller's. (Measured: this line takes Spanish calls — one
 * caller opened "Operadora, por favor".)
 */
export const HOLD_LADDER = {
  connecting: 'One moment while I try to connect you to the office.',
  stillTrying: 'Still trying to reach them — thank you for holding.',
  lastAttempt: "I'm making one last attempt to reach them now.",
  givingUp:
    'I apologize, but it seems our staff are attending other calls at the moment. ' +
    'I will have to take a message for a call back.',
} as const;

/** Total dial window. The two cut-ins land at 15s and 30s inside it. */
export const HOLD_LADDER_MS = { stillTrying: 15_000, lastAttempt: 30_000, total: 45_000 } as const;

// ── Tier-2 live transfer to the office queue ─────────────────────────────
// The session layer registers a per-call callback that dials a number into
// the caller's Twilio conference (same mechanism as the after-hours urgent
// handoff) and resolves true once a human answers and the AI leg is hung
// up. The transfer TARGET is never model-supplied: it's captured from the
// sage_handoff packet (transferNumberE164), so the agent can only connect
// callers to numbers the rules engine routed.
// `acceptMethod` and `amdVerdict` describe HOW the office leg accepted, and
// they matter more than they look. A keypress proves a human pressed a key.
// A stay-on-line accept only proves the line answered and answering-machine
// detection did not object — which a phone system auto-answering into a hold
// queue satisfies identically. On 2026-07-27 that ambiguity cost an evening:
// callbacks 70 and 72 were read as connected, then as possibly dead air, and
// only the audio recording settled it. Neither signal was persisted; both
// existed solely as console log lines. They are recorded on the callback row
// now (migration 0105).
type AzulTransferOutcome = {
  ok: boolean;
  detail?: string;
  acceptMethod?: 'keypress' | 'stay_on_line';
  amdVerdict?: string;
};
type AzulOfficeTransfer = (toNumber: string, label: string, briefing: string) => Promise<AzulTransferOutcome>;
const officeTransferCallbacks = new Map<string, AzulOfficeTransfer>();
// callId → the console callback row this call's accepted transfer resolved.
// Held so conference join/leave events arriving AFTER the tool call has
// returned can still be attributed to the right row.
const transferBridgeCallbackIds = new Map<string, number>();
// Bridge updates that arrived BEFORE we knew the callback row.
//
// The office leg joins the conference within a second of the accept, but the
// callbackId is only recorded once transfer_to_office's success path runs. A
// participant-join can therefore beat it, and would otherwise be dropped on
// the floor — losing office_joined_at on exactly the fast transfers we most
// want to measure. Buffered here and flushed when the id lands.
const pendingBridgeUpdates = new Map<string, Array<{ officeJoinedAt?: string; officeLeftAt?: string; bridgeSeconds?: number }>>();
const transferTargets = new Map<string, {
  number: string;
  team: string | null;
  handoff: Parameters<typeof fileLocationQueueTicket>[0];
  resultRaw: string;
  office?: string;
}>();
// Calls whose live transfer has already been ACCEPTED by the office.
//
// A successful transfer is terminal: the patient is talking to a human. Once
// a callId is in here, no second dial may run and no
// "TRANSFER NOT ANSWERED" ticket may ever be filed for it.
//
// Why this exists (2026-07-27): staff were being told to call back patients
// who had already been helped. Ticket 39202 said the transfer "did not
// connect" 45 seconds after callback 62 recorded outcome 'transferred_live'
// on the same call — and `transferred_live` is only ever written from the
// outcome.ok branch below, so the transfer demonstrably succeeded. Running
// at 3 of 18 successful transfers (~17%), flat across the day.
//
// The cause is transfer_to_office executing more than once for one call.
// The success path deletes the transferTargets entry, so a *sequential*
// repeat is already harmless — it returns no_transfer_packet and files
// nothing. An *overlapping* repeat is not: both invocations read the target
// before either deletes it, the second dials an office that is already
// merged into the caller's conference, that dial times out at ~45s, and the
// catch files a failure ticket for a call that connected. The 45-second gap
// in the production data is exactly the dial timeout.
//
// Deliberately keyed on success rather than on "a dial is in flight": the
// guarantee staff need is about the OUTCOME, and it holds regardless of how
// the duplicate invocation is interleaved.
const transferredCalls = new Set<string>();

// Transfers that were ATTEMPTED and did not connect, held until the call ends.
//
// The failure ticket used to be filed the instant a dial failed. That is a
// guess, not a fact: transfer_to_office can run more than once on a call, and
// on 2026-07-28 NINE of twelve spurious tickets were filed BEFORE the office
// picked up on a later attempt — the first dial timed out, filed, and then the
// second dial connected. The transferredCalls guard cannot help there, because
// at filing time the success has not happened yet. Guarding only the
// success-then-failure order took the spurious rate from ~21% to ~52%.
//
// Deferring to the terminal sweep removes the ordering problem entirely rather
// than patching one direction of it: at teardown we KNOW whether any attempt
// on this call was accepted. Keeps the full handoff packet too, so the ticket
// routes to the right office instead of the Encinitas default.
//
// THE INVARIANT: each call has a list of unresolved transfer obligations, one
// per registered target still owed, each carrying the sequence number of the
// hand-off that registered it. A ticket settles exactly the obligations whose
// sequence is no greater than the filing's covering sequence (and only urgent
// ones if the ticket is urgent); nothing newer is ever settled by an older
// filing. A live connect settles everything. The end-of-call sweep files every
// obligation still outstanding, each under its own key, until none is left.
//
// Registration rules: the newest target replaces older ROUTINE obligations (an
// older office's packet is no longer the call's), an urgent one replaces all
// older obligations, and a routine target never replaces an urgent one: both
// stay owed, and both are filed if neither is settled.
type TransferObligation = {
  handoff: Parameters<typeof fileLocationQueueTicket>[0];
  resultRaw: string;
  /** A dial for this packet started: the ticket says the transfer was not answered. */
  dialed: boolean;
  /** The registering hand-off's ticket key suffix (see handoffKeySuffix). */
  keySuffix: string;
  /** The registering hand-off's per-call sequence (sentHandoffGeneration). */
  seq: number;
  /** The registering hand-off's computed urgency (isUrgentHandoff over its request and answer). */
  urgent: boolean;
  /**
   * Set for a hand-off's own ticket whose post failed (its response may have
   * been lost after the ticket saved): the sweep retries this exact key, never
   * a different one. Never replaced by a newer registration.
   */
  ticketKey?: string;
  /**
   * With ticketKey: what that key's first post covers (its reserved covering
   * sequence), or undefined when the hand-off was not recorded (its ticket
   * carries no routing and settles nothing but itself).
   */
  coversUpTo?: number;
  /**
   * The office this hand-off was for (sage_handoff locationName, normalized),
   * when known. Urgent duty is never superseded: an urgent obligation is only
   * merged, settled or connected by the same office (see sameOffice).
   */
  office?: string;
  /** After Hours definitively rejected this filing: every retry goes only to its -fb fallback. */
  afterHoursRejected?: boolean;
  /**
   * The filer's symptom routing (caller words on the signed-off list, so the
   * legacy explicit After Hours triple), decided once with the key's first
   * payload: once true, every retry under the key takes that route, even after
   * teardown released the caller's speech. Otherwise the filer assesses each
   * post (new words can still upgrade it).
   */
  symptomUrgent?: boolean;
};

/** A hand-off's office as a comparable key, or undefined when not given. */
function officeKey(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s || undefined;
}
/**
 * The office a hand-off's ticket routes to, ONE resolver for filing and
 * settlement: the routing answer's locationName, then its queueTeam with the
 * team word dropped ('Oceanside OCS', 'Encinitas Front'), then the request's
 * own locationName. Undefined only when none says.
 */
function routedLocationName(answer: { locationName?: unknown; queueTeam?: unknown } | null | undefined, requested: unknown): string | undefined {
  const named = typeof answer?.locationName === 'string' ? answer.locationName.trim() : '';
  const team = typeof answer?.queueTeam === 'string' ? answer.queueTeam.replace(/\s+(ocs|front|team|queue|desk|office)\s*$/i, '').trim() : '';
  const asked = typeof requested === 'string' ? requested.trim() : '';
  return named || team || asked || undefined;
}
/** Same office, or one side unknown (then the old per-call rule applies). */
/**
 * A POSITIVE office match (Wayne, round set 16, replacing the round 11 rule):
 * an unknown office matches only an unknown office. Settling or replacing an
 * office-specific urgent obligation needs the same named office, because a
 * missed page is worse than an extra ticket.
 */
function sameOffice(a: string | undefined, b: string | undefined): boolean {
  return a === b;
}

/**
 * Ticket keys. The ticketing service treats idempotencyKey as opaque (255
 * chars, cached replay), so each hand-off and each obligation gets its own
 * stable key: retries of the same one dedupe, different ones never collide.
 * The old prefixes are kept with a per-call sequence suffix.
 */
function handoffTicketKey(callId: string, suffix: string): string {
  return `azul-handoff-${callId}-${suffix}`;
}
/**
 * THE ROUTE IS PART OF THE KEY, decided at the last moment. Every key above is
 * a base key; the filer posts the After Hours (explicit) ticket under
 * `<base>-ah`, a routine location-queue ticket under the base key, and the
 * location-queue fallback after a refused After Hours post under
 * `<base>-fb`. The routes never
 * share a key, so a replay can never report After Hours for a ticket that went
 * to the location queue, and an upgrade at filing time never replays a
 * location ticket.
 */
const AFTER_HOURS_KEY_SUFFIX = '-ah';
/** The location-queue fallback after a refused After Hours post: its own key, never the After Hours one. */
const FALLBACK_KEY_SUFFIX = '-fb';
/** After Hours responses that confirm the ticket was rejected (never saved): only these fall back. */
const AFTER_HOURS_REJECTED: ReadonlySet<number> = new Set([400, 403, 404, 422]);
/** The first line of a location fallback after a confirmed After Hours rejection. */
const AFTER_HOURS_REJECTED_NOTE = 'After Hours rejected; needs on-call follow-up';
function afterHoursTicketKey(base: string): string {
  return base + AFTER_HOURS_KEY_SUFFIX;
}
function isAfterHoursKey(key: string | undefined): boolean {
  return key !== undefined && key.endsWith(AFTER_HOURS_KEY_SUFFIX);
}
/**
 * An obligation's own key carries its registration sequence (-r<seq>), so it
 * never collides with a call-back ticket already filed under the same
 * callbackId, and the sweep's retries of the same obligation stay stable.
 */
function obligationTicketKey(callId: string, o: TransferObligation): string {
  if (o.ticketKey) return o.ticketKey;
  const suffix = `${o.keySuffix}-r${o.seq}`;
  return o.dialed ? `azul-transfer-fail-${callId}-${suffix}` : handoffTicketKey(callId, suffix);
}
/**
 * A hand-off is keyed by the call-back the service recorded for it, so a retry
 * that joins the same call-back (same callbackId) dedupes onto the same
 * ticket; without a callbackId, by the hand-off's per-call sequence.
 */
function handoffKeySuffix(answer: { callbackId?: unknown } | null, seq: number, urgent = false, office?: string): string {
  const id = answer?.callbackId;
  const base = id !== undefined && id !== null && String(id).trim() !== '' ? `cb${String(id)}` : String(seq);
  // An urgent hand-off that joins an already-ticketed call-back gets its own
  // key, so the service never replays the earlier routine ticket for it. Its
  // office is in the key too (urgent duty is never superseded): an urgent
  // request for another office that shares the call-back is a ticket of its
  // own, while a same-office retry still dedupes.
  const officeSlug = office?.replace(/[^a-z0-9]/g, '');
  // The route is not in this base key: the filer adds it at the last moment
  // (routeTicketKey), once the route is final.
  return urgent ? `${base}-u${officeSlug ? '-' + officeSlug : ''}` : base;
}
/** The sweep's own unresolved-call ticket (the rebook has its own key: rebookTicketKey). */
function sweepTicketKey(callId: string): string {
  return `azul-sweep-${callId}`;
}
const transferObligations = new Map<string, TransferObligation[]>();

/**
 * PENDING FILINGS: a hand-off's own ticket whose post failed (it may still
 * have saved), one entry per ticket key, per call. The entry holds the key's
 * first payload and original coverage; a repeat failure under the same key
 * only counts the attempt, and a success under the key settles the entry. So
 * the sweep files each key once (with its retries), never a duplicate.
 * Registrations (transfer targets) stay in transferObligations.
 */
type PendingFiling = TransferObligation & { ticketKey: string; failures: number };
const pendingFilings = new Map<string, Map<string, PendingFiling>>();
/**
 * A pending filing is keyed by its ROUTED key (the route is part of the key):
 * After Hours duty under <base>-ah, a location-queue ticket under <base>. A
 * location success never clears pending After Hours duty.
 */
function pendingKeyOf(o: { ticketKey: string; symptomUrgent?: boolean }): string {
  return o.symptomUrgent ? afterHoursTicketKey(o.ticketKey) : o.ticketKey;
}
function notePendingFiling(callId: string, o: TransferObligation & { ticketKey: string }): void {
  let byKey = pendingFilings.get(callId);
  if (!byKey) pendingFilings.set(callId, (byKey = new Map()));
  const first = byKey.get(pendingKeyOf(o));
  if (first) {
    // A repeat failure only counts the attempt, and records a rejection.
    first.failures += 1;
    if (o.afterHoursRejected) first.afterHoursRejected = true;
  }
  else byKey.set(pendingKeyOf(o), { ...o, failures: 1 });
}
function settlePendingFiling(callId: string, ticketKey: string): void {
  const byKey = pendingFilings.get(callId);
  if (!byKey) return;
  byKey.delete(ticketKey);
  if (byKey.size === 0) pendingFilings.delete(callId);
}
/** Keep only the pending filings that pass the filter. */
function keepPendingFilings(callId: string, keep: (o: PendingFiling) => boolean): void {
  for (const [key, o] of pendingFilings.get(callId) ?? []) if (!keep(o)) settlePendingFiling(callId, key);
}
/** Everything still owed on the call: registrations and pending filings. */
function outstandingObligations(callId: string): TransferObligation[] {
  return [...(transferObligations.get(callId) ?? []), ...(pendingFilings.get(callId)?.values() ?? [])];
}
/** One owed filing across re-registration: a pending filing by its routed key, a registration by its hand-off. */
function obligationId(o: TransferObligation): string {
  return o.ticketKey ? 'p:' + pendingKeyOf({ ticketKey: o.ticketKey, symptomUrgent: o.symptomUrgent }) : `r:${o.keySuffix}-r${o.seq}`;
}

/** A transfer was registered (see the registration rules above). */
function promiseTransfer(
  callId: string,
  packet: { handoff: TransferObligation['handoff']; resultRaw: string; keySuffix: string; seq: number; urgent: boolean; office?: string; symptomUrgent?: boolean },
): void {
  // The handler's own urgency is passed in: the stored packet does not carry
  // the request's method, so recomputing it here could read urgent as routine.
  // An urgent obligation is replaced only by an urgent one for the same office,
  // and one owed on the After Hours route only by one owed on that route too.
  const packetAfterHours = packet.handoff.handoffReason === 'urgent_symptom' || packet.symptomUrgent === true || symptomHeard.has(callId);
  const kept = (transferObligations.get(callId) ?? []).filter(
    (o) => o.urgent && (!packet.urgent || !sameOffice(o.office, packet.office) || (needsAfterHours(callId, o) && !packetAfterHours)),
  );
  const owed: TransferObligation = { ...packet, dialed: false };
  transferObligations.set(callId, [...kept, owed]);
  // The After Hours invariant knows this office from registration on: a
  // symptom heard after the transfer connects (or is settled) is still paged.
  noteAfterHoursCandidate(callId, {
    baseKey: obligationTicketKey(callId, owed), handoff: packet.handoff, resultRaw: packet.resultRaw, failedTransfer: false, office: packet.office ?? DEFAULT_QUEUE_LOCATION,
  });
}

/**
 * A dial for this packet started or failed. Only a packet still owed may be
 * marked, so an older (replaced) target's dial finishing late changes nothing.
 */
function noteTransferDialed(callId: string, packet: { handoff: TransferObligation['handoff'] }): void {
  for (const o of transferObligations.get(callId) ?? []) if (o.handoff === packet.handoff) o.dialed = true;
}

// Ticket filings per call run one after another on this chain, so a routine
// and an urgent filing cannot race, and the sweep waits for the chain before
// deciding whether a transfer obligation is still owed.
const ticketChains = new Map<string, Promise<unknown>>();
function enqueueTicket<T>(callId: string, run: () => Promise<T>): Promise<T> {
  const next = (ticketChains.get(callId) ?? Promise.resolve()).then(run, run);
  ticketChains.set(callId, next.catch(() => undefined));
  return next;
}
/** Wait until no filing is queued for the call, including ones queued while waiting. */
async function drainTicketChain(callId: string, onStable?: () => void): Promise<void> {
  for (let chain = ticketChains.get(callId); chain; ) {
    await chain;
    const next = ticketChains.get(callId);
    if (next === chain) break;
    chain = next;
  }
  // In the same tick as the final check: nothing can be queued in between.
  onStable?.();
}

// Calls whose sweep has stopped waiting for hand-offs. A hand-off answered
// after that is past the last sweep: it registers no live target (nobody is
// left to dial, and no later sweep would ticket it) and files its own ticket.
// The marker (an id, no PHI) is kept for such late answers as long as the
// call's lifetime (see CALL LIFETIMES).
const sweptCalls = new Set<string>();
/**
 * SYMPTOM LATCH: once the caller's own speech on a call is on the signed-off
 * urgent list, the call stays symptom-urgent (upgrade-only) for every filing
 * routed through the filer, its retries and settlement, even after teardown
 * releases the speech or while a tool request is awaited. A call id only (no
 * PHI), kept as long as the swept marker. Taken from the speech ledger alone
 * (texts: []), so a ticket's own wording upgrades only that ticket.
 */
type AssessUrgentSymptom = (typeof import('../services/urgentSymptomOnLine'))['assessUrgentSymptom'];
let assessSymptomFn: AssessUrgentSymptom | undefined;
void import('../services/urgentSymptomOnLine').then((m) => { assessSymptomFn ??= m.assessUrgentSymptom; }).catch(() => {});
/**
 * Caller speech can be released by any teardown path (the telemetry flush
 * runs independently of the sweep): an Azul call's symptom is latched just
 * before its speech goes, keyed by call id or by Twilio call SID.
 */
onCallerSpeechRelease((key) => {
  const azul = (id: string) => officeTransferCallbacks.has(id) || activeSweeps.has(id) || (inFlightHandoffs.get(id)?.size ?? 0) > 0;
  if (azul(key)) {
    latchHeardSymptom(key, callMetadataForDB.get(key)?.twilioCallSid);
    return;
  }
  for (const [id, meta] of callMetadataForDB) {
    if (meta?.twilioCallSid === key && azul(id)) latchHeardSymptom(id, key);
  }
});
const symptomHeard = new Set<string>();
function latchHeardSymptom(callId: string | undefined, callSid: string | undefined): void {
  if (!callId || !assessSymptomFn || symptomHeard.has(callId)) return;
  if (assessSymptomFn({ callSid, callId, texts: [] }).status === 'urgent') symptomHeard.add(callId);
}
/** The filer's symptom route for these words on this call (latching the caller's speech). */
async function symptomUrgentFor(callId: string | undefined, callSid: string | undefined, texts: readonly string[]): Promise<boolean> {
  assessSymptomFn ??= (await import('../services/urgentSymptomOnLine')).assessUrgentSymptom;
  latchHeardSymptom(callId, callSid);
  if (callId && symptomHeard.has(callId)) return true;
  return assessSymptomFn({ callSid, callId, texts }).status === 'urgent';
}
/**
 * The call's lifetime ended: forget the swept marker and what it keeps, and
 * the call's rebook reservation (when a filing is running, as it ends). A
 * sweep still running keeps its marker: a late answer must still file at once,
 * never register what the sweep's end would clear unfiled. Its own end bounds
 * the call again, and that later end clears the marker.
 */
function forgetSweptCall(callId: string): void {
  forgetCallPayloads(callId);
  forgetCallMarkers(callId);
  const r = rebooks.get(callId);
  if (r?.filing) r.expired = true;
  else rebooks.delete(callId);
}
/** The call's patient data (the After Hours payloads); its ids stay. */
function forgetCallPayloads(callId: string): void {
  afterHoursOffices.delete(callId);
}
/**
 * The call's id-only markers (call ids, keys, office names; no PHI): the
 * swept marker, the symptom latch, After Hours rejections and key owners.
 * Kept while the call's record is (work still in flight answers by them);
 * cleared by the end that drops the record.
 */
function forgetCallMarkers(callId: string): void {
  if (!activeSweeps.has(callId)) sweptCalls.delete(callId);
  symptomHeard.delete(callId);
  afterHoursRejectedKeys.delete(callId);
  afterHoursKeyOwners.delete(callId);
}
/** Kept until the call's lifetime ends (finalizeCallLifetime), which it is bounded by. */
function markCallSwept(callId: string): void {
  sweptCalls.add(callId);
  boundCallLifetime(callId);
}

/**
 * CALL LIFETIMES. What a call keeps after hangup (the swept marker and what
 * forgetSweptCall clears, the accepted transfer, the rebook reservation, the
 * obligations and pending filings, the sweep transcript) lives while ANY
 * tracked operation for the call is in flight (sage_handoff, sage_reschedule,
 * a filing or its retries) or its sweep runs. It ends idleMemoryMs after the
 * last of them finishes, and never later than an absolute deadline, hardCapMs
 * from the sweep's start (from unregister when no sweep starts). At the end,
 * anything still unfiled gets one last attempt and is reported
 * SWEEP_TICKET_UNFILED if it still fails. The deadline holds even while the
 * sweep still runs (it may be stalled): the end does the sweep's After Hours
 * check itself.
 *
 * THE KEEP RULE. After its last attempts, an end deletes nothing while
 * tracked work for the call is in flight, while anything is carried (a filing
 * recorded after the end took its replays, a sweep report held for a replay,
 * a rebook reservation not yet given its last attempt), while anything is
 * owed that this end did not attempt (left pending or registered while it
 * ran), or while a sweep that started within the deadline runs. The record
 * keeps its deadline (never extended) and the next end runs when that work
 * finishes (at once past the deadline, idleMemoryMs before it), or now when
 * none runs (a sweep stalled past the deadline is not waited for). Otherwise, if only a sweep stalled past the deadline still runs,
 * the patient data goes and the record and the id-only markers wait for the
 * sweep's end, which runs the next end at once. Otherwise everything goes,
 * the record included. Every end terminates: a last attempt stores no replay,
 * and an obligation or office given its last attempt at one end that is
 * still owed after it is reported, never kept for another.
 *
 * Retention while tracked work is in flight is bounded by that work's own
 * timeouts (each filing attempt by filingTimeoutMs through boundedFiling, its
 * backoff by retryDelaysMs, each tool request by its request timeout), not by
 * the deadline. When the last of it finishes past the deadline the next end
 * runs at once, even while a stalled sweep still runs: that end drops the
 * patient data (payloadsDropped) and keeps only the record and the id-only
 * markers; a further end, with nothing to drop, waits for new tracked work or
 * the sweep's end, so a stalled sweep never loops an end.
 *
 * A live call (its transfer callback still registered) arms no timer; its
 * record exists only while work is in flight. Once the call is not live,
 * every record has a cap or idle timer, or work or a sweep still running.
 * Past the deadline nothing is retained except by work (or a sweep) still
 * running, whose end immediately runs a final reconciliation; a record
 * created after the call's lifetime ended starts past its deadline, and a
 * late result on such a call files at once (callIsOver).
 *
 * The id-only markers (forgetCallMarkers: a late result still files on the
 * call's symptom route and keys) go only with the record.
 */
type CallLifetime = { inFlight: number; ended: boolean; deadline?: number; idle?: ReturnType<typeof setTimeout>; cap?: ReturnType<typeof setTimeout>; finalizedInSweep?: boolean; payloadsDropped?: boolean };
const callLifetimes = new Map<string, CallLifetime>();
/**
 * Whether a late result (a hand-off or reschedule answered now) is past every
 * sweep and must file at once: the call is swept, or neither live nor being
 * swept, or past its lifetime (its deadline passed, or its end already ran
 * while the sweep still runs). A stalled sweep that never marks the call swept
 * arms no further cap, so nothing it would register could ever be filed.
 */
function callIsOver(callId: string): boolean {
  if (sweptCalls.has(callId) || (!officeTransferCallbacks.has(callId) && !activeSweeps.has(callId))) return true;
  const rec = callLifetimes.get(callId);
  return Boolean(rec?.ended && ((rec.deadline !== undefined && rec.deadline <= Date.now()) || rec.finalizedInSweep));
}
/** Calls whose lifetime is being finalized (one end at a time). */
const finalizingCalls = new Set<string>();
function unrefTimer(t: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  (t as { unref?: () => void }).unref?.();
  return t;
}
/** A record created once the call is not live (its lifetime already ended) starts past its deadline. */
function lifetimeOf(callId: string): CallLifetime {
  let rec = callLifetimes.get(callId);
  if (!rec) callLifetimes.set(callId, (rec = { inFlight: 0, ended: false, ...(officeTransferCallbacks.has(callId) ? {} : { deadline: Date.now() }) }));
  return rec;
}
/**
 * Arms the hard cap for the time left to the record's absolute deadline (a
 * fresh one, hardCapMs from now, only when asked or when it has none). Past
 * the deadline no timer is armed: running work's own end runs the next end.
 */
function armLifetimeCap(callId: string, rec: CallLifetime, fresh = false): void {
  if (fresh || rec.deadline === undefined) rec.deadline = Date.now() + azulSweepTiming.hardCapMs;
  clearTimeout(rec.cap);
  rec.cap = undefined;
  const remaining = rec.deadline - Date.now();
  if (remaining <= 0) return;
  rec.cap = unrefTimer(setTimeout(() => {
    // The bound holds even while the sweep still runs (a stalled sweep must
    // not keep patient data): the end does its After Hours check itself.
    if (callLifetimes.get(callId) === rec) void finalizeCallLifetime(callId);
  }, remaining));
}
/** The call is not live: make sure its lifetime exists and is bounded (never past its deadline). */
function boundCallLifetime(callId: string): CallLifetime {
  const rec = lifetimeOf(callId);
  rec.ended = true;
  if (rec.cap === undefined) armLifetimeCap(callId, rec);
  return rec;
}
/**
 * Whether an end may run now for a record with nothing in flight: no sweep
 * runs, or only a sweep stalled past the deadline does and the patient data
 * has not been dropped since the last tracked work (an end then drops it; a
 * further one would drop nothing, so the sweep's own end runs the next).
 */
function lifetimeEndDue(callId: string, rec: CallLifetime): boolean {
  if (rec.inFlight > 0) return false;
  if (!activeSweeps.has(callId)) return true;
  return rec.deadline !== undefined && rec.deadline <= Date.now() && !rec.payloadsDropped;
}
/** Arms the idle expiry once the call is over and nothing is in flight (at once past the deadline). */
function armLifetimeIdle(callId: string): void {
  const rec = callLifetimes.get(callId);
  if (!rec || !lifetimeEndDue(callId, rec)) return;
  if (!rec.ended) {
    if (officeTransferCallbacks.has(callId)) {
      // Still live: nothing to time out.
      if (rec.cap === undefined) callLifetimes.delete(callId);
      return;
    }
    // Work that started after the call's lifetime ended: already past its deadline.
    rec.ended = true;
    rec.deadline ??= Date.now();
    armLifetimeCap(callId, rec);
  }
  clearTimeout(rec.idle);
  const delay = rec.deadline !== undefined && Date.now() >= rec.deadline ? 0 : azulSweepTiming.idleMemoryMs;
  rec.idle = unrefTimer(setTimeout(() => {
    if (callLifetimes.get(callId) === rec && lifetimeEndDue(callId, rec)) void finalizeCallLifetime(callId);
  }, delay));
}
/** A tracked operation starts; false when not tracked (no call id). */
function beginTrackedWork(callId: string | undefined): boolean {
  if (!callId) return false;
  const rec = lifetimeOf(callId);
  rec.inFlight += 1;
  // It may write patient data again: its end runs an end even past a stalled sweep.
  rec.payloadsDropped = false;
  clearTimeout(rec.idle);
  rec.idle = undefined;
  return true;
}
function endTrackedWork(callId: string): void {
  // No record: the call's end ran meanwhile. What this work wrote since then
  // gets an idle expiry (and a cap) of its own.
  const rec = callLifetimes.get(callId);
  if (rec) rec.inFlight = Math.max(0, rec.inFlight - 1);
  else lifetimeOf(callId);
  armLifetimeIdle(callId);
}
/** Runs one tracked operation for the call. */
async function trackWork<T>(callId: string | undefined, run: () => Promise<T>): Promise<T> {
  const held = beginTrackedWork(callId);
  try {
    return await run();
  } finally {
    if (held) endTrackedWork(callId!);
  }
}
/** The call ended (unregister): its deadline runs from now even if no sweep starts. */
function callLifetimeEnded(callId: string): void {
  const rec = lifetimeOf(callId);
  if (!rec.ended) {
    rec.ended = true;
    armLifetimeCap(callId, rec, true);
  }
  armLifetimeIdle(callId);
}
/** The sweep started: its deadline runs from here. */
function callLifetimeSweepStarted(callId: string): void {
  const rec = lifetimeOf(callId);
  rec.ended = true;
  rec.finalizedInSweep = false;
  rec.payloadsDropped = false;
  clearTimeout(rec.idle);
  rec.idle = undefined;
  armLifetimeCap(callId, rec, true);
}
/** The sweep ended: the call's lifetime is bounded (even if an earlier end dropped it meanwhile) and its idle expiry starts. */
function callLifetimeSweepEnded(callId: string): void {
  boundCallLifetime(callId).payloadsDropped = false;
  armLifetimeIdle(callId);
}
/**
 * The call's lifetime is over: the rebook reservation, any outstanding
 * obligation (through fileOutstandingObligations, so key choice, the symptom
 * page and settlement are the sweep's), the After Hours check per office and
 * every sweep filing still unfiled get one last attempt (an urgent page is
 * never dropped silently: a failure is reported SWEEP_TICKET_UNFILED), then
 * what is dropped follows THE KEEP RULE (see CALL LIFETIMES).
 */
async function finalizeCallLifetime(callId: string): Promise<void> {
  if (finalizingCalls.has(callId)) return;
  const rec = callLifetimes.get(callId);
  if (rec) {
    clearTimeout(rec.idle);
    clearTimeout(rec.cap);
    rec.idle = rec.cap = undefined;
  }
  finalizingCalls.add(callId);
  // What this end gave its final attempt: one still owed after it is reported, never kept for another.
  const attempted = new Set<string>();
  try {
    const callSid = callMetadataForDB.get(callId)?.twilioCallSid;
    const r = rebooks.get(callId);
    if (r?.filing) await r.filing.catch(() => false);
    if (r && rebookOwesLastAttempt(r) && rebooks.get(callId) === r) await fileRebook(callId, true);
    // Normally empty once a sweep ran (it files and clears them). A connected
    // transfer settles what it covers first.
    if (transferredCalls.has(callId)) settleOnConnect(callId);
    await fileOutstandingObligations(callId, callSid, true, attempted);
    // The sweep's final check, for a call whose sweep never ran or is still
    // running at the cap (each office at most once: its done flag).
    await fileOwedAfterHours(callId, callSid, true);
    // Every held replay once: the sweep's reported ones, and the filings
    // recorded since (a late hand-off's, a sweep still running). The rebook
    // has its own last attempt (above, and below for one reserved meanwhile).
    const replays = [...(sweepUnfiled.get(callId)?.values() ?? [])];
    sweepUnfiled.delete(callId);
    for (const [key, r] of sweepFilingOutcomes.get(callId)?.unfiled ?? []) {
      if (!r.replay) continue;
      if (r.ticketKey !== rebookTicketKey(callId) && stillUnfiled(callId, key)) replays.push(r.replay);
      r.replay = undefined;
    }
    for (const replay of replays) await replay();
    // Anything a running filing left pending meanwhile, right before the drop.
    await fileOutstandingObligations(callId, callSid, true, attempted);
    // A reservation made while this end awaited (a partial answered
    // meanwhile) gets its last attempt too, once its own filing is over.
    const late = rebooks.get(callId);
    if (late?.filing) await late.filing.catch(() => false);
    const owed = rebooks.get(callId);
    if (owed && rebookOwesLastAttempt(owed)) await fileRebook(callId, true);
  } catch (e) {
    console.error('[AZUL-SCHED] final filing at the end of the call lifetime failed:', e);
  } finally {
    finalizingCalls.delete(callId);
    // This end's reconciliation is over: one report per key still unfiled.
    // A filing recorded after this end took its replays (a sweep's report, a
    // running filing's failure) is carried to a later end, and so is a rebook
    // reservation that has not had its last attempt; one that had it and is
    // still unfiled was reported through the book.
    const rebook = rebooks.get(callId);
    const rebookOwed = rebook !== undefined && rebookOwesLastAttempt(rebook);
    const carried = reportUnfiledAtLifetimeEnd(callId) || (sweepUnfiled.get(callId)?.size ?? 0) > 0 || rebookOwed;
    // Owed and not attempted by this end (left pending, or registered, while it ran).
    const left = outstandingObligations(callId);
    const owed = left.some((o) => !attempted.has(obligationId(o)));
    const cur = callLifetimes.get(callId);
    const sweeping = activeSweeps.has(callId);
    const pastDeadline = cur?.deadline === undefined || cur.deadline <= Date.now();
    if ((cur?.inFlight ?? 0) > 0 || carried || owed || (sweeping && !pastDeadline)) {
      // THE KEEP RULE (see CALL LIFETIMES): nothing is dropped. The record is
      // kept under its existing deadline, never extended; the work's or
      // sweep's own end (or, when none runs, right away) arms the idle
      // expiry, which past the deadline runs the next end at once.
      const kept = lifetimeOf(callId);
      kept.ended = true;
      kept.payloadsDropped = false;
      if (sweeping) kept.finalizedInSweep = true;
      clearTimeout(kept.idle);
      kept.idle = undefined;
      armLifetimeCap(callId, kept);
      if (sweeping && pastDeadline && kept.inFlight === 0) {
        // Only a sweep stalled past the deadline runs: the next end does not wait for it.
        kept.idle = unrefTimer(setTimeout(() => {
          if (callLifetimes.get(callId) === kept && kept.inFlight === 0) void finalizeCallLifetime(callId);
        }, 0));
      } else armLifetimeIdle(callId);
    } else {
      // Whatever is still owed had its final attempt at this end and failed
      // again since: reported, never kept for another end.
      for (const o of left) {
        const ticketKey = obligationTicketKey(callId, o);
        emitTicketUnfiled({
          callId, callSid: callMetadataForDB.get(callId)?.twilioCallSid ?? null, ticketKey,
          routedKey: o.ticketKey ? pendingKeyOf({ ticketKey: o.ticketKey, symptomUrgent: o.symptomUrgent }) : ticketKey,
          attempts: 'failures' in o && typeof o.failures === 'number' ? o.failures : 0, urgent: o.urgent, failedTransfer: o.dialed,
        });
      }
      // The call's patient data.
      forgetCallPayloads(callId);
      if (rebook) {
        if (rebook.filing) rebook.expired = true;
        else rebooks.delete(callId);
      }
      settleTransferObligation(callId);
      ticketKeySeqs.delete(callId);
      sweepUnfiled.delete(callId);
      clearTimeout(sweepTranscripts.get(callId)?.cap);
      sweepTranscripts.delete(callId);
      if (sweeping) {
        // Only a sweep stalled past the deadline still runs: the record and
        // the id-only markers wait for it; its end runs the next end at once.
        // Nothing is left to drop: no further end until tracked work or the sweep's end.
        const kept = lifetimeOf(callId);
        kept.ended = true;
        kept.finalizedInSweep = true;
        kept.payloadsDropped = true;
        clearTimeout(kept.idle);
        kept.idle = undefined;
        armLifetimeCap(callId, kept);
      } else {
        ticketChains.delete(callId);
        if (!officeTransferCallbacks.has(callId)) {
          transferredCalls.delete(callId);
          connectedOffices.delete(callId);
        }
        if (cur) {
          clearTimeout(cur.idle);
          clearTimeout(cur.cap);
          callLifetimes.delete(callId);
        }
        forgetCallMarkers(callId);
      }
    }
  }
}

// The sweep's transcript snapshot is PHI: held only while the sweep runs or a
// late hand-off of the call is still in flight (its ticket may need it), and
// never longer than sweepTranscriptCapMs().
const sweepTranscripts = new Map<string, { text: string; cap: ReturnType<typeof setTimeout> }>();
const activeSweeps = new Set<string>();
function releaseSweepTranscriptIfIdle(callId: string): void {
  if (activeSweeps.has(callId) || inFlightHandoffs.get(callId)?.size) return;
  clearTimeout(sweepTranscripts.get(callId)?.cap);
  sweepTranscripts.delete(callId);
}
/** Exported for tests only: the filing queue and its drain. */
export const azulSweepInternals = { lateTimelineFlush: (): { run: (callId: string) => Promise<void> } => lateTimelineFlush, afterHoursPayloadsHeld: (callId: string) => afterHoursOffices.has(callId), claimAfterHoursKey: (callId: string, baseKey: string, office: string) => noteAfterHoursPost(callId, { baseKey, handoff: { handoffReason: 'test', patient: {}, callContext: {} }, resultRaw: '{}', failedTransfer: false, office }), forgetSweptCall: (callId: string) => forgetSweptCall(callId), rebookHeld: (callId: string) => rebooks.get(callId)?.handoff !== undefined, obligationsHeld: (callId: string) => outstandingObligations(callId).length > 0, lifetimeHeld: (callId: string) => callLifetimes.has(callId), enqueueTicket: (callId: string, run: () => Promise<unknown>) => enqueueTicket(callId, run), drainTicketChain: (callId: string, onStable?: () => void) => drainTicketChain(callId, onStable), sweepTranscriptCapMs: () => sweepTranscriptCapMs() };

/**
 * Holds (or, with no text, re-arms) the call's transcript snapshot for one
 * more sweepTranscriptCapMs(). Called as each filing attempt starts, so
 * retention is bounded by the filings actually made.
 */
function holdSweepTranscript(callId: string, text = sweepTranscripts.get(callId)?.text): void {
  if (text === undefined) return;
  clearTimeout(sweepTranscripts.get(callId)?.cap);
  const held = {
    text,
    cap: setTimeout(() => {
      if (sweepTranscripts.get(callId) === held) sweepTranscripts.delete(callId);
    }, sweepTranscriptCapMs()),
  };
  (held.cap as { unref?: () => void }).unref?.();
  sweepTranscripts.set(callId, held);
}

/** Exported for tests only: whether the sweep still holds the call's transcript snapshot. */
export function azulSweepTranscriptHeld(callId: string): boolean {
  return sweepTranscripts.has(callId);
}

// sage_handoff requests in flight per call, from the request until it has
// registered its transfer target or queued its ticket. A hand-off still waiting
// on its routing answer at hangup can register an obligation after teardown,
// so the sweep waits for these (bounded) before it reads the obligations.
const inFlightHandoffs = new Map<string, Set<Promise<void>>>();
function trackInFlightHandoff<T>(callId: string | undefined, run: Promise<T>): Promise<T> {
  if (!callId) return run;
  // Also tracked work for the call's lifetime (see CALL LIFETIMES).
  const held = beginTrackedWork(callId);
  let set = inFlightHandoffs.get(callId);
  if (!set) inFlightHandoffs.set(callId, (set = new Set()));
  const owner = set;
  const settled = run.then(() => undefined, () => undefined);
  owner.add(settled);
  void settled.then(() => {
    owner.delete(settled);
    if (owner.size === 0 && inFlightHandoffs.get(callId) === owner) inFlightHandoffs.delete(callId);
    releaseSweepTranscriptIfIdle(callId);
    if (held) endTrackedWork(callId);
  });
  return run;
}
/** Wait for the call's in-flight hand-offs, including ones started meanwhile. False on timeout. */
async function waitForInFlightHandoffs(callId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (let set = inFlightHandoffs.get(callId); set && set.size > 0; set = inFlightHandoffs.get(callId)) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...set]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, left); }),
    ]);
    clearTimeout(timer);
  }
  return true;
}

/**
 * Sweep timing. Mutable for tests only.
 * - handoffWaitMs: how long the sweep waits for in-flight sage_handoff requests.
 * - retryDelaysMs: backoff between a failed sweep filing's attempts (3 attempts,
 *   about 10 s of backoff in all).
 * - filingTimeoutMs: bound on one filing attempt, sized for the slowest real one:
 *   an urgent filing's three 15 s POSTs (After Hours, location queue, its 422
 *   default re-file) plus two warm-ups (up to ~6.5 s each); see boundedFiling.
 * - transcriptMarginMs: margin on the transcript cap (see sweepTranscriptCapMs).
 * - idleMemoryMs / hardCapMs: the call's lifetime after its last tracked
 *   operation, and its hard cap from the sweep's start (see CALL LIFETIMES).
 *   Read when each timer is armed.
 */
export const azulSweepTiming = {
  handoffWaitMs: 10_000, retryDelaysMs: [3_000, 7_000], filingTimeoutMs: 60_000, transcriptMarginMs: 15_000,
  idleMemoryMs: 10 * 60_000, hardCapMs: 30 * 60_000,
};

/**
 * The hard cap on the transcript snapshot: the sweep's worst case for one
 * ticket (the hand-off wait, every attempt timing out, every backoff) plus a
 * margin. About 3.6 min with the defaults, restarted as each filing attempt
 * starts (holdSweepTranscript), so a sweep with several obligations keeps it
 * until its last attempt. Early release is the normal path.
 */
function sweepTranscriptCapMs(): number {
  const t = azulSweepTiming;
  const backoff = t.retryDelaysMs.reduce((a, b) => a + b, 0);
  return t.handoffWaitMs + (1 + t.retryDelaysMs.length) * t.filingTimeoutMs + backoff + t.transcriptMarginMs;
}

/**
 * One filing attempt, bounded: a post (or its writeback) that stalls counts as
 * failed after filingTimeoutMs, so it cannot block the call's filing queue or
 * the sweep; its key is then retried as for any failed post.
 */
function boundedFiling(file: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    file(abort.signal),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        // Cancel the attempt (both legs and the writeback) before any retry.
        abort.abort();
        resolve(false);
      }, azulSweepTiming.filingTimeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

// The covering sequence of each ticket key, reserved by its FIRST post
// (whatever that post's outcome: a lost response may still have saved the
// ticket). The service replays a key's first ticket, so a retry under the same
// key (a call-back retry that reuses its callbackId) covers only what that
// first post covered, never an obligation registered in between.
type KeyCovering = { seq: number; office?: string; handoff: TransferObligation["handoff"]; resultRaw: string; symptomUrgent?: boolean };
const ticketKeySeqs = new Map<string, Map<string, KeyCovering>>();
/**
 * The key's first post: its covering sequence, office and payload. Every post
 * under the key sends that payload, so whether or not the first post saved,
 * the ticket the key settles is the one it covers.
 */
function coveringFor(callId: string, key: string, first: KeyCovering): KeyCovering {
  let byKey = ticketKeySeqs.get(callId);
  if (!byKey) ticketKeySeqs.set(callId, (byKey = new Map()));
  const reserved = byKey.get(key);
  if (reserved !== undefined) return reserved;
  const covering = first;
  byKey.set(key, covering);
  return covering;
}

/** A ticket filed: settle every obligation it covers (see THE INVARIANT). */
/** An obligation whose ticket must take the After Hours route (urgent_symptom, or the caller's words). */
function needsAfterHours(callId: string, o: TransferObligation): boolean {
  return o.handoff.handoffReason === 'urgent_symptom' || o.symptomUrgent === true || symptomHeard.has(callId);
}
/** Out-parameter: the key the filer's successful post went under (its route is in the key). */
type FilingRoute = {
  filedKey?: string;
  /** The routed key (its route is in the key) of the last post attempted. */
  attemptedKey?: string;
  afterHoursRejected?: boolean;
  /** The route the FIRST post took (After Hours or location): retries keep it. */
  afterHoursRouted?: boolean;
};
/**
 * Base keys whose After Hours post was definitively rejected, per call (ids
 * only, kept as long as the swept marker). The route sticks: every later post
 * under that key, from the hand-off path, the sweep or a retry, goes only to
 * the location fallback under its original -fb key, never back to After Hours
 * (a fallback that saved but timed out locally must not become two tickets).
 */
const afterHoursRejectedKeys = new Map<string, Set<string>>();
function noteAfterHoursRejected(callId: string | undefined, baseKey: string | undefined): void {
  if (!callId || !baseKey) return;
  let keys = afterHoursRejectedKeys.get(callId);
  if (!keys) afterHoursRejectedKeys.set(callId, (keys = new Set()));
  keys.add(baseKey);
}
function afterHoursWasRejected(callId: string | undefined, baseKey: string | undefined): boolean {
  return !!callId && !!baseKey && afterHoursRejectedKeys.get(callId)?.has(baseKey) === true;
}
/**
 * THE AFTER HOURS INVARIANT, per office. Every filing this call attempted is
 * recorded under its routed office (the first payload per base key), and
 * every After Hours success (an -ah ticket, or the -fb fallback after a
 * definitive rejection) marks its office done. At sweep end, a call that ever
 * latched an urgent symptom gets one After Hours ticket for each office not
 * yet done (fileOwedAfterHours), whenever the symptom was heard relative to
 * any filing or retry. Ids, keys and payloads only, cleared with the call.
 */
type AfterHoursCandidate = { baseKey: string; handoff: TransferObligation['handoff']; resultRaw: string; failedTransfer: boolean; office?: string };
/**
 * candidates: every filing's first payload per base key; afterHoursPosts: base
 * keys already posted on the After Hours route (any outcome); finalAttempted:
 * an end of the call's lifetime gave the office its last attempt (a later end
 * makes none).
 */
type OfficeLedger = { candidates: Map<string, AfterHoursCandidate>; afterHoursPosts: Map<string, AfterHoursCandidate>; done: boolean; finalAttempted?: boolean };
const afterHoursOffices = new Map<string, Map<string, OfficeLedger>>();
/** The ledger's payloads (PHI) exist only until the sweep's final check: none after it. */
const ledgerClosed = (callId: string): boolean => sweptCalls.has(callId) && !activeSweeps.has(callId);
function officeLedger(callId: string, office: string | undefined): OfficeLedger {
  let byOffice = afterHoursOffices.get(callId);
  if (!byOffice) afterHoursOffices.set(callId, (byOffice = new Map()));
  const bucket = officeKey(office) ?? '';
  let ledger = byOffice.get(bucket);
  if (!ledger) byOffice.set(bucket, (ledger = { candidates: new Map(), afterHoursPosts: new Map(), done: false }));
  return ledger;
}
function noteAfterHoursCandidate(callId: string | undefined, c: AfterHoursCandidate): void {
  if (!callId || !c.baseKey || ledgerClosed(callId)) return;
  const ledger = officeLedger(callId, c.office);
  if (!ledger.candidates.has(c.baseKey)) ledger.candidates.set(c.baseKey, c);
}
/**
 * The office each -ah key belongs to: the office of its FIRST post (whose
 * payload the ticket keeps). A replay under that key, whatever office its
 * retry payload names, is that office's ticket, never another's.
 */
const afterHoursKeyOwners = new Map<string, Map<string, string>>();
const officeBucket = (office: string | undefined): string => officeKey(office) ?? '';
function afterHoursKeyOwner(callId: string, baseKey: string): string | undefined {
  return afterHoursKeyOwners.get(callId)?.get(afterHoursTicketKey(baseKey));
}
function noteAfterHoursPost(callId: string | undefined, c: AfterHoursCandidate): void {
  if (!callId || !c.baseKey) return;
  // Owners (ids and office names, no PHI) outlive the sweep, until the swept
  // marker expires: a hand-off answered after the sweep must not replay
  // another office's After Hours ticket either (officeOwnedAfterHoursKey).
  let owners = afterHoursKeyOwners.get(callId);
  if (!owners) afterHoursKeyOwners.set(callId, (owners = new Map()));
  const ahKey = afterHoursTicketKey(c.baseKey);
  if (!owners.has(ahKey)) owners.set(ahKey, officeBucket(c.office));
  if (ledgerClosed(callId)) return;
  const ledger = officeLedger(callId, c.office);
  if (!ledger.afterHoursPosts.has(c.baseKey)) ledger.afterHoursPosts.set(c.baseKey, c);
}
/**
 * The base key an office's After Hours post goes under: the shared key unless
 * its -ah ticket already belongs to another office, then this office's own
 * qualified key (the same scheme as fileOwedAfterHours), so a replay never
 * stands in for this office's page.
 */
function officeOwnedAfterHoursKey(callId: string, baseKey: string, office: string | undefined): string {
  const bucket = officeBucket(office ?? DEFAULT_QUEUE_LOCATION);
  const owner = afterHoursKeyOwner(callId, baseKey);
  return owner === undefined || owner === bucket ? baseKey : baseKey + '-' + (bucket.replace(/[^a-z0-9]+/g, '-') || 'office');
}
/** An After Hours outcome under baseKey (-ah, or -fb after rejection) settles the key's OWNER office. */
function noteAfterHoursDone(callId: string | undefined, baseKey: string | undefined, office: string | undefined): void {
  if (!callId || ledgerClosed(callId)) return;
  const owner = baseKey ? afterHoursKeyOwner(callId, baseKey) : undefined;
  officeLedger(callId, owner ?? office).done = true;
}
function settleCoveredObligations(callId: string, coveringSeq: number, urgentTicket: boolean, office?: string, afterHoursTicket = false): void {
  // An obligation owed on the After Hours route is covered only by a ticket
  // that took that route: an urgent location-queue ticket is not the escalation.
  const covered = (o: TransferObligation) =>
    o.seq <= coveringSeq && (!o.urgent || (urgentTicket && sameOffice(o.office, office))) && (!needsAfterHours(callId, o) || afterHoursTicket);
  const left = (transferObligations.get(callId) ?? []).filter((o) => !covered(o));
  if (left.length > 0) transferObligations.set(callId, left);
  else transferObligations.delete(callId);
  keepPendingFilings(callId, (o) => !covered(o));
}

/** A live transfer connected, or the call is over: nothing is owed. */
function settleTransferObligation(callId: string): void {
  transferObligations.delete(callId);
  pendingFilings.delete(callId);
}

/**
 * A live transfer connected: it covers every obligation except an urgent
 * hand-off's own failed ticket (urgent duty is never superseded), which the
 * sweep still retries, and an urgent obligation for a different office.
 */
function settleOnConnect(callId: string, office = connectedOffices.get(callId)): void {
  // The caller's words so far count: latch them before deciding what is kept.
  latchHeardSymptom(callId, callMetadataForDB.get(callId)?.twilioCallSid);
  // An obligation that now needs After Hours (a symptom heard since it was
  // registered) is kept for the sweep, whatever office connected.
  const left = (transferObligations.get(callId) ?? []).filter((o) => (o.urgent && !sameOffice(o.office, office)) || needsAfterHours(callId, o));
  if (left.length > 0) transferObligations.set(callId, left);
  else transferObligations.delete(callId);
  keepPendingFilings(callId, (o) => o.urgent || needsAfterHours(callId, o));
}

// On-call pages already placed, per call. Urgent duty is never superseded, so
// every urgent hand-off pages; this keeps two of them from dialling twice.
const ON_CALL_PAGE_WINDOW_MS = 120_000;
const onCallPages = new Map<string, number>();
function claimOnCallPage(callId: string): boolean {
  const last = onCallPages.get(callId);
  if (last !== undefined && Date.now() - last < ON_CALL_PAGE_WINDOW_MS) return false;
  onCallPages.set(callId, Date.now());
  return true;
}

// The office a call's live transfer connected to (id and office name only),
// for settling obligations; kept as long as transferredCalls.
const connectedOffices = new Map<string, string | undefined>();

/** Record that the office ACCEPTED a live transfer for this call. Terminal. */
export function markAzulTransferAccepted(callId: string): void {
  transferredCalls.add(callId);
}

/** True once a live transfer for this call has been accepted by the office. */
export function hasAzulTransferAccepted(callId: string): boolean {
  return transferredCalls.has(callId);
}

export function registerAzulOfficeTransferCallback(callId: string, cb: AzulOfficeTransfer): void {
  officeTransferCallbacks.set(callId, cb);
}
export function unregisterAzulOfficeTransferCallback(callId: string): void {
  // The caller's speech is released after this: latch its symptom route now
  // (Azul calls only: the end of the call's lifetime clears the latch).
  if (officeTransferCallbacks.has(callId)) latchHeardSymptom(callId, callMetadataForDB.get(callId)?.twilioCallSid);
  officeTransferCallbacks.delete(callId);
  transferTargets.delete(callId);
  // A queued filing, or a hand-off answered after the sweep, must still see
  // that the transfer connected (a routine call-back is then not owed), so the
  // accepted state (an id, no PHI) lives as long as the call's lifetime: while
  // any tracked work or the sweep runs, and is dropped at the hard cap even
  // if no sweep ever starts (see CALL LIFETIMES).
  callLifetimeEnded(callId);
  transferBridgeCallbackIds.delete(callId);
  pendingBridgeUpdates.delete(callId);
  onCallPages.delete(callId);
  // NOT transferObligations — teardown calls this BEFORE
  // sweepAzulUnresolvedCall (voiceAgentRoutes.ts:2574 vs :2582), and the sweep
  // is now the only thing that files a failed-transfer ticket. Clearing here
  // would delete the record it reads and silently file nothing at all. The
  // sweep clears it when it is done.
}

/** Record when the office leg actually joined/left the caller's conference.
 *
 *  This is the measurement that `outcome = 'transferred_live'` is not. That
 *  flag says we DECIDED to connect; the bridge says what actually happened —
 *  never joined, joined and dropped instantly, joined and held, or joined and
 *  killed by our own duration cap. Fire-and-forget: telemetry must never
 *  affect a live call. */
export function recordAzulTransferBridge(
  callId: string,
  bridge: { officeJoinedAt?: string; officeLeftAt?: string; bridgeSeconds?: number },
): void {
  const callbackId = transferBridgeCallbackIds.get(callId);
  if (callbackId == null) {
    // Not a dead end — the id is moments away. Buffer and replay.
    const queued = pendingBridgeUpdates.get(callId) ?? [];
    queued.push(bridge);
    pendingBridgeUpdates.set(callId, queued);
    return;
  }
  void callEyecareTool('sage_record_transfer_bridge', {
    callbackId,
    ...(bridge.officeJoinedAt ? { officeJoinedAt: bridge.officeJoinedAt } : {}),
    ...(bridge.officeLeftAt ? { officeLeftAt: bridge.officeLeftAt } : {}),
    ...(bridge.bridgeSeconds != null ? { bridgeSeconds: bridge.bridgeSeconds } : {}),
  }).catch(() => {});
}

// ── Live transcript access for tickets ───────────────────────────────────
// The session layer registers a per-call transcript getter so every azul
// ticket carries the conversation up to the moment of filing — the ticketing
// app generates its staff-facing call summary from callData.transcript.
// (2026-07-25: azul tickets used to arrive with NO transcript and never got
// enriched later, so staff opened them to raw handoff strings only.)
const transcriptProviders = new Map<string, () => string>();
export function registerAzulTranscriptProvider(callId: string, get: () => string): void {
  transcriptProviders.set(callId, get);
}
export function unregisterAzulTranscriptProvider(callId: string): void {
  transcriptProviders.delete(callId);
}
function liveTranscriptFor(callId: string | undefined): string | undefined {
  if (!callId) return undefined;
  try {
    const t = transcriptProviders.get(callId)?.();
    if (t && t.trim().length > 0) return t;
  } catch { /* fall through to the sweep's snapshot */ }
  // Teardown clears the live transcript while the sweep may still be waiting
  // or retrying; tickets filed after that use the sweep's entry snapshot.
  return sweepTranscripts.get(callId)?.text;
}

const TOOL_TIMEOUT_MS: Record<string, number> = {
  sage_availability: 75_000,
  sage_book: 75_000,
  sage_reschedule: 75_000, // cancel + book against NGE, same budget as sage_book
  sage_confirm_appointment: 45_000, // NGE read + patch + read-back
  sage_new_patient_intake: 60_000,
  get_patient_appointments: 60_000,
  get_appointment_details: 60_000,
  list_cancel_reasons: 60_000,
  cancel_appointment: 60_000,
  // Caller-ID prefetch, raced against a 3s budget at the call site — a 30s
  // abort (the default below) is meaningless for it and just leaves a socket
  // open long after the answer could have been used. Post-0107 this resolves
  // in ~17ms of database time, so 5s is generous.
  sage_precontext: 5_000,
};

// AUTH-OUTAGE ALARM (2026-07-29). On 2026-07-28 the service rejected every
// call with 401 "cross-origin requests require EYECARE_AGENT_API_KEY" from
// 06:27 to 06:51 — the key had been rotated and this app still held the old
// one. Three consecutive callers were turned away, one of them four times in 24
// minutes, and nothing anywhere raised its voice: each failure was a single
// line in a per-call log. The agent is blind to a pattern that spans calls, so
// the transport counts it.
let authFailureCount = 0;
let authFailureFirstAt = 0;
let authAlarmRaised = false;

function noteAuthFailure(tool: string, status: number, detail: string): void {
  const now = Date.now();
  if (authFailureCount === 0) authFailureFirstAt = now;
  authFailureCount++;
  console.error(
    `[AZUL-SCHED] AUTH FAILURE ${status} on ${tool} (#${authFailureCount} since ${new Date(authFailureFirstAt).toISOString()}): ${detail.slice(0, 200)}`,
  );
  if (authFailureCount >= 3 && !authAlarmRaised) {
    authAlarmRaised = true;
    console.error(
      `[AZUL-SCHED] *** AUTH OUTAGE *** ${authFailureCount} consecutive ${status} responses from the Eye Care service since ` +
        `${new Date(authFailureFirstAt).toISOString()}. EVERY azul call is failing identity verification and handoff right now. ` +
        `Almost certainly EYECARE_AGENT_API_KEY is stale in this deployment — check it against the service and Vercel, then republish.`,
    );
  }
}

function resetAuthFailures(): void {
  if (authFailureCount > 0) {
    console.info(`[AZUL-SCHED] auth recovered after ${authFailureCount} failure(s)`);
  }
  authFailureCount = 0;
  authAlarmRaised = false;
}

export async function callEyecareTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const apiKey = process.env.EYECARE_AGENT_API_KEY;
  if (!apiKey) {
    console.error('[AZUL-SCHED] EYECARE_AGENT_API_KEY is not set');
    return JSON.stringify({
      error: 'Scheduling service credentials are not configured. Offer the patient a callback.',
    });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TOOL_TIMEOUT_MS[name] ?? 30_000);
  try {
    const r = await fetch(`${EYECARE_BASE_URL}/api/tools/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        // Hard pilot lockdown (operator directive 2026-07-22): the service
        // strips every location-bearing record outside the AI-enabled
        // pilot set from responses to this agent — locations, providers'
        // offices, appointments, slots. Other consumers are unaffected.
        'X-Pilot-Fence': '1',
        // Zero-identifier contract (Phase 5, 2026-07-24): the service
        // injects the verified person from the call session, resolves
        // spoken office/provider/appointment references server-side, and
        // strips every GUID/token from responses — an identifier the
        // model never sees is one it can never parrot.
        'X-Zero-Id': '1',
        // Which build is calling (2026-07-29). The service's read-back gate
        // needs to distinguish "this agent forgot to read the time back" from
        // "this agent predates the parameter" — the first must block the
        // booking, the second must not, and without a version they look
        // identical. Sending it here is what lets that gate close without a
        // coordinated deploy: an older build sends no header and keeps failing
        // open, this build sends one and gets held to the rule.
        'X-Agent-Version': AZUL_AGENT_VERSION,
      },
      body: JSON.stringify(args ?? {}),
      signal: controller.signal,
    });
    const text = await r.text();
    if (!r.ok) {
      // Auth failures get the richer treatment (count, outage alarm); every
      // OTHER non-OK status used to return an error to the model and leave no
      // server-side trace at all, so a 500 from the service was invisible here
      // and only visible over there. Same lesson as the fire-and-forget POSTs:
      // if it can fail, it has to say so on our side too.
      if (r.status === 401 || r.status === 403) noteAuthFailure(name, r.status, text);
      else console.error(`[AZUL-SCHED] ${name} HTTP ${r.status}: ${text.slice(0, 300)}`);
      return JSON.stringify({
        error: `Eye Care service returned ${r.status}`,
        detail: text.slice(0, 500),
        ...(r.status === 401 || r.status === 403
          ? {
              fatal_auth: true,
              agent_instruction:
                "This is an authentication failure on OUR side, not a hiccup. DO NOT RETRY — a retry cannot fix it. Tell the caller plainly that you're having a system problem on your end, then call sage_handoff (reason api_failure) and follow its answer: promise a call-back only if it answers ok: true with promise_callback. NEVER tell the caller to phone the office themselves, EXCEPT when the scheduling service answers next_action ask_caller_to_call_office: then say what it gives you.",
            }
          : {}),
      });
    }
    resetAuthFailures();
    return text;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[AZUL-SCHED] ${name} failed: ${msg}`);
    return JSON.stringify({
      error: `Eye Care service unreachable: ${msg.slice(0, 200)}. Use sage_handoff with reason api_failure.`,
    });
  } finally {
    clearTimeout(timeout);
  }
}

// ── Caller-ID pre-context (v2.4.0) ───────────────────────────────────────
// Operator design 2026-07-24: match the caller's number against the FULL
// person base in the console snapshot (patients_master, 868k persons incl.
// chartless) via sage_precontext. Unique match → the call starts knowing
// who's on the line; ambiguous/no match → the agent asks new-vs-existing
// and verifies by first + last + DOB. Never verification by itself.

export async function fetchAzulPrecontext(phone: string): Promise<AzulPrecontext | null> {
  try {
    const raw = await callEyecareTool('sage_precontext', { phone });
    const env = JSON.parse(raw);
    const r = env?.result ?? env;
    if (r && typeof r.matched === 'boolean') return r as AzulPrecontext;
    return null;
  } catch {
    return null;
  }
}

// ── Tier-3 safety net: location-queue ticket on EVERY handoff ────────────
// Zero-voicemail architecture: tier 1 = resolve on the call, tier 2 = live
// DID transfer (the handoff packet's routing), tier 3 = a context-rich
// ticket in the location's queue (ticketing-app PR #162) so nothing —
// dropped transfers included — is ever lost. Fire-and-forget: must never
// delay the live call; reuses the app's existing ticketing secrets.
// TICKETING_URL / TICKETING_KEY removed 2026-08-14: ticketingApiClient owns
// its own configuration, and a second copy here was a second answer to
// "are we configured?".
const DEFAULT_QUEUE_LOCATION = process.env.AZUL_DEFAULT_QUEUE_LOCATION || 'Encinitas';

/** Exported for azulUrgentSymptomTicket.test.ts only. */
export async function fileLocationQueueTicket(
  handoff: {
    handoffReason: string;
    /** The request's own locationName: the filer's last routing fallback before the default. */
    locationName?: string;
    patient: { name?: string; dob?: string; phone?: string };
    callContext: { reasonForCall?: string; patientResponse?: string; requestedLocation?: string };
  },
  handoffResultRaw: string,
  meta: { callId?: string; callSid?: string; ticketKey?: string; signal?: AbortSignal; office?: string; symptomUrgent?: boolean; route?: FilingRoute; afterHours?: boolean; afterHoursRejected?: boolean } | undefined,
  failedTransfer = false,
  priorityOverride?: 'urgent',
): Promise<boolean> {
  // Every filing attempt lands in the azul tool timeline — 'did the ticket
  // fire, and what came back?' must be answerable from the dashboard, not
  // Replit console logs (two POSTs went unaccounted-for on 2026-07-22).
  const t0 = Date.now();
  const record = (result: Record<string, unknown>) => {
    if (meta?.callId) {
      try {
        recordAzulToolEvent(meta.callId, 'file_location_ticket', { failedTransfer }, JSON.stringify(result), Date.now() - t0, {
          callSid: meta?.callSid,
        });
      } catch { /* telemetry must never break the call */ }
    }
  };
  try {
    // Structural guard: a call that already connected can NEVER produce a
    // "TRANSFER NOT ANSWERED" ticket, whichever call site asks. The callers
    // check this too; enforcing it here means a future call site cannot
    // reintroduce the defect by forgetting to.
    // Office-aware: a transfer connected to another office does not cover an
    // urgent obligation for this one (urgent duty is never superseded).
    // A post the caller pinned to After Hours (the sweep-end invariant, a
    // reserved -ah key) is a symptom page, not a "transfer not answered"
    // callback: a later connection never suppresses it.
    if (failedTransfer && meta?.afterHours !== true && meta?.callId && transferredCalls.has(meta.callId) && (priorityOverride !== 'urgent' || sameOffice(meta.office, connectedOffices.get(meta.callId)))) {
      console.warn(`[AZUL-SCHED] suppressed failed-transfer ticket for ${meta.callId} — transfer already accepted`);
      record({ skipped: 'transfer already accepted' });
      return true; // nothing is owed
    }
    /**
     * NO LOCAL ENV CHECK — removed 2026-08-14 with the raw fetch.
     *
     * This read TICKETING_ENRICHMENT_URL / TICKETING_SYSTEM_URL /
     * TICKETING_API_KEY itself and skipped before trying. The client resolves
     * its own configuration, and two places deciding "are we configured?" from
     * different reads is how one of them ends up wrong — this one could refuse
     * a ticket the client would have filed, or wave through one it could not.
     *
     * `createLocationQueueTicket` returns a clean not-configured result, so
     * there is one authority and one code path.
     */
    let handoffResult: any = {};
    try {
      const env = JSON.parse(handoffResultRaw);
      handoffResult = env?.result ?? env;
    } catch { /* raw text is fine */ }
    const [first, ...restName] = String(handoff.patient.name ?? 'Unknown Caller').trim().split(/\s+/);
    const dob = String(handoff.patient.dob ?? '');
    // Location for routing: the packet's explicit locationName when present
    // (service ≥ this deploy), else the queue-team heuristic, else pilot
    // default.
    const queueTeam = String(handoffResult?.queueTeam ?? '');
    const locationName = routedLocationName(handoffResult, handoff.locationName) ?? DEFAULT_QUEUE_LOCATION;
    const reason = handoff.handoffReason;
    const description = [
      failedTransfer
        ? reason === 'patient_requested_human'
          // The caller asked for a person and the office did not pick up, so
          // the assistant offered them the choice: a callback, or letting it
          // handle the request itself. It can book, cancel, reschedule and
          // confirm — so a good share of these are finished on the call. READ
          // THE TRANSCRIPT before dialling: an unconditional "call them back"
          // here is how staff end up ringing patients who were already helped.
          ? `TRANSFER NOT ANSWERED — the live transfer to ${queueTeam || 'the office queue'} did not connect. The assistant offered to handle the request directly; CHECK THE TRANSCRIPT BELOW before calling back, as it may already be resolved.`
          : `TRANSFER NOT ANSWERED — the live transfer to ${queueTeam || 'the office queue'} did not connect. Please call the patient back promptly.`
        : null,
      `AI scheduling handoff — ${reason.replace(/_/g, ' ')}`,
      handoff.callContext.reasonForCall ? `Reason for call: ${handoff.callContext.reasonForCall}` : null,
      handoff.callContext.requestedLocation ? `Requested office: ${handoff.callContext.requestedLocation}` : null,
      handoff.callContext.patientResponse ? `Details: ${handoff.callContext.patientResponse}` : null,
      handoffResult?.staffSummary ? `Agent summary: ${handoffResult.staffSummary}` : null,
      handoffResult?.callbackId != null
        ? `Console callback #${handoffResult.callbackId} (SLA ${handoffResult.slaMinutes ?? '?'} min)`
        : null,
      meta?.callId ? `Call ID: ${meta.callId}` : null,
    ].filter(Boolean).join('\n');

    const body = {
      queue: 'location',
      locationName,
      ...(meta?.callId
        ? { idempotencyKey: meta.ticketKey ?? (failedTransfer ? `azul-transfer-fail-${meta.callId}` : `azul-handoff-${meta.callId}`) }
        : {}),
      patientFirstName: first || 'Unknown',
      patientLastName: restName.join(' ') || 'Caller',
      patientPhone: String(handoff.patient.phone ?? 'unknown'),
      ...(/^\d{4}-\d{2}-\d{2}$/.test(dob)
        ? { patientBirthYear: dob.slice(0, 4), patientBirthMonth: dob.slice(5, 7), patientBirthDay: dob.slice(8, 10) }
        : {}),
      description,
      priority: priorityOverride ?? (reason === 'urgent_symptom' ? 'urgent' : failedTransfer || reason === 'api_failure' || reason === 'unresolved_call_end' ? 'high' : 'medium'),
      confirmationType: 'phone',
      callData: {
        callSid: meta?.callSid,
        agentUsed: 'azul-scheduling',
        // Conversation up to this moment — the ticketing app builds the
        // staff-facing call summary from it.
        ...(liveTranscriptFor(meta?.callId) ? { transcript: liveTranscriptFor(meta?.callId) } : {}),
      },
    };
    /**
     * FILED THROUGH ticketingApiClient — migrated 2026-08-14.
     *
     * This was a raw `fetch`, and it was the last create-ticket caller that
     * did not go through the shared client. The 15s timeout, the 422 re-file
     * and the ticket-number writeback all moved into
     * `createLocationQueueTicket` unchanged — they were load-bearing, and the
     * point of consolidating is to keep them while gaining what this path
     * never had.
     *
     * WHAT IT NEVER HAD: the warm-up. Every other caller probes first because
     * the ticketing app is a Replit deployment that sleeps; this one went
     * straight to `fetch`, so a sleeping deployment lost the ticket and left a
     * console line. On the queue that books real appointments and files the
     * failed-transfer callbacks.
     *
     * `queue: 'location'` still means the SERVER picks the team from the
     * office — createTicket cannot express that, which is exactly why this
     * needed its own method on the client rather than being forced into one
     * that requires a departmentId.
     */
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    /**
     * AN URGENT SYMPTOM FILES TO AFTER HOURS (ai-bridge #124). The location
     * queue can land a sudden vision loss in an office team's routine pile, so
     * an urgent_symptom handoff, or caller words on the signed-off list, file
     * the legacy explicit triple (URGENT_NON_TRANSFER_FILING) with no `queue`.
     * No assignee: ticketing rule 39 assigns After Hours type 34. If ticketing
     * refuses it (its dept-8 name gate can reject 'Unknown Caller'), the
     * location-queue post below still files it, urgent, so nothing is lost.
     */
    // Recorded for the After Hours invariant before any post (see fileOwedAfterHours).
    if (body.idempotencyKey) {
      noteAfterHoursCandidate(meta?.callId, { baseKey: body.idempotencyKey, handoff, resultRaw: handoffResultRaw, failedTransfer, office: locationName });
    }
    // A route the caller already decided (and reserved its key's payload
    // under) is final: no reassessment between that reservation and the post.
    const urgent = meta?.afterHours ?? meta?.route?.afterHoursRouted ??
      (reason === 'urgent_symptom' ||
      meta?.symptomUrgent === true ||
      (await symptomUrgentFor(meta?.callId, meta?.callSid, [handoff.callContext.reasonForCall ?? '', handoff.callContext.patientResponse ?? ''])));
    // The route is final here: the key is chosen now (see afterHoursTicketKey),
    // and a retry with this route object keeps it (a saved-but-lost post must
    // not be re-posted under the other route's key).
    if (meta?.route) {
      meta.route.filedKey = undefined;
      meta.route.attemptedKey = undefined;
      meta.route.afterHoursRouted = urgent;
    }
    // Rejected before under this key: the route sticks to the fallback, under
    // its original -fb key, never back to After Hours.
    // Only an After Hours-routed post is redirected (a location-routed filing
    // under the same base key keeps its own key and payload); the latch or the
    // pending filing's flag carries the rejection. file() keeps a rejected key
    // on the After Hours route, so a hand-off retry lands here too.
    if (urgent && (meta?.afterHoursRejected === true || afterHoursWasRejected(meta?.callId, body.idempotencyKey))) {
      noteAfterHoursRejected(meta?.callId, body.idempotencyKey);
      if (body.idempotencyKey) noteAfterHoursPost(meta?.callId, { baseKey: body.idempotencyKey, handoff, resultRaw: handoffResultRaw, failedTransfer, office: locationName });
      if (meta?.route) meta.route.afterHoursRejected = true;
      body.priority = 'urgent';
      body.description = AFTER_HOURS_REJECTED_NOTE + '\n' + body.description;
      if (body.idempotencyKey) body.idempotencyKey = body.idempotencyKey + FALLBACK_KEY_SUFFIX;
    } else if (urgent) {
      // An After Hours post whose outcome may be lost: the invariant re-posts
      // this key (a replay), never another key for the office.
      if (body.idempotencyKey) noteAfterHoursPost(meta?.callId, { baseKey: body.idempotencyKey, handoff, resultRaw: handoffResultRaw, failedTransfer, office: locationName });
      const { queue: _queue, locationName: _location, ...rest } = body;
      if (rest.idempotencyKey) rest.idempotencyKey = afterHoursTicketKey(rest.idempotencyKey);
      // A throw or timeout is caught here (status 0) rather than reaching the
      // outer catch. It is not a rejection: the After Hours ticket may have
      // saved, so it is retried under this same -ah key and never falls back
      // (see AFTER_HOURS_REJECTED below). Only a confirmed rejection files the
      // location-queue fallback, under its own -fb key.
      if (meta?.route) meta.route.attemptedKey = rest.idempotencyKey;
      const explicit = await ticketingApiClient
        .createTicketExplicit({
          body: { ...rest, ...URGENT_NON_TRANSFER_FILING },
          ...(meta?.callSid ? { callSid: meta.callSid } : {}),
          ...(meta?.signal ? { signal: meta.signal } : {}),
        })
        .catch((e: unknown) => ({ ok: false as const, status: 0, text: e instanceof Error ? e.message : String(e) }));
      if (explicit.ok) {
        if (meta?.route && rest.idempotencyKey) meta.route.filedKey = rest.idempotencyKey;
        noteAfterHoursDone(meta?.callId, body.idempotencyKey, locationName);
        record({ status: explicit.status, ok: true, urgentAfterHours: true, response: explicit.text.slice(0, 250) });
        return true;
      }
      // Only a confirmed rejection (AFTER_HOURS_REJECTED: 400/403/404/422)
      // falls back. Anything else (a timeout, a thrown error, a 5xx, a 409
      // still-processing, a 408/429) may have saved the After Hours ticket:
      // it is retried under its own -ah key (the sweep reconciles it), never
      // re-filed under another key, so one urgent request never becomes two.
      if (!AFTER_HOURS_REJECTED.has(explicit.status)) {
        console.warn(`[AZUL-SCHED] urgent After Hours ticket outcome unknown (${explicit.status}) — retrying under its own key, no fallback`);
        record({ status: explicit.status, ok: false, urgentAfterHours: true, ambiguous: true, response: explicit.text.slice(0, 250) });
        return false;
      }
      // A confirmed rejection will not succeed on retry: the location fallback
      // files instead and settles the duty, so the rejection is made visible
      // (ids, status and key only, no PHI) and the fallback is marked for
      // on-call follow-up.
      noteAfterHoursRejected(meta?.callId, body.idempotencyKey);
      if (meta?.route) meta.route.afterHoursRejected = true;
      console.error(
        '[AZUL-SCHED] AFTER_HOURS_REJECTED ' +
          JSON.stringify({ status: explicit.status, callId: meta?.callId ?? null, routedKey: rest.idempotencyKey ?? null }),
      );
      body.priority = 'urgent';
      body.description = AFTER_HOURS_REJECTED_NOTE + '\n' + body.description;
      // The fallback's own key: a replay of it is never After Hours coverage.
      if (body.idempotencyKey) body.idempotencyKey = body.idempotencyKey + FALLBACK_KEY_SUFFIX;
    }
    if (meta?.route) meta.route.attemptedKey = body.idempotencyKey;
    const filed = await ticketingApiClient.createLocationQueueTicket({
      locationName,
      defaultLocationName: DEFAULT_QUEUE_LOCATION,
      body,
      ...(meta?.callSid ? { callSid: meta.callSid } : {}),
      ...(meta?.signal ? { signal: meta.signal } : {}),
    });
    record({
      status: filed.status,
      ok: filed.ok,
      locationName,
      ...(filed.refiled ? { refiledTo: DEFAULT_QUEUE_LOCATION } : {}),
      response: filed.text.slice(0, 250),
    });
    // A location-queue ticket (routine under the base key, or the fallback
    // under its -fb key) is never After Hours coverage.
    if (filed.ok && meta?.route) meta.route.filedKey = body.idempotencyKey;
    // The fallback after a definitive rejection is the After Hours outcome.
    if (filed.ok && body.idempotencyKey?.endsWith(FALLBACK_KEY_SUFFIX)) {
      noteAfterHoursDone(meta?.callId, body.idempotencyKey.slice(0, -FALLBACK_KEY_SUFFIX.length), locationName);
    }
    return Boolean(filed.ok);
  } catch (e) {
    console.error('[AZUL-SCHED] tier-3 ticket error (call unaffected):', e);
    record({ error: e instanceof Error ? e.message.slice(0, 250) : String(e).slice(0, 250) });
    return false;
  }
}

// ── Terminal-disposition sweep (Phase 2 guarantee) ───────────────────────
// Zero-voicemail promise: NO azul call may end in limbo. When the session
// closes, the call must have reached one of: booked / transferred live /
// ticketed / info answered / clean decline-or-junk end. Anything else
// (mid-call hangup, model dead-end, crash) gets an automatic tier-3 ticket
// so a human follows up. Self-gating: non-azul calls have no timeline.
/**
 * Reasons that mean NO HUMAN WAS EVER THERE, so there is nothing to file.
 *
 * `caller_declined` was on this list and was removed 2026-08-16 on the
 * operator's instruction. It does not belong beside the other three: a ghost,
 * a robot and a spam call had no patient behind them, while a caller who
 * "declined" is a person who rang us and is still owed whatever we promised.
 *
 * The model reached for it loosely — for a caller who declined to give their
 * DOB, or simply as a way to end a call. On CA880f3254 and CAadc456db it fired
 * while the caller was ON HOLD for a transfer, and because this set made the
 * call a clean end, the sweep returned without filing. Both patients had just
 * been told, out loud, that the office would call them back:
 *
 *   "Thanks for holding—I wasn't able to reach them directly. Our team will
 *    call you back at this number, usually within the hour."   Kathleen C.
 *   "Thanks for holding — I wasn't able to reach them directly. The office
 *    team will give you a call back as soon as possible."      David D.
 *
 * Neither has a ticket. Nobody knows they called.
 *
 * Measured before removing it: of 102 calls that used the reason, 69 already
 * exited the sweep on some other resolved signal and 7 are exempt info calls,
 * so this newly files 26 tickets across the whole corpus — roughly one a day.
 * The operator's rule is absolute: "We never relinquish the patient until
 * either of two things happen, we transfer or we create a ticket."
 */
const REBOOK_REASON =
  'URGENT — RESCHEDULE LEFT INCOMPLETE. The original appointment was CANCELLED but the replacement did NOT book, so this patient currently has NO appointment. Please call them back and rebook.';
// The payload is reserved at first detection, before a later booking on the
// call can be known, so the note is always there.
const REBOOK_CHECK_NOTE = ' If a booking was confirmed later on this call, check the transcript: it may be the replacement.';
const CLEAN_END_REASONS = new Set(['ghost_call', 'robot_call', 'spam']);
const ANSWERED_PURPOSES = new Set(['Appointment question', 'General information']);

/** Last-resort read of a timeline the flush already persisted. Only used when
 *  the in-memory copy has gone — see the note at the top of the sweep. */
async function readPersistedTimeline(
  callLogId: string | undefined,
  callSid: string | undefined,
): Promise<AzulToolEvent[] | null> {
  if (!callLogId && !callSid) return null;
  try {
    const { db } = await import('../../server/db');
    const { callLogs } = await import('../../shared/schema');
    const { eq } = await import('drizzle-orm');
    const rows = await db
      .select({ toolTimeline: callLogs.toolTimeline })
      .from(callLogs)
      .where(callLogId ? eq(callLogs.id, callLogId) : eq(callLogs.callSid, callSid!))
      .limit(1);
    const events = (rows[0]?.toolTimeline as { events?: AzulToolEvent[] } | null)?.events;
    return Array.isArray(events) ? events : null;
  } catch (e) {
    console.error('[AZUL-SCHED] persisted-timeline read failed:', e);
    return null;
  }
}

/** Below this, a call with no tool events is a hangup or a wrong number and
 *  files nothing. Above it, someone was on the line long enough to be failed.
 *  Calibrated against 2026-07-29: the ghost call ran 19s, the two real dead
 *  ends ran 125s and 482s. */
const ZERO_TOOL_DEAD_END_SECONDS = 45;

/**
 * A ticket the call still owes after hangup, retried with bounded backoff under
 * the same key (a post that did land is replayed, never doubled). Location-
 * queue tickets have no durable outbox (TicketOutboxService holds createTicket
 * payloads only), so a filing still unfiled is reported on one structured,
 * PHI-free error line that ops alerting can match on: at once on a live call,
 * otherwise once a reconciliation (the sweep's end, the end of the call's
 * lifetime) finds its key still unfiled. Used by the sweep, by a hand-off
 * answered after the sweep and by the end of the call's lifetime.
 */
async function fileTicketWithRetry(
  callId: string,
  callSid: string | undefined,
  handoff: TransferObligation['handoff'],
  resultRaw: string,
  ticketKey: string,
  failedTransfer: boolean,
  urgent: boolean,
  office?: string,
  symptomUrgent?: boolean,
  route?: FilingRoute,
  afterHours?: boolean,
  afterHoursRejected?: boolean,
  finalAttempt = false,
): Promise<boolean> {
  const run = () => fileTicketAttempts(callId, callSid, handoff, resultRaw, ticketKey, failedTransfer, urgent, office, symptomUrgent, route, afterHours, afterHoursRejected, finalAttempt);
  // Tracked work: the call's state outlives every attempt (see CALL LIFETIMES).
  // The end of the call's lifetime makes its own last attempts untracked.
  return finalAttempt ? run() : trackWork(callId, run);
}
async function fileTicketAttempts(
  callId: string,
  callSid: string | undefined,
  handoff: TransferObligation['handoff'],
  resultRaw: string,
  ticketKey: string,
  failedTransfer: boolean,
  urgent: boolean,
  office: string | undefined,
  symptomUrgent: boolean | undefined,
  route: FilingRoute | undefined,
  afterHours: boolean | undefined,
  afterHoursRejected: boolean | undefined,
  finalAttempt: boolean,
): Promise<boolean> {
  // The end of the call's lifetime makes one last attempt (see CALL LIFETIMES).
  const maxAttempts = finalAttempt ? 1 : 1 + azulSweepTiming.retryDelaysMs.length;
  // A rejection seen on one attempt holds for every later attempt, even if the
  // per-call latch is cleared meanwhile.
  const seen: FilingRoute = route ?? {};
  let filed = false;
  let attempts = 0;
  while (!filed && attempts < maxAttempts) {
    if (attempts > 0) await new Promise((r) => setTimeout(r, azulSweepTiming.retryDelaysMs[attempts - 1]));
    attempts += 1;
    holdSweepTranscript(callId);
    filed = await boundedFiling((signal) =>
      fileLocationQueueTicket(handoff, resultRaw, { callId, callSid, ticketKey, signal, office, ...(symptomUrgent !== undefined ? { symptomUrgent } : {}), route: seen,
        // A rejected attempt was After Hours-routed: later attempts stay on that route.
        ...(seen.afterHoursRejected ? { afterHours: true } : afterHours !== undefined ? { afterHours } : {}), ...(afterHoursRejected || seen.afterHoursRejected ? { afterHoursRejected: true } : {}) }, failedTransfer, urgent ? 'urgent' : undefined),
    );
  }
  const routedKey = seen.filedKey ?? seen.attemptedKey ?? ticketKey;
  const report: UnfiledReport = { callId, callSid: callSid ?? null, ticketKey, routedKey, attempts, urgent, failedTransfer };
  if (!officeTransferCallbacks.has(callId) || activeSweeps.has(callId) || finalizingCalls.has(callId)) {
    // Once the call is not live, the outcome is final only after a
    // reconciliation (the sweep's After Hours check, or the end of the call's
    // lifetime), which may file this very key: recorded now, reported then,
    // and only if it is still unfiled.
    let book = sweepFilingOutcomes.get(callId);
    if (!book) sweepFilingOutcomes.set(callId, (book = { unfiled: new Map(), filed: new Set() }));
    if (filed) book.filed.add(routedKey);
    else {
      // The end of the call's lifetime replays it once: the same key, payload
      // and route (a lost post that saved is then a replay, never a second
      // ticket). A last attempt is not replayed again, nor is a key an end
      // already gave its last attempt (a sweep filing that outlasted it).
      const pinned: FilingRoute = { afterHoursRouted: seen.afterHoursRouted, ...(seen.afterHoursRejected ? { afterHoursRejected: true } : {}) };
      const prior = book.unfiled.get(routedKey);
      book.unfiled.set(routedKey, {
        ...report,
        ...(finalAttempt || (prior !== undefined && !prior.replay) ? {} : {
          replay: () => fileTicketWithRetry(callId, callSid, handoff, resultRaw, ticketKey, failedTransfer, urgent, office, symptomUrgent, pinned, afterHours,
            afterHoursRejected || seen.afterHoursRejected, true),
        }),
      });
    }
  } else if (!filed) {
    emitTicketUnfiled(report);
  }
  // Past the sweep, teardown has already flushed the timeline: a late filing
  // (a rebook or hand-off answered after the sweep) flushes its own outcome.
  // The flush writes a superset and is a no-op when nothing is new.
  if (!activeSweeps.has(callId) && sweptCalls.has(callId)) {
    void Promise.resolve()
      .then(() => lateTimelineFlush.run(callId))
      .catch((e) => console.error('[AZUL-SCHED] late filing timeline flush failed:', e));
  }
  return filed;
}
/** The late-filing flush (replaceable in tests). */
const lateTimelineFlush = { run: (callId: string): Promise<void> => flushAzulTimeline(callId) };

type UnfiledReport = { callId: string; callSid: string | null; ticketKey: string; routedKey: string; attempts: number; urgent: boolean; failedTransfer: boolean; replay?: () => Promise<boolean> };
/** Per call once it is not live: routed keys whose attempts ran out (with their replay, until it runs), and routed keys that filed. */
const sweepFilingOutcomes = new Map<string, { unfiled: Map<string, UnfiledReport>; filed: Set<string> }>();
/**
 * Per call: sweep filings still unfiled after its reconciliation, by routed
 * key, each with its replay (payload included). Kept for the end of the call's
 * lifetime, which replays each once and drops them; one held after an end
 * took its replays is carried to a later end (see CALL LIFETIMES).
 */
const sweepUnfiled = new Map<string, Map<string, () => Promise<boolean>>>();
function emitTicketUnfiled(r: UnfiledReport): void {
  console.error(
    '[AZUL-SCHED] SWEEP_TICKET_UNFILED ' +
      JSON.stringify({
        event: 'azul_sweep_ticket_unfiled',
        severity: 'critical',
        callId: r.callId,
        callSid: r.callSid,
        ticketKey: r.ticketKey,
        routedKey: r.routedKey,
        attempts: r.attempts,
        urgent: r.urgent,
        failedTransfer: r.failedTransfer,
        durableFallback: 'none',
      }),
  );
}
/**
 * After the sweep's final After Hours reconciliation: one SWEEP_TICKET_UNFILED
 * line per routed key that is still unfiled. A key filed since (a replay) is
 * not reported; an -ah key whose definitive rejection filed its -fb fallback
 * is covered by that fallback. What is reported is kept for one last attempt
 * at the end of the call's lifetime (the rebook has its own reservation).
 */
function reportSweepUnfiled(callId: string): void {
  const book = sweepFilingOutcomes.get(callId);
  if (!book) return;
  for (const [key, r] of book.unfiled) {
    if (!stillUnfiled(callId, key)) continue;
    emitTicketUnfiled(r);
    if (r.replay && r.ticketKey !== rebookTicketKey(callId)) {
      let held = sweepUnfiled.get(callId);
      if (!held) sweepUnfiled.set(callId, (held = new Map()));
      held.set(key, r.replay);
    }
  }
  dropFilingBook(callId, book);
}
/** A routed key the call's book has not seen filed, directly or (an -ah key) by its -fb fallback. */
function stillUnfiled(callId: string, key: string): boolean {
  const filed = sweepFilingOutcomes.get(callId)?.filed;
  if (!filed) return true;
  return !filed.has(key) && !(isAfterHoursKey(key) && filed.has(key.slice(0, -AFTER_HOURS_KEY_SUFFIX.length) + FALLBACK_KEY_SUFFIX));
}
/** The reported entries are gone; the filed keys stay while work for the call still runs (a later report must see them). */
function dropFilingBook(callId: string, book: { unfiled: Map<string, UnfiledReport> }): void {
  book.unfiled.clear();
  if (!activeSweeps.has(callId) && !((callLifetimes.get(callId)?.inFlight ?? 0) > 0)) sweepFilingOutcomes.delete(callId);
}
/**
 * The end of the call's lifetime, after its last attempts: one
 * SWEEP_TICKET_UNFILED line per routed key still unfiled. A filing recorded
 * after this end's replays ran keeps its replay for a later reconciliation
 * (the sweep's end, or a later end of the call): true when one is carried.
 */
function reportUnfiledAtLifetimeEnd(callId: string): boolean {
  const book = sweepFilingOutcomes.get(callId);
  if (!book) return false;
  // The rebook is carried by its reservation, while that still owes its last attempt.
  const rebook = rebooks.get(callId);
  const rebookOwed = rebook !== undefined && rebookOwesLastAttempt(rebook);
  const carried = new Map([...book.unfiled].filter(([key, r]) =>
    r.replay && stillUnfiled(callId, key) && (r.ticketKey !== rebookTicketKey(callId) || rebookOwed)));
  // A sweep still running has filings outstanding that may yet file these
  // keys: the whole book stays for its reconciliation (reportSweepUnfiled),
  // which reports what is still unfiled, once. Only a replay is carried.
  if (activeSweeps.has(callId)) return carried.size > 0;
  for (const [key, r] of book.unfiled) {
    if (!carried.has(key) && stillUnfiled(callId, key)) emitTicketUnfiled(r);
  }
  dropFilingBook(callId, book);
  if (carried.size === 0) return false;
  let next = sweepFilingOutcomes.get(callId);
  if (!next) sweepFilingOutcomes.set(callId, (next = { unfiled: new Map(), filed: book.filed }));
  for (const [key, r] of carried) next.unfiled.set(key, r);
  return true;
}

/**
 * THE REBOOK TICKET. A reschedule that cancelled the old appointment but did
 * not book the new one leaves the patient with no appointment. It always
 * files its own urgent ticket, never merged into another, under one reserved
 * per-call key (azul-rebook-<callId>) and one payload, both reserved at first
 * detection. Every path (the sweep, a partial answered after the sweep,
 * retries) files that same key and payload, so the service's replay dedupes
 * them. It is settled only when its own ticket files; until then a later path
 * retries it, and an attempt still unfiled is on SWEEP_TICKET_UNFILED.
 * The payload (name and phone, no transcript) is dropped once filed, leaving
 * an id-only filed marker; an unfiled reservation is kept, for a later path's
 * retry, as long as the call's lifetime, whose end makes one last attempt
 * (see CALL LIFETIMES). A partial answered once the call is over files at once.
 */
function rebookTicketKey(callId: string): string {
  return 'azul-rebook-' + callId;
}
type RebookReservation = { handoff?: TransferObligation['handoff']; callSid?: string; filed: boolean; filing?: Promise<boolean>; expired?: boolean; symptomUrgent?: boolean; finalAttempted?: boolean };
const rebooks = new Map<string, RebookReservation>();
/** Unfiled, its payload held, and not yet given the end of the call's lifetime's last attempt. */
function rebookOwesLastAttempt(r: RebookReservation): boolean {
  return !r.filed && r.handoff !== undefined && !r.finalAttempted;
}
function reserveRebook(callId: string, patient: { name?: string; phone?: string }, callSid: string | undefined, symptomUrgent = false): void {
  const held = rebooks.get(callId);
  if (held) {
    if (symptomUrgent) held.symptomUrgent = true;
    return;
  }
  rebooks.set(callId, {
    filed: false,
    callSid,
    ...(symptomUrgent ? { symptomUrgent } : {}),
    handoff: { handoffReason: 'booking_status_unknown', patient, callContext: { reasonForCall: REBOOK_REASON + REBOOK_CHECK_NOTE } },
  });
}
/**
 * File the call's reserved rebook ticket (shared by every path); true once
 * filed. Tracked work (see CALL LIFETIMES), except the end of the call's
 * lifetime's own single last attempt (finalAttempt).
 */
function fileRebook(callId: string, finalAttempt = false): Promise<boolean> {
  const r = rebooks.get(callId);
  if (!r) return Promise.resolve(false);
  if (r.filed) return Promise.resolve(true);
  if (r.filing) return r.filing;
  const handoff = r.handoff;
  if (!handoff) return Promise.resolve(false);
  if (finalAttempt) r.finalAttempted = true;
  // Its symptom routing, read at detection and at each filing start, only
  // ever upgrades: once urgent it is kept with the reserved payload for every
  // retry (speech may be released meanwhile).
  const run = async () => {
    if (!r.symptomUrgent && (await symptomUrgentFor(callId, r.callSid, [handoff.callContext.reasonForCall ?? '']))) r.symptomUrgent = true;
    return fileTicketWithRetry(callId, r.callSid, handoff, '{}', rebookTicketKey(callId), false, true, undefined, r.symptomUrgent, undefined, undefined, undefined, finalAttempt);
  };
  r.filing = (finalAttempt ? run() : trackWork(callId, run))
    .then((ok) => {
      if (ok) {
        r.filed = true;
        r.handoff = undefined;
      }
      return ok;
    })
    .finally(() => {
      r.filing = undefined;
      // The call's lifetime ended while this filing ran: drop it now.
      if (r.expired && rebooks.get(callId) === r) rebooks.delete(callId);
    });
  return r.filing;
}
const isPartialReschedule = (resultRaw: string): boolean =>
  (unwrapToolAnswer(resultRaw) as { reschedule_status?: unknown } | null)?.reschedule_status === 'cancelled_not_rebooked';

/**
 * File every outstanding transfer obligation, each under its own key, until
 * none is left: the most urgent, then the oldest, first. Each filing settles
 * what it covers (THE INVARIANT); a record whose filing failed is still
 * removed, so the loop ends (a sweep's failed filing is kept with its replay
 * for the end of the call's lifetime: reportSweepUnfiled). finalAttempt: the
 * end of the call's lifetime, one attempt each, reported once its
 * reconciliation is over (reportUnfiledAtLifetimeEnd); attempted collects
 * what that end gave its final attempt (obligationId).
 */
async function fileOutstandingObligations(callId: string, callSid: string | undefined, finalAttempt = false, attempted?: Set<string>): Promise<void> {
  for (let list = outstandingObligations(callId); list.length > 0; list = outstandingObligations(callId)) {
    const o = [...list].sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.seq - b.seq)[0];
    attempted?.add(obligationId(o));
    const route: FilingRoute = {};
    // Kept past a connected transfer only because a symptom was heard or
    // corroborated (settleOnConnect): that is the office's After Hours page,
    // not a "transfer not answered" callback. It files under the key the
    // After Hours ledger registered for it at promise time, pinned to After
    // Hours, so the connected-transfer guard never suppresses it.
    const symptomPage = !o.ticketKey && transferredCalls.has(callId) &&
      !(o.urgent && !sameOffice(o.office, connectedOffices.get(callId))) &&
      (symptomHeard.has(callId) || o.symptomUrgent === true);
    const filed = await fileTicketWithRetry(callId, callSid, o.handoff, o.resultRaw,
      obligationTicketKey(callId, symptomPage ? { ...o, dialed: false } : o), symptomPage ? false : o.dialed, o.urgent || symptomPage, o.office,
      symptomPage ? true : o.symptomUrgent, route,
      // A pending filing keeps the route its key was reserved under.
      symptomPage ? true : o.ticketKey ? o.symptomUrgent === true : undefined,
      // A rejection recorded on the pending filing outlives the per-call latch.
      'afterHoursRejected' in o && o.afterHoursRejected === true, finalAttempt);
    if (o.ticketKey) settlePendingFiling(callId, pendingKeyOf({ ticketKey: o.ticketKey, symptomUrgent: o.symptomUrgent }));
    else {
      const rest = (transferObligations.get(callId) ?? []).filter((x) => x !== o);
      if (rest.length > 0) transferObligations.set(callId, rest);
      else transferObligations.delete(callId);
    }
    // A replayed hand-off key covers only what its first post covered.
    const covers = o.ticketKey ? o.coversUpTo : o.seq;
    if (filed && covers !== undefined) settleCoveredObligations(callId, covers, o.urgent, o.office, isAfterHoursKey(route.filedKey));
  }
}

/**
 * The After Hours invariant at sweep end: if the call ever latched an urgent
 * symptom, every office this call filed for gets one After Hours ticket
 * unless one already succeeded for it. The office's -ah key and its reserved
 * payload are used when reserved; otherwise its first filing's, reserved now.
 * A definitive rejection recorded for the office sends it down the -fb path.
 * finalAttempt: the end of the call's lifetime (see CALL LIFETIMES).
 */
async function fileOwedAfterHours(callId: string, callSid: string | undefined, finalAttempt = false): Promise<void> {
  latchHeardSymptom(callId, callSid);
  if (!symptomHeard.has(callId)) return;
  const byOffice = afterHoursOffices.get(callId);
  if (!byOffice) return;
  const defaultBucket = officeKey(DEFAULT_QUEUE_LOCATION) ?? '';
  const reservedFor = (base: string) => ticketKeySeqs.get(callId)?.get(afterHoursTicketKey(base));
  for (const [bucket, ledger] of byOffice) {
    if (ledger.done || (finalAttempt && ledger.finalAttempted)) continue;
    if (finalAttempt) ledger.finalAttempted = true;
    // A key's -ah ticket is this office's only if its first post (or its
    // reservation) was for this office: a base key shared across offices (a
    // routine call-back key) never lets one office replay another's ticket,
    // rejection or fallback.
    const ownerOf = (base: string): string | undefined => {
      const owner = afterHoursKeyOwner(callId, base);
      if (owner !== undefined) return owner;
      const r = reservedFor(base);
      return r ? (r.office ?? defaultBucket) : undefined;
    };
    const ownReservation = (base: string) => (ownerOf(base) === bucket ? reservedFor(base) : undefined);
    const claimedElsewhere = (base: string) => {
      const owner = ownerOf(base);
      return owner !== undefined && owner !== bucket;
    };
    const all = [...ledger.candidates.values()];
    const rejected = all.find((c) => afterHoursWasRejected(callId, c.baseKey) && ownerOf(c.baseKey) === bucket);
    // An -ah key already posted for this office (its outcome may be lost) is
    // re-posted with its own first payload: a replay, never a second ticket.
    const posted = [...ledger.afterHoursPosts.values()].find((c) => ownerOf(c.baseKey) === bucket);
    const withReservation = all.find((c) => ownReservation(c.baseKey) !== undefined);
    let pick = rejected ?? posted ?? withReservation ?? all[0];
    if (!pick) continue;
    if (pick !== rejected && pick !== posted && pick !== withReservation && claimedElsewhere(pick.baseKey)) {
      // This office's own -ah key, distinct from the other office's.
      pick = { ...pick, baseKey: pick.baseKey + '-' + (bucket.replace(/[^a-z0-9]+/g, '-') || 'office') };
    }
    const payload = ownReservation(pick.baseKey) ??
      (pick === posted ? { office: officeKey(pick.office), handoff: pick.handoff, resultRaw: pick.resultRaw } : undefined) ??
      coveringFor(callId, afterHoursTicketKey(pick.baseKey), {
        seq: 0, office: officeKey(pick.office), handoff: pick.handoff, resultRaw: pick.resultRaw, symptomUrgent: true,
      });
    await fileTicketWithRetry(callId, callSid, payload.handoff, payload.resultRaw, pick.baseKey, pick.failedTransfer, true, payload.office ?? pick.office, true, {}, true, rejected !== undefined && pick === rejected, finalAttempt);
  }
}

export async function sweepAzulUnresolvedCall(callId: string): Promise<void> {
  // Teardown deletes the call's metadata right after starting this sweep, so
  // take it before any await.
  const metaAtEntry = callMetadataForDB.get(callId);
  // The call's end, for the empty-timeline duration floor: the sweep's own
  // waits (in-flight hand-offs, the filing queue) are not the caller's time.
  const endedAt = Date.now();
  // And the transcript, which teardown clears while the sweep waits.
  activeSweeps.add(callId);
  callLifetimeSweepStarted(callId);
  const transcriptAtEntry = liveTranscriptFor(callId);
  if (transcriptAtEntry) {
    holdSweepTranscript(callId, transcriptAtEntry);
  }
  try {
    // A hand-off ticket still being filed must land (on the timeline and in the
    // obligation) before the sweep decides what is still owed.
    // Drain until stable: a filing queued while we waited is waited for too.
    // A hand-off still awaiting its routing answer may yet register a transfer
    // or queue a ticket: wait for it (bounded), then for the filing queue.
    if (!(await waitForInFlightHandoffs(callId, azulSweepTiming.handoffWaitMs))) {
      console.warn('[AZUL-SCHED] SWEEP: call ' + callId + ' still had a hand-off in flight after ' + azulSweepTiming.handoffWaitMs + ' ms; sweeping without it');
    }
    // Marked swept in the same tick the drain finds the queue stable: from
    // then on a late hand-off answer files its own ticket instead of
    // registering a transfer or queueing a filing this sweep might not see.
    await drainTicketChain(callId, () => markCallSwept(callId));
    // The sweep's whole job is deciding whether this caller was left with
    // nothing, so "I can't see the timeline" must never be read as "nothing to
    // do". It was: the old flush DELETED the in-memory entry before writing it,
    // and the coordinator's 'call-ended' flush races the teardown that calls
    // this sweep. When the flush won, getAzulTimeline returned null here and the
    // sweep filed NOTHING — which is how five callers on 2026-07-28, two of them
    // clinical (post-op out of drops; active eye infection), ended with no
    // booking, no transfer and no ticket, recorded nowhere.
    //
    // The flush no longer deletes (2.22.0), so the memory read should now
    // always hit. This fallback exists so a future ordering change can never
    // reopen the same hole silently: if memory is empty we read the persisted
    // timeline back off the call log before concluding anything.
    let events = getAzulTimeline(callId);
    if (!events || events.length === 0) {
      const metaForRead = callMetadataForDB.get(callId) ?? metaAtEntry;
      const persisted = await readPersistedTimeline(metaForRead?.dbCallLogId, metaForRead?.twilioCallSid);
      if (persisted && persisted.length > 0) {
        console.warn(`[AZUL-SCHED] SWEEP: timeline missing from memory for ${callId} — recovered ${persisted.length} event(s) from the call log`);
        events = persisted;
      }
    }
    // ZERO-TOOL CALLS ARE NOT EXEMPT (2026-07-29). This used to be a bare
    // `return`, on the reasoning that a call which never touched the
    // scheduling tools had nothing to resolve. Two calls this morning proved
    // that backwards. 18:30: the caller said "Representative" six times, was
    // asked for a name and date of birth each time, refused three times, and
    // the call ended after 125 seconds — no tool call, no handoff, no ticket,
    // no record that anyone had rung. 18:24: a verified patient asked to be
    // connected, heard "still trying the office for you — hang tight", and
    // the call ended at eight minutes with the same silence.
    //
    // An agent that talks to someone for a minute and calls NOTHING is the
    // strongest dead-end signal there is, not an exemption from the check.
    // The old guard read "no evidence" as "nothing happened", which is the
    // same mistake the deleted-timeline bug made.
    //
    // A genuine hangup still files nothing: the floor is the difference
    // between a caller who never engaged and one who was failed. Today's
    // ghost call ran 19 seconds; the two real dead ends ran 125 and 482.
    // The rebook ticket first: its own key, whatever else the call needs.
    if (events?.some((e) => e.tool === 'sage_reschedule' && e.outcome.reschedule_status === 'cancelled_not_rebooked')) {
      const m = callMetadataForDB.get(callId) ?? metaAtEntry;
      reserveRebook(callId, { name: m?.callerName, phone: m?.from }, m?.twilioCallSid, await symptomUrgentFor(callId, m?.twilioCallSid, []));
    }
    const rebookOwed = rebooks.has(callId);
    if (rebookOwed) {
      console.warn('[AZUL-SCHED] SWEEP: call ' + callId + ' left a PARTIAL reschedule — patient has no appointment; filing its urgent rebook ticket');
      await fileRebook(callId);
    }
    if (!events || events.length === 0) {
      const metaForEmpty = callMetadataForDB.get(callId) ?? metaAtEntry;
      // An outstanding transfer obligation is owed whatever the timeline says
      // (a connected transfer would have settled it), so it is filed before
      // any of the empty-timeline returns below. An accepted transfer still
      // settles what it covers first (urgent duties stay).
      if (transferredCalls.has(callId)) settleOnConnect(callId);
      if (outstandingObligations(callId).length) {
        console.warn('[AZUL-SCHED] SWEEP: call ' + callId + ' has no timeline but an unresolved transfer — filing it');
        await fileOutstandingObligations(callId, metaForEmpty?.twilioCallSid);
        return;
      }
      // The rebook ticket is this call's follow-up.
      if (rebookOwed) return;
      // A live transfer connected: the caller reached a person, so no
      // generic "nothing was done" ticket.
      if (transferredCalls.has(callId)) return;
      // A ticket already exists for this call → the caller was NOT left with
      // nothing, whatever the timeline says. On 2026-07-30 this sweep told
      // staff to call Luis Navarro back "because nothing was done", while
      // ticket VA-46844 from that same call was already in their queue.
      if (metaForEmpty?.dbCallLogId) {
        try {
          const { storage } = await import('../../server/storage');
          const existing = await storage.getCallLog(metaForEmpty.dbCallLogId);
          if (existing?.ticketNumber) {
            console.info(`[AZUL-SCHED] SWEEP: call ${callId} has no tool events but already produced ticket ${existing.ticketNumber} — nothing to file`);
            return;
          }
        } catch { /* fall through: a store hiccup must not suppress a real dead end */ }
      }
      // Wall clock from call start to sweep time is NOT the caller's time on
      // the line — the realtime session lingers after they hang up and caps
      // out, which is why every one of the 07-30 false tickets read exactly
      // "601 seconds". Prefer the transcript window; fall back to wall clock
      // only to apply the floor, and never quote a number we can't stand
      // behind.
      const wallSeconds = metaForEmpty?.startTime
        ? (endedAt - metaForEmpty.startTime.getTime()) / 1000
        : 0;
      if (wallSeconds < ZERO_TOOL_DEAD_END_SECONDS) return; // ghost call / immediate hangup
      console.warn(
        `[AZUL-SCHED] SWEEP: call ${callId} called NOTHING — ` +
          `the caller was spoken to and nothing was done for them; filing a ticket`,
      );
      await fileTicketWithRetry(
        callId,
        metaForEmpty?.twilioCallSid,
        {
          handoffReason: 'unresolved_call_end',
          patient: { name: metaForEmpty?.callerName, phone: metaForEmpty?.from },
          callContext: {
            reasonForCall:
              `The scheduling assistant took NO action on this call — no lookup, no booking, no transfer, ` +
              `no ticket. The caller was talking to someone and got nowhere. ` +
              `Please call them back and find out what they needed.`,
          },
        },
        '{}',
        sweepTicketKey(callId),
        false,
        false,
      );
      return;
    }
    const booked = events.some((e) => e.tool === 'sage_book' && e.outcome.booking_status === 'confirmed');
    const transferred = events.some((e) => e.tool === 'transfer_to_office' && e.outcome.ok === true);
    const ticketed = events.some((e) => e.tool === 'file_location_ticket' && (e.outcome.ok === true || e.outcome.skipped != null));
    const cancelled = events.some((e) => e.tool === 'cancel_appointment' && e.outcome.cancelled !== false && !e.outcome.error);
    const rescheduled = events.some((e) => e.tool === 'sage_reschedule' && e.outcome.reschedule_status === 'confirmed');
    // A reschedule that cancelled but failed to rebook leaves the patient with
    // NO appointment. That is the single worst state this call can end in, so
    // it overrides every other "resolved" signal — including the successful
    // cancel event the same operation produces, which would otherwise mark the
    // call handled and suppress the sweep.
    // A later confirmed booking cannot be tied to the cancelled appointment
    // (or even the same patient) from the timeline, so it never clears the
    // partial state; the ticket tells staff to check instead.
    // A partial reschedule's own ticket was filed above (rebookOwed); it is
    // the call's follow-up, so no generic ticket is added for it.
    const reschedulePartial = rebookOwed;
    /**
     * A DIAL THAT DID NOT CONNECT VETOES "CLEAN END".
     *
     * Belt to the braces of dropping `caller_declined` above. Whatever reason
     * the model gives for ending, a call where we rang the office and nobody
     * answered has almost certainly just promised the patient a callback —
     * that is what the failure instruction tells the agent to say. It cannot
     * also be a call with nothing to file.
     *
     * Written against `attemptedTransfer && !transferred` rather than against
     * the reason list, so a future reason added to CLEAN_END_REASONS cannot
     * reopen this hole.
     */
    const attemptedTransfer = events.some((e) => e.tool === 'transfer_to_office');
    const dialWentUnanswered = attemptedTransfer && !transferred;
    const cleanEnd =
      !dialWentUnanswered &&
      events.some((e) => e.tool === 'terminate_call' && CLEAN_END_REASONS.has(String(e.args.reason)));

    // FAILED TRANSFER — decided here, once, now that the call is over.
    //
    // A dial that failed no longer files its own ticket, because a LATER
    // attempt on the same call may still have connected. `transferred` above
    // is the authoritative answer: if any attempt was accepted, the patient
    // reached a human and no callback is owed, whatever earlier dials did.
    const before = outstandingObligations(callId).length;
    if (transferred) settleOnConnect(callId);
    const owed = outstandingObligations(callId).length > 0;
    if (transferred && before > 0 && !owed) {
      console.info(`[AZUL-SCHED] SWEEP: call ${callId} had a failed dial but a later attempt connected — no ticket (this is the case that produced 9 of 12 spurious tickets on 2026-07-28)`);
    }
    // Every outstanding obligation is filed under its own key (a transfer
    // ticket and the rebook ticket are separate tickets).
    if (owed) {
      console.warn('[AZUL-SCHED] SWEEP: call ' + callId + ' ended with its transfer unresolved — filing every outstanding obligation now');
      const meta = callMetadataForDB.get(callId) ?? metaAtEntry;
      await fileOutstandingObligations(callId, meta?.twilioCallSid);
      return;
    }

    if (reschedulePartial || booked || transferred || ticketed || cancelled || rescheduled || cleanEnd) return;
    const { purpose, result } = classifyAzulCall(events);
    // The tier-1 exemption must not swallow a half-completed reschedule: that
    // call reads as an appointment question, but the patient is left with
    // nothing on the schedule.
    if (ANSWERED_PURPOSES.has(purpose)) return; // tier-1 info call, resolved on the line
    const meta = callMetadataForDB.get(callId) ?? metaAtEntry;
    console.warn(`[AZUL-SCHED] SWEEP: call ${callId} ended unresolved (${purpose} → ${result}) — filing tier-3 ticket`);
    await fileTicketWithRetry(
      callId,
      meta?.twilioCallSid,
      {
        handoffReason: 'unresolved_call_end',
        patient: { name: meta?.callerName, phone: meta?.from },
        callContext: {
          reasonForCall: `Call ended without a booking, live transfer, or ticket. Last known state: ${purpose} — ${result}. Please call the patient back.`,
        },
      },
      '{}',
      sweepTicketKey(callId),
      false,
      false,
    );
  } catch (e) {
    console.error('[AZUL-SCHED] terminal sweep failed (call already ended):', e);
  } finally {
    try {
      await fileOwedAfterHours(callId, (callMetadataForDB.get(callId) ?? metaAtEntry)?.twilioCallSid);
    } catch (e) {
      console.error('[AZUL-SCHED] After Hours invariant failed (call already ended):', e);
    }
    // The settlement below clears the obligations: anything still owed (left
    // by a failure above) is filed first, never dropped.
    try {
      await fileOutstandingObligations(callId, (callMetadataForDB.get(callId) ?? metaAtEntry)?.twilioCallSid);
    } catch (e) {
      console.error('[AZUL-SCHED] filing what is still owed failed (call already ended):', e);
    }
    // Reconciliation is done: report what is still unfiled, once per key.
    reportSweepUnfiled(callId);
    // The final check is done: release the ledger's payloads (PHI) now. The
    // -ah key owners (no PHI) stay until the call's lifetime ends.
    afterHoursOffices.delete(callId);
    // The sweep owns this record's lifecycle — see the note in
    // unregisterAzulOfficeTransferCallback.
    settleTransferObligation(callId);
    ticketChains.delete(callId);
    ticketKeySeqs.delete(callId);
    activeSweeps.delete(callId);
    releaseSweepTranscriptIfIdle(callId);
    callLifetimeSweepEnded(callId);
  }
}

/** Strip null/undefined so optional params the model sends as null don't reach the service. */
function compact(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([, v]) => v !== null && v !== undefined),
  );
}

// ─────────────────────────────────────────────────────────────────────────
// System prompt — STATIC content first (prompt caching), dynamic tail last.
// ─────────────────────────────────────────────────────────────────────────

// Exported so the conversation-level sim rig (scripts/sim-conversations.mjs)
// tests the REAL prompt, never a copy.


// ─────────────────────────────────────────────────────────────────────────
// Agent factory
// ─────────────────────────────────────────────────────────────────────────


export const azulSchedulingAgentConfig = {
  slug: 'azul-scheduling',
  name: 'Azul Vision NextGen Scheduling Agent',
  description:
    'NextGen scheduling line (San Diego pilot) — rules-engine-gated booking via the Eye Care service; lookup, cancel, and handoff.',
  version: AZUL_AGENT_VERSION,
  greeting:
    "Thanks for calling Azul Vision, this is the automated scheduling assistant. How can I help you today?",
  voice: 'sage',
  language: 'en',
};

export function createAzulSchedulingAgent(
  handoffCallback?: () => Promise<void>,
  metadata?: AzulSchedulingMetadata,
): RealtimeAgent {
  console.log('[AZUL-SCHED] Creating agent v' + azulSchedulingAgentConfig.version, {
    callId: metadata?.callId,
    callSid: metadata?.callSid,
    dialedNumber: metadata?.dialedNumber,
  });

  /**
   * The attemptRef this call's latest sage_book answer carried. The service
   * issues it; a sage_handoff about that booking sends it back so the hand-off
   * joins the call-back the booking already recorded instead of making a
   * second. Held in this call's own closure, so a sage_book answer that lands
   * after the call is torn down has nothing global to repopulate.
   */
  let bookingAttemptRef: string | undefined;
  /** Counts this call's sage_handoff calls; see the generation check there. */
  let handoffGeneration = 0;
  /**
   * Counts only the hand-offs that reached the scheduling service. Only one of
   * those can take over another's responsibility (ticket, on-call page, what
   * the caller hears); a hand-off refused locally (ladder, identity) cannot.
   */
  let sentHandoffGeneration = 0;
  /** Counts this call's sage_book calls, so a slower, older booking cannot overwrite a newer one's attemptRef. */
  let bookingGeneration = 0;

  /** Calls whose identity the SERVER confirmed. Drives the sage_handoff
   *  fallback below; independent of the director, which can be switched off. */
  const verifiedThisCall = (): boolean =>
    !!metadata?.callId && azulVerifiedCalls.has(metadata.callId);

  /** Execute on the Eye Care service AND record to the pilot tool timeline. */
  const tracked = async (name: string, args: Record<string, unknown>): Promise<string> => {
    /**
     * Tell the director the SERVER verified this caller.
     *
     * Synchronous, and deliberately NOT inside stampVerifiedIdentity: that one
     * returns early without a callLogId and awaits a DB write, while this must
     * land before the agent's very next line. Until 2026-08-04 the director had
     * no access to this verdict at all — it inferred identity from a regex over
     * the transcript and cancelled the agent mid-sentence at `author` when the
     * inference disagreed with the server. It disagreed on 22 of 54 verified
     * calls on 08-03 and 3 of 6 on 08-04.
     */
    const markDirectorVerified = (resultJson: string): void => {
      const callId = metadata?.callId;
      if (!callId) return;
      try {
        let parsed: any = JSON.parse(resultJson);
        parsed = parsed?.result ?? parsed; // {tool, result} envelope
        if (parsed?.verified !== true) return;
        // Record the verdict FIRST and unconditionally. sage_handoff's identity
        // fallback depends on it, and DIRECTOR_AGENTS is a kill switch that must
        // not take unrelated behaviour down with it.
        azulVerifiedCalls.add(callId);
        // Call-facts ledger (CP-2): identity becomes a locked constant.
        void import('../services/callFactsLedger').then(({ updateLedger }) =>
          updateLedger(callId, { firstName: parsed.firstName, lastName: parsed.lastName, identityVerified: true }),
        );
        if (!directorEnabledFor('azul-scheduling')) return;
        // The ON-FILE spelling too: the prompt tells the agent to adopt it from
        // then on, and the caller may never have pronounced it.
        director.markIdentityVerified(callId, 'azul-scheduling', [
          parsed.firstName,
          parsed.lastName,
        ]);
      } catch (e) {
        console.error('[AZUL-SCHED] director identity mark failed:', e);
      }
    };

    const stampVerifiedIdentity = async (resultJson: string): Promise<void> => {
      const callLogId = metadata?.callLogId;
      if (!callLogId) return;
      try {
        let parsed: any = JSON.parse(resultJson);
        parsed = parsed?.result ?? parsed; // {tool, result} envelope
        if (parsed?.verified !== true) return;
        const full = [parsed.firstName, parsed.lastName].filter(Boolean).join(' ').trim();
        if (!full) return;
        const { storage } = await import('../../server/storage');
        await storage.updateCallLog(callLogId, {
          patientFound: true,
          patientName: full,
          ...(parsed.dateOfBirth ? { patientDob: String(parsed.dateOfBirth) } : {}),
        });
      } catch (e) {
        console.error('[AZUL-SCHED] verified-identity stamp failed:', e);
      }
    };

    const started = Date.now();
    const holdingCb =
      holdingCallbacks.get(String(metadata?.callId ?? '')) ??
      holdingCallbacks.get(String(metadata?.callSid ?? ''));
    const fire = () => {
      try {
        holdingCb!();
      } catch (e) {
        console.error('[AZUL-SCHED] holding update failed:', e);
      }
    };
    let heartbeat: NodeJS.Timeout | null = null;
    const firstBeat = holdingCb
      ? setTimeout(() => {
          fire();
          heartbeat = setInterval(fire, HOLDING_UPDATE_MS);
        }, HOLDING_FIRST_MS)
      : null;
    // sage_reschedule counts too: a partial reschedule is handed off as
    // booking_status_unknown, and must never inherit an earlier booking's ref.
    const startsWrite = name === 'sage_book' || name === 'sage_reschedule';
    const bookingCall = startsWrite ? ++bookingGeneration : 0;
    // A booking in flight replaces whatever ref an earlier one left: a hand-off
    // during it must not join the earlier booking's call-back.
    if (startsWrite) bookingAttemptRef = undefined;
    try {
      const result = await callEyecareTool(name, args);
      const ms = Date.now() - started;
      console.log(`[AZUL-SCHED] ${name} completed in ${ms}ms`);
      recordAzulToolEvent(metadata?.callId ?? metadata?.callSid ?? '', name, args, result, ms, {
        callSid: metadata?.callSid,
        callLogId: metadata?.callLogId,
      });
      // Stamp the VERIFIED identity onto the call log. Without this the console
      // shows caller_name — the telco CNAM string for the phone line, which is
      // whoever the carrier has on the account, not who called. The 07-28 16:54
      // call reads "[Lookup] JO WARD" in the call list while the transcript is a
      // verified Wayne Burley throughout, which reads like the agent addressed
      // the wrong person. It didn't; the console was showing the phone bill.
      if (name === 'verify_patient_identity') {
        markDirectorVerified(result);
        void stampVerifiedIdentity(result);
      }
      // Every sage_book answer replaces the remembered ref, so one without a
      // ref clears an earlier booking's: a later hand-off must never join the
      // call-back of a booking it is not about.
      // Only the newest booking on the call may set it: an older one that
      // answers late is not the booking a later hand-off is about.
      if (name === 'sage_book' && bookingCall === bookingGeneration) bookingAttemptRef = attemptRefFromBookAnswer(result);
      return result;
    } finally {
      if (firstBeat) clearTimeout(firstBeat);
      if (heartbeat) clearInterval(heartbeat);
    }
  };

  // ── sage_* — the rules-engine-gated scheduling contract ────────────────

  const sageDecisionTool = tool({
    name: 'sage_decision',
    description:
      'MANDATORY GATE: ask Eye Care whether the AI may search, offer, or book a given appointment type (optionally at a location / with a provider). Call BEFORE any availability search or booking. Follow the returned decision and agent_instruction verbatim — never override it.',
    parameters: z.object({
      intent: z.enum(['search', 'offer', 'book']),
      eventName: z.string().describe("Appointment type name, e.g. 'Follow Up'."),
      locationName: z.string().optional().describe("The office AS THE CALLER SAID IT (e.g. 'Encinitas'). ONLY when the caller asked for a specific office — never volunteer one."),
    }),
    execute: async (args) => tracked('sage_decision', compact(args)),
  });

  const sagePatientContextTool = tool({
    name: 'sage_patient_context',
    description:
      'Consolidated patient context: identity match status, upcoming/last appointments, preferred office, and post-op flags — WITH instructions the agent must follow (multiple matches → disclose nothing; upcoming appointment → ask about it first; recent surgery → route to the surgical team).',
    parameters: z.object({}).describe('No parameters — runs for the identity THIS CALL verified.'),
    execute: async () => tracked('sage_patient_context', compact({ callId: metadata?.callId })),
  });

  const sageAvailabilityTool = tool({
    name: 'sage_availability',
    description:
      "Rules-gated availability from the live-schedule snapshot (fast). ALWAYS ask 'What days and times work best for you?' BEFORE calling and pass preferredDate (+ timeOfDay, + preferredTime whenever the caller names a clock time, + providerName whenever they name a doctor) — never search blind. THE RESULT IS A DIRECTIVE: speak the returned 'say' sentence WORD-FOR-WORD to make the offer — never phrase or invent your own, and never mention a time that is not inside it — and book ONLY by that offer's option NUMBER via sage_book (option 1 = the first time in 'say', option 2 = the second). The tool hands you ONLY the two speakable options; other openings exist but are withheld on purpose, so the ONLY way to reach a different day, time, provider or office is to call this tool AGAIN with that preference. The system knows who this call verified — you never pass IDs.",
    parameters: z.object({
      eventName: z.string(),
      preferredDate: z.string().optional().describe("YYYY-MM-DD from asking 'What days and times work best for you?'. Resolve relative answers ('next Tuesday') to a date. Covers that date + the following 6 days."),
      timeOfDay: z.enum(['AM', 'PM', 'ALL']).optional().describe('Morning (AM) / afternoon (PM) preference, when stated.'),
      preferredTime: z.string().optional().describe("The clock time the caller asked for, 24-hour HH:MM ('ten o'clock' -> '10:00', 'two thirty in the afternoon' -> '14:30'). Pass this EVERY time the caller names a time. Without it you are handed the earliest openings of the day and the caller's request is silently ignored."),
      locationName: z.string().optional().describe("The office AS THE CALLER SAID IT (e.g. 'Oceanside'). ONLY when the caller asked for a specific office."),
      providerName: z.string().optional().describe("The provider AS THE CALLER SAID IT (e.g. 'Dr. Wernow') when the caller wants a specific provider."),
      daysAhead: z.number().optional().describe('Provider-specific search window, default 21.'),
    }),
    execute: async (args) => {
      const raw = await tracked('sage_availability', compact({ ...args, callId: metadata?.callId }));
      // S6: day-mismatch admission comes FIRST (rewrites the 'say' directive).
      const { acknowledgeDayMismatch } = await import('../services/toolDirection');
      return acknowledgeDayMismatch(raw, (args as { preferredDate?: string }).preferredDate);
    },
  });

  const sageNewPatientIntakeTool = tool({
    name: 'sage_new_patient_intake',
    description:
      "Register a NEW patient (no existing chart): creates the NextGen chart with a real PCP (defaults to NO PCP when unknown) and opens an insurance-eligibility intake. Returns earliest_bookable_date — insurance verification needs a few business days, and availability/booking enforce it. Call ONLY after collecting full name, DOB, cell phone, sex, PCP (or confirmed unknown), and insurance details INCLUDING asking directly for the member ID on the card (proceed without it only if the caller doesn't have the card — the intake is flagged and staff call back for it). If it reports a duplicate chart, the caller is an EXISTING patient — follow the returned instruction.",
    parameters: z.object({
      firstName: z.string(),
      lastName: z.string(),
      dateOfBirth: z.string().describe('YYYY-MM-DD.'),
      cellPhone: z.string().describe("10+ digits — confirm the caller's number."),
      sex: z.string().describe('F | M | O.'),
      pcpName: z.string().optional().describe("PCP as stated. Omit if unknown — defaults to 'NO PCP'."),
      coverageType: z.string().optional().describe('HMO | PPO | Medicare | Medi-Cal | Medicare Advantage | other | unknown'),
      healthPlan: z.string().optional().describe('e.g. Blue Shield, Kaiser, IEHP, SCAN.'),
      medicalGroup: z.string().optional().describe("For HMO: one quick ask ('Do you happen to know which medical group?'). Nice-to-have — if they don't know, move on; staff determine it during verification."),
      memberId: z.string().optional().describe("HEALTH PLAN member/subscriber ID — the only required ID. ASK for it directly. Omit ONLY if the caller doesn't have their card — the intake is then flagged for staff follow-up."),
      visionPlan: z.string().optional().describe("Separate vision coverage — one quick ask ('Do you also have separate vision coverage, like VSP or EyeMed?'). Plan name is plenty; never press."),
      visionMemberId: z.string().optional().describe('ONLY if the caller volunteers it — do not ask for the vision member ID.'),
      secondaryCoverage: z.string().optional().describe("Secondary/supplemental insurance. For MEDICARE patients, always ask ('Do you have a secondary or supplemental insurance as well?')."),
      insuranceNotes: z.string().optional().describe('Anything else the caller shared about coverage.'),
    }),
    execute: async (args) => {
      const { coverageType, healthPlan, medicalGroup, memberId, visionPlan, visionMemberId, secondaryCoverage, insuranceNotes, ...rest } = args;
      return tracked('sage_new_patient_intake', compact({
        ...compact(rest),
        insurance: compact({
          coverageType, healthPlan, medicalGroup, memberId, visionPlan, visionMemberId, secondaryCoverage,
          notes: insuranceNotes,
        }),
        callId: metadata?.callId,
      }));
    },
  });

  const sageBookTool = tool({
    name: 'sage_book',
    description:
      "Rules-gated booking BY OPTION NUMBER: pass the number of the option the caller chose from the LATEST sage_availability offer, plus confirmedTimeSpoken — the time you read back to them. All slot details resolve server-side, and a slot without a live offer cannot be booked. The server REFUSES the booking when confirmedTimeSpoken doesn't match the option you picked ('confirmed_time_mismatch') — that means you offered a time the system never gave you; nothing was written, so re-run sage_availability with that time and offer only what comes back. Books in NextGen, then CONFIRMS the appointment exists before claiming success. The returned booking_status is the ONLY truth: 'confirmed' = booked (speak the returned 'say' confirmation); anything else means DO NOT tell the patient they are booked (on 'unknown' read the returned patient_script and follow its agent_instruction, which says whether a call-back was recorded — promise one only if it says so (this app passes the booking's attemptRef to sage_handoff itself); on a token error, re-run sage_availability and offer only what it returns).",
    parameters: z.object({
      optionNumber: z.number().describe('The NUMBER of the option the caller chose from the LATEST availability offer: 1 for the first option, 2 for the second. The server resolves the slot AND the verified patient — you never handle IDs.'),
      confirmedTimeSpoken: z.string().describe("REQUIRED. The clock time you READ BACK to the caller and they agreed to, in 24-hour HH:MM ('10:00', '14:30'). Send what you actually said out loud — not the option's time copied from the result. If those two differ the booking is refused, which is exactly what protects a caller who agreed to 10:00 from being booked at 8:10."),
      description: z.string().optional(),
    }),
    execute: async (args) =>
      tracked('sage_book', compact({ ...args, callId: metadata?.callId })),
  });

  // MOVE an appointment in ONE write. Before this existed the only route was
  // cancel-then-book: two confirmations, two writes, and a window where the
  // caller held no appointment at all. An operator hit exactly that live —
  // the agent asked to cancel first and then rebook, which is not what anyone
  // means by "move my appointment". The service has done this atomically all
  // along (reschedule_appointment); azul simply never had the tool.
  const sageRescheduleTool = tool({
    name: 'sage_reschedule',
    description:
      "MOVE an existing appointment to a new time in ONE step. ALWAYS use this instead of cancelling and re-booking — never do those separately for a move. Prerequisites: get_patient_appointments (gives each appointment a NUMBER) and sage_availability (gives each new time an option NUMBER). Confirm BOTH in one sentence before calling ('move your July 30th 1:40 to Tuesday the 5th at 9am — correct?'). The returned reschedule_status is the ONLY truth: 'confirmed' = moved, speak the returned 'say'; 'cancelled_not_rebooked' = the OLD appointment IS GONE and the new one did NOT take — read patient_script VERBATIM and hand off, never claim either outcome; 'failed' = nothing changed, the original is intact, offer other times; 'unknown' = say nothing definite and hand off.",
    parameters: z.object({
      appointmentOrdinal: z.number().describe('The NUMBER of the appointment being moved, from the get_patient_appointments list on THIS call.'),
      optionNumber: z.number().describe('The NUMBER of the option the caller chose from the LATEST sage_availability offer. The server resolves the slot — you never handle IDs.'),
    }),
    execute: async (args) =>
      guardAppointmentOrdinal(metadata?.callId, 'sage_reschedule', args.appointmentOrdinal) ??
      // In flight like a hand-off: the sweep waits for it. A partial result
      // reserves the call's rebook ticket here, at first detection; past the
      // sweep, it is filed here too (same key and payload as the sweep's).
      trackInFlightHandoff(metadata?.callId, (async () => {
        // Latch the caller's speech before the await (teardown may release it).
        await symptomUrgentFor(metadata?.callId, metadata?.callSid, []);
        const result = await tracked('sage_reschedule', compact({ ...args, callId: metadata?.callId }));
        const callId = metadata?.callId;
        if (callId && isPartialReschedule(result)) {
          const meta = callMetadataForDB.get(callId);
          const sid = meta?.twilioCallSid ?? metadata?.callSid;
          const symptomAtDetection = await symptomUrgentFor(callId, sid, []);
          reserveRebook(callId, { name: meta?.callerName, phone: meta?.from ?? metadata?.callerPhone }, sid, symptomAtDetection);
          // Past the sweep, or past the call's lifetime (callIsOver): no later
          // sweep will file the reservation, so it files now and never sits unfiled.
          if (callIsOver(callId)) {
            console.warn('[AZUL-SCHED] SWEEP: call ' + callId + ' left a PARTIAL reschedule after the sweep; filing its rebook ticket');
            await fileRebook(callId);
          }
        }
        return result;
      })()),
  });

  // Writes the real NextGen "Confirmed" checkbox (appointmentConfirmed) — the
  // same flag Phreesia sets at pre-registration and the one staff read off the
  // appointment book. Verified against a live record 2026-07-28; it had been
  // wrongly reported as non-existent because get_appointment_details discards
  // every field it does not explicitly map.
  const sageConfirmAppointmentTool = tool({
    name: 'sage_confirm_appointment',
    description:
      "Mark an appointment CONFIRMED when the caller says they're coming — this ticks the same box the office sees in the appointment book. Prerequisite: get_patient_appointments, so the appointment has a NUMBER. THIS IS A WRITE: only after you have read a specific appointment back to them and they've confirmed attendance. Read the result's `confirmed`: true → speak the returned 'say'; false → read the reason plainly and never claim it was confirmed.",
    parameters: z.object({
      appointmentOrdinal: z.number().describe('The NUMBER of the appointment being confirmed, from the get_patient_appointments list on THIS call.'),
    }),
    execute: async (args) =>
      guardAppointmentOrdinal(metadata?.callId, 'sage_confirm_appointment', args.appointmentOrdinal) ??
      tracked('sage_confirm_appointment', compact({ ...args, callId: metadata?.callId })),
  });

  const sageHandoffTool = tool({
    name: 'sage_handoff',
    description:
      "Create a handoff packet and get routing (queue/team, transfer number, patient script, staff summary). ALWAYS call this before transferring or promising a callback — no transfer without a packet. ALWAYS pass locationName — the office the caller wants or was being scheduled at. The RESULT's ok and next_action decide what happens next. Only when it answers ok: true: 'transfer_to_office' → tell the caller you're connecting them, then call transfer_to_office; 'promise_callback' → promise the callback. If it answers next_action 'ask_caller_to_call_office' (callback_recorded false or 'unconfirmed'), NO call-back is confirmed: promise no call-back, do not transfer, do not call sage_handoff again for it, read its say, which asks the caller to call the office, and follow its voice_app_instruction. An identity_required answer is not that: follow its agent_instruction. Urgent symptoms use handoffReason 'urgent_symptom' with method 'urgent_escalation'.",
    parameters: z.object({
      handoffReason: z.enum([
        'patient_requested_human', 'urgent_symptom', 'no_acceptable_availability',
        'patient_frustrated', 'api_failure', 'booking_status_unknown',
        'insurance_or_authorization_issue', 'surgery_or_post_op_issue',
        'existing_appointment_conflict', 'multiple_patient_matches',
        'patient_identity_uncertain', 'provider_specific_request',
        'diagnostic_or_resource_scheduling', 'queue_transfer_failure',
      ]),
      locationName: z.string().optional().describe("Office the caller wants / was discussing (e.g. 'Encinitas', 'Oceanside'). Pass whenever known — routing picks the office's own queue from it."),
      method: z.enum(['callback', 'cold_transfer', 'urgent_escalation']).optional(),
      patientName: z.string().optional().describe('ONLY when identity could NOT be verified this call (e.g. caller gave a name but verification failed). For a VERIFIED caller, OMIT — the server injects the verified identity itself and re-collecting it from the caller is the loop this system is being hardened against.'),
      patientDob: z.string().optional().describe('ONLY for unverified callers, and only if already given. NEVER re-ask a verified caller for their date of birth at handoff.'),
      patientPhone: z.string().optional().describe('Only if the caller gave a DIFFERENT callback number — their caller ID is attached automatically.'),
      reasonForCall: z.string().optional().describe('ALWAYS write in English, even if the caller speaks another language (forwarded to English-speaking staff). REQUIRED before any handoff — nothing reaches the front desk without it.'),
      /**
       * The model's judgement, not a regex's. Standing instruction: extraction
       * and classification are the LLM's job. The server owns the LADDER built
       * on this answer, never the answer itself.
       */
      schedulableHere: z.enum(['yes', 'no', 'not_established']).optional().describe(
        "Can THIS line finish what the caller needs? 'yes' = booking, rescheduling, cancelling or confirming an appointment. "
        + "'no' = billing, medical records, prescriptions, clinical questions, complaints, anything else. "
        + "'not_established' = they have not said yet. Set this on every handoff.",
      ),
      requestedLocation: z.string().optional(),
      requestedTimeframe: z.string().optional(),
      urgencyScreenResult: z.string().optional().describe('ALWAYS write in English regardless of the caller\'s language.'),
      patientResponse: z.string().optional().describe('ALWAYS write in English regardless of the caller\'s language — summarize/translate what the caller said.'),
    }),
    // Tracked from the request until it has registered or queued what it owes.
    execute: (args) => trackInFlightHandoff(metadata?.callId, (async () => {
      const { patientName, patientDob, patientPhone,
        reasonForCall, requestedLocation, requestedTimeframe,
        urgencyScreenResult, patientResponse, schedulableHere, ...rest } = args;

      // This hand-off's place in the call's order. A slower, older hand-off
      // that answers after a newer one must not register its transfer target.
      const generation = ++handoffGeneration;

      // Each hand-off starts by withdrawing any transfer target an earlier one
      // left on this call: only the latest answer may authorize a transfer, so
      // a later callback-only answer, a refusal or a failure leaves nothing for
      // transfer_to_office to dial. A recorded cold_transfer below registers
      // its own replacement.
      if (metadata?.callId) transferTargets.delete(metadata.callId);

      /**
       * THE HANDOFF LADDER — gather the intent, then offer once.
       *
       * Operator, 2026-08-17: "Before we can pass any call onto the front desk,
       * we gather the information patient, verify the intent, what's the call
       * about... if it's a scheduling situation, that's where the agent needs
       * to say, hey, I can get this done for you and probably a lot quicker
       * than the front desk... But on first iteration, we should at least push
       * back to try to minimize those calls that are moving forward that
       * shouldn't be."
       *
       * Placed BEFORE the identity refusal deliberately: on a call where the
       * intent has not been established there is nothing to hand over, and
       * making the caller produce a date of birth first is the interrogation
       * this line is being hardened against. The identity gate still runs on
       * every handoff that clears the ladder.
       */
      const ladderCallId = metadata?.callId;
      /**
       * NO callId MEANS NO LADDER, NOT AN ENDLESS ONE.
       *
       * The offer is spent by adding the callId to `handoffOfferMade`. Without
       * one there is nowhere to record that it was spent, so
       * `offerAlreadyMade` would be false on every call and a
       * `patient_requested_human` + schedulable handoff would return
       * `offer_first` forever and never transfer — a caller who asked for a
       * person, permanently offered help instead. Fail OPEN: if we cannot
       * track the ladder we do not run it. Caught in review, 2026-08-17.
       */
      /**
       * The key the offer is spent against. callSid is the same fallback the
       * transcript provider and the sweep already use a few lines up — a call
       * always has one of the two.
       *
       * The first fix disabled the WHOLE ladder when callId was missing, which
       * threw away the intent gate as well. That gate is stateless and cannot
       * loop: it refuses only when `reasonForCall` is absent, and the fix for
       * that is the model supplying one. Skipping it meant a handoff reaching
       * the front desk with an empty briefing — the thing the warm transfer
       * exists to prevent. Found on the second review pass, 2026-08-17.
       */
      const ladderKey = ladderCallId ?? metadata?.callSid;
      const verdict = ladderVerdict({
        handoffReason: String((rest as { handoffReason?: string }).handoffReason ?? ''),
        schedulableHere,
        reasonForCall,
        // With no key at all we cannot record that the offer was spent, so we
        // must not make it — that is the only part of the ladder that can loop.
        offerAlreadyMade: ladderKey ? handoffOfferMade.has(ladderKey) : true,
      });
      if (!verdict.allow) {
        // Spend the single offer here, so a second ask cannot be refused even
        // if the model calls with the same arguments.
        if (verdict.code === 'offer_first' && ladderKey) handoffOfferMade.add(ladderKey);
        console.info(`[AZUL-SCHED] handoff ladder: ${verdict.code} for ${ladderKey ?? 'unkeyed call'}`);
        /**
         * THE GATE HAS TO BE MEASURABLE, or this is the same mistake twice.
         *
         * This work was justified by counting refusals in `tool_timeline` —
         * 237 of 455 handoffs were `patient_requested_human`. Returning here
         * without recording an event meant the NEW gate produced no rows at
         * all, so the very measurement that argued for it could not be
         * repeated against it. That is the measurement trap this repo has
         * written up twice already. Caught in review, 2026-08-17.
         */
        const ladderOutcome = { handoffCreated: false, error: verdict.code, say: verdict.say, guidance: verdict.guidance };
        try {
          /**
           * RECORDED UNDER ITS OWN NAME, NOT `sage_handoff`.
           *
           * Writing these as sage_handoff rows made the gate measurable and
           * corrupted two things that read them:
           *
           *   classifyAzulCall takes the FIRST sage_handoff event, so a call
           *   that really did transfer would persist as "Callback created" —
           *   and that string is interpolated into the sweep's tier-3 ticket.
           *
           *   rubric_urgency_routing tests `e.tool === 'sage_handoff'` with no
           *   outcome check, so an urgent call whose handoff was REFUSED and
           *   never happened would score a clean 1.
           *
           * A distinct name keeps the refusal countable without pretending a
           * handoff occurred. Third review pass, 2026-08-17.
           */
          recordAzulToolEvent(
            ladderCallId ?? metadata?.callSid ?? "",
            'sage_handoff_ladder',
            { handoffReason: String((rest as { handoffReason?: string }).handoffReason ?? ''), schedulableHere },
            JSON.stringify(ladderOutcome),
            0,
            { callSid: metadata?.callSid, callLogId: metadata?.callLogId },
          );
        } catch { /* telemetry must never break the call */ }
        return JSON.stringify({ tool: 'sage_handoff', result: ladderOutcome });
      }

      // IDENTITY FOR THE PACKET. The server rejects an anonymous handoff with
      // `identity_required` — 24 refusals between 07-24 and 08-03, every one of
      // them a caller who had asked for a person and got silence instead. The
      // policy, and the catch-22 behind it, is in services/azulToolGuards.
      const verified = verifiedThisCall();
      const { name: effectiveName, dob: effectiveDob } = handoffIdentity({
        verified,
        patientName,
        patientDob,
        attempt: metadata?.callId ? lastIdentityAttempt(metadata.callId) ?? null : null,
      });

      const identityRefusal = checkHandoffIdentity({
        verified,
        name: effectiveName,
        priorRefusals: metadata?.callId ? handoffIdentityRefusals.get(metadata.callId) ?? 0 : 0,
      });
      if (identityRefusal) return refusalJson('sage_handoff', identityRefusal);

      const sentGeneration = ++sentHandoffGeneration;
      // The caller's words, read BEFORE routing is awaited: teardown may
      // release the speech while the service answers.
      const symptomTexts = [
        String((args as { reasonForCall?: unknown }).reasonForCall ?? ''),
        String((args as { patientResponse?: unknown }).patientResponse ?? ''),
      ];
      const symptomBeforeRouting = await symptomUrgentFor(metadata?.callId, metadata?.callSid, symptomTexts);
      const result = await tracked('sage_handoff', compact({
        ...rest,
        patient: compact({
          name: effectiveName,
          dob: effectiveDob,
          phone: patientPhone ?? metadata?.callerPhone,
          // personId injected server-side from the call session (zero-id)
        }),
        callContext: compact({
          reasonForCall, requestedLocation, requestedTimeframe,
          urgencyScreenResult, patientResponse,
          // Server-issued, never a model argument.
          callId: metadata?.callId,
          attemptRef: resolveAttemptRef({
            handoffReason: args.handoffReason,
            remembered: bookingAttemptRef,
          }),
        }),
      }));

      const handoffContext = {
        handoffReason: args.handoffReason,
        ...(typeof (args as { locationName?: unknown }).locationName === 'string' ? { locationName: (args as { locationName: string }).locationName } : {}),
        patient: { name: effectiveName, dob: effectiveDob, phone: patientPhone ?? metadata?.callerPhone },
        callContext: { reasonForCall, patientResponse, requestedLocation },
      };
      // The service wraps every response as {tool, result: {...}} — unwrap
      // the envelope (pilot call 2026-07-22 18:50: parsing the envelope
      // directly made method/transferNumberE164 read as undefined, so the
      // transfer target was never captured and every cold_transfer
      // instantly fell back to the callback apology).
      const answer = unwrapToolAnswer(result);
      const parsed: any = answer ?? {};
      // The office this hand-off is for: the routing answer's locationName,
      // then its queueTeam (its team suffix dropped), then the request's own
      // locationName. Unknown only when none says.
      const requestedOffice = (args as { locationName?: unknown }).locationName;
      const handoffOffice = officeKey(routedLocationName(parsed, requestedOffice));
      // Fail closed: only an ok: true answer with nothing contrary is a
      // recorded hand-off. See azulHandoffOutcome.ts.
      const outcome = classifyHandoffAnswer(answer);
      const urgent = isUrgentHandoff(args, answer);
      // The urgency the ticket itself gets: the filer also files urgent when
      // the caller's words are on the signed-off list, so the key, the
      // obligation and its settlement use that same answer (the on-call page
      // and what the model hears stay on the hand-off's own urgency).
      const symptomUrgent =
        symptomBeforeRouting ||
        (await symptomUrgentFor(metadata?.callId, metadata?.callSid, [handoffContext.callContext.reasonForCall ?? '', handoffContext.callContext.patientResponse ?? '']));
      const filingUrgent = urgent || symptomUrgent;
      // What the model reads. An answer that recorded nothing never carries a
      // transfer number, and gets the voice app's own instruction on top.
      // A hand-off a newer one replaced while it was in flight gives the model
      // nothing to act on: its transfer or promise is no longer the call's.
      // Superseded only by a newer hand-off that reached the service: that one
      // owns the ticket, the on-call page and what the caller hears. A later
      // hand-off refused locally does not take that over; it only withdraws a
      // live transfer (transferWithdrawn), so this one's recorded call-back
      // stands and is promised instead.
      const superseded = sentGeneration !== sentHandoffGeneration;
      const transferWithdrawn = !superseded && generation !== handoffGeneration;
      // The dial needs all three: recorded, routed cold_transfer with a number,
      // AND next_action transfer_to_office. A recorded cold_transfer whose
      // next_action says anything else is contradictory routing and is never
      // dialled (it takes the ticket path below, like a callback).
      const transferAnswer =
        isRecordedOutcome(outcome) &&
        parsed?.method === 'cold_transfer' &&
        parsed?.next_action === 'transfer_to_office' &&
        Boolean(parsed?.transferNumberE164) &&
        // No call id, no target can be registered: never tell the model to transfer.
        Boolean(metadata?.callId);
      const modelResult = superseded
        ? JSON.stringify({ tool: 'sage_handoff', result: supersededHandoffAnswer(urgent) })
        : asksCallerToCallOffice(outcome)
          ? JSON.stringify({ tool: 'sage_handoff', result: modelAnswerForUnrecorded(outcome, answer, urgent) })
          : transferAnswer && transferWithdrawn
            ? JSON.stringify({ tool: 'sage_handoff', result: withdrawnTransferAnswer(answer ?? {}) })
            : isRecordedOutcome(outcome) &&
                (parsed?.method === 'cold_transfer' || parsed?.next_action === 'transfer_to_office') &&
                !transferAnswer
              ? // Recorded, but its routing cannot be dialled (next_action not
                // transfer_to_office, a transfer next_action without cold_transfer,
                // no number, or no call id): no target was registered,
                // so the model is told the call-back, never the transfer.
                JSON.stringify({
                  tool: 'sage_handoff',
                  result: callbackOnlyAnswer(
                    answer ?? {},
                    'The call-back for this hand-off is recorded, but there is no live transfer for it. ' +
                      'Do not announce a transfer and do not call transfer_to_office: promise the call-back.',
                  ),
                })
              : result;

      // Remember an identity refusal so the next identical attempt is stopped
      // here rather than costing the caller another round trip of silence.
      if (parsed?.error === 'identity_required' && metadata?.callId) {
        handoffIdentityRefusals.set(
          metadata.callId,
          (handoffIdentityRefusals.get(metadata.callId) ?? 0) + 1,
        );
      }

      // A not-recorded answer still carries the routing's method and number;
      // the service has said not to transfer, so no target is registered (any
      // earlier one was withdrawn when this hand-off started).
      const handoffCallId = metadata?.callId;
      // Past the call's last sweep, nothing may be left for a sweep to file.
      // Past the call's lifetime too (callIsOver, a stalled sweep's hard cap
      // included): a late answer files now, never only registers.
      const callOver = Boolean(handoffCallId && callIsOver(handoffCallId));
      const registersTarget = Boolean(handoffCallId) && transferAnswer && !transferWithdrawn && !superseded && !callOver;
      if (handoffCallId && registersTarget) {
        // Tier 2: routing says connect the caller live. Capture the target
        // for transfer_to_office (the model never supplies numbers). The
        // tier-3 ticket is NOT filed yet — a successful transfer needs no
        // ticket; transfer_to_office files one if the office doesn't answer.
        // Only the newest hand-off on the call registers it.
        transferTargets.set(handoffCallId, {
          number: String(parsed.transferNumberE164),
          team: parsed.queueTeam ? String(parsed.queueTeam) : null,
          handoff: handoffContext,
          resultRaw: result,
          office: handoffOffice,
        });
        // The newest target's packet replaces any older office's obligation
        // (an urgent one only for the same office).
        promiseTransfer(handoffCallId, { handoff: handoffContext, resultRaw: result, keySuffix: handoffKeySuffix(answer, sentGeneration, filingUrgent, handoffOffice), seq: sentGeneration, urgent: filingUrgent, office: handoffOffice, symptomUrgent });
      } else if (!superseded || filingUrgent) {
        // Tier 3 directly (callback / urgent routing) — fire-and-forget;
        // never delays the live call. A superseded non-urgent hand-off files
        // nothing: the newer one files its own ticket (or transfers). Urgent
        // duty is never superseded, so an urgent one always files its own.
        // This hand-off's own key: never the cached ticket of another one.
        // A transfer answered past the sweep files in place of its obligation, so
        // it takes the obligation's registration-specific key: never the cached
        // ticket of an earlier call-back that shared its callbackId.
        const lateTransfer = callOver && transferAnswer;
        const ticketKey = handoffCallId
          ? handoffTicketKey(handoffCallId, handoffKeySuffix(answer, sentGeneration, filingUrgent, handoffOffice) + (lateTransfer ? `-r${sentGeneration}` : ''))
          : undefined;
        // Tracked work (see CALL LIFETIMES), whether queued or filed directly.
        const file = () => trackWork(handoffCallId, async () => {
          // Queued behind another filing: a routine ticket whose caller has since
          // been connected live is no longer owed. A newer hand-off that was
          // merely sent does not drop it (that request may still fail and
          // leave this recorded call-back with no ticket). Urgent duty always files.
          // The caller's current speech is latched first: words said while this
          // filing waited keep it owed.
          latchHeardSymptom(handoffCallId, metadata?.callSid);
          // The After Hours invariant registers the REQUESTED office with this
          // hand-off's own payload, even when the post reuses another office's
          // reserved payload under a shared call-back key, and even when the
          // routine ticket is no longer owed: a symptom latched later still
          // pages this office at sweep end.
          if (handoffCallId && ticketKey && !callOver) {
            noteAfterHoursCandidate(handoffCallId, { baseKey: ticketKey, handoff: handoffContext, resultRaw: result, failedTransfer: false, office: handoffOffice ?? DEFAULT_QUEUE_LOCATION });
          }
          if (handoffCallId && !filingUrgent && !symptomHeard.has(handoffCallId) && hasAzulTransferAccepted(handoffCallId)) {
            return false;
          }
          // Reserved BEFORE the first post: a post whose response is lost may
          // still have saved the ticket, and a later retry under the same key
          // would then get that first ticket back.
          // Past the sweep there is nothing left to settle, and the per-call maps
          // are gone: a late filing must not recreate them.
          // A replayed key returns its first ticket, for the first post's office.
          // The route is decided here, at the last moment before the post (an
          // After Hours upgrade while this filing waited included), and the
          // key's first payload is reserved under the ROUTED key: an After
          // Hours ticket never takes a location ticket's payload or replay.
          const afterHoursNow =
            handoffContext.handoffReason === 'urgent_symptom' || symptomUrgent || (handoffCallId ? symptomHeard.has(handoffCallId) : false) ||
            // A key whose After Hours post was rejected keeps that route (and so
            // its reserved payload and -fb fallback), whatever this retry says.
            afterHoursWasRejected(handoffCallId, ticketKey);
          const routedKey = ticketKey && afterHoursNow ? afterHoursTicketKey(ticketKey) : ticketKey;
          const own: KeyCovering = { seq: sentGeneration, office: handoffOffice, handoff: handoffContext, resultRaw: result, symptomUrgent: afterHoursNow };
          const covering = handoffCallId && routedKey && !callOver ? coveringFor(handoffCallId, routedKey, own) : own;
          const coveringSeq = covering.seq;
          const route: FilingRoute = {};
          // Past the sweep, through the sweep's own retry and failure report.
          // Past the sweep there is no reconciliation: an After Hours post
          // whose -ah key another office already owns takes its own key.
          const lateKey = handoffCallId && ticketKey && callOver && afterHoursNow ? officeOwnedAfterHoursKey(handoffCallId, ticketKey, handoffOffice) : ticketKey;
          const filed = handoffCallId && lateKey && callOver
            ? await fileTicketWithRetry(handoffCallId, metadata?.callSid, covering.handoff, covering.resultRaw, lateKey, false, filingUrgent, undefined, afterHoursNow || covering.symptomUrgent, route)
            : await boundedFiling((signal) => {
                if (handoffCallId) holdSweepTranscript(handoffCallId);
                return fileLocationQueueTicket(
                covering.handoff,
                covering.resultRaw,
                {
                  callId: metadata?.callId,
                  callSid: metadata?.callSid,
                  ...(ticketKey ? { ticketKey } : {}),
                  afterHours: afterHoursNow,
                  route,
                  signal,
                },
                false,
                // The computed urgency reaches the ticket, so "at least as urgent" is true of the ticket.
                filingUrgent ? 'urgent' : undefined,
              );
              });
          // The post failed, but the ticket may have saved: the sweep retries
          // this exact key, never a different one.
          // One entry per key: a repeat failure under it only counts the attempt.
          // A routine one is not owed once a live transfer connected meanwhile.
          if (!filed) latchHeardSymptom(handoffCallId, metadata?.callSid);
          if (!filed && handoffCallId && ticketKey && !callOver && (filingUrgent || symptomHeard.has(handoffCallId) || !hasAzulTransferAccepted(handoffCallId))) {
            notePendingFiling(handoffCallId, {
              handoff: covering.handoff, resultRaw: covering.resultRaw, dialed: false, keySuffix: '', seq: coveringSeq, urgent: filingUrgent, ticketKey, symptomUrgent: afterHoursNow,
              coversUpTo: isRecordedOutcome(outcome) ? coveringSeq : undefined, office: covering.office,
              ...(route.afterHoursRejected ? { afterHoursRejected: true } : {}),
            });
          }
          // A success under the key settles its pending entry.
          // A success under the routed key settles its pending entry. So does the
          // urgent location fallback after a confirmed After Hours rejection: a
          // rejection is not retryable (it is logged as AFTER_HOURS_REJECTED).
          if (filed && handoffCallId && routedKey && !callOver) settlePendingFiling(handoffCallId, routedKey);
          // Symptoms the caller reported while a routine post was in flight,
          // whether it succeeded or failed: the routine ticket (or its retry,
          // pending under the original key) is not the escalation, so After
          // Hours duty is left pending under <base>-ah for the sweep too.
          if (handoffCallId && ticketKey && !callOver && !afterHoursNow) {
            latchHeardSymptom(handoffCallId, metadata?.callSid);
            if (symptomHeard.has(handoffCallId)) {
              notePendingFiling(handoffCallId, {
                handoff: covering.handoff, resultRaw: covering.resultRaw, dialed: false, keySuffix: '', seq: coveringSeq, urgent: true, ticketKey, symptomUrgent: true,
                coversUpTo: isRecordedOutcome(outcome) ? coveringSeq : undefined, office: covering.office,
              });
            }
          }
          // Once actually filed, it settles the obligations registered before
          // its key's first filing (THE INVARIANT); an urgent obligation only
          // if this ticket is urgent too.
          // Only a hand-off the service recorded settles anything: the ticket
          // of an unrecorded one (a 503, a refusal) carries no routing, so it
          // must not erase an obligation routed to its own office.
          if (filed && handoffCallId && ticketKey && !callOver && isRecordedOutcome(outcome)) {
            settleCoveredObligations(handoffCallId, coveringSeq, filingUrgent, covering.office, isAfterHoursKey(route.filedKey));
          }
          return filed;
        });
        // Past the sweep, filed directly (the call's filing queue is gone with
        // it) and awaited: the caller is gone, and the in-flight tracking then
        // covers the filing, so the transcript snapshot outlives it.
        if (callOver) await file();
        else void (handoffCallId ? enqueueTicket(handoffCallId, file) : file());
      }

      // Urgent escalations additionally dial the on-call human into the
      // conference. The platform's handoff gate requires escalation details
      // with an allowed callerType — set them BEFORE invoking the callback.
      // Urgent duty is never superseded: every urgent hand-off whose live
      // transfer was not registered pages on-call, once per call within the
      // page window.
      // The caller is gone once the call is past its sweep: nobody to page into.
      // Nor once teardown has started the sweep.
      if (urgent && !registersTarget && !callOver && !(metadata?.callId && activeSweeps.has(metadata.callId)) && handoffCallback && metadata?.callId && claimOnCallPage(metadata.callId)) {
        const [first, ...restName] = (patientName ?? '').split(' ');
        escalationDetailsMap.set(metadata.callId, {
          reason: `Urgent symptom during scheduling call: ${urgencyScreenResult ?? reasonForCall ?? args.handoffReason}`,
          callerType: 'patient_urgent_medical',
          patientFirstName: first || undefined,
          patientLastName: restName.join(' ') || undefined,
          patientDob,
          callbackNumber: patientPhone ?? metadata?.callerPhone,
          symptomsSummary: urgencyScreenResult ?? patientResponse,
        });
        let dialFailed = false;
        try {
          await handoffCallback();
        } catch (err) {
          console.error('[AZUL-SCHED] urgent handoff dial failed:', err);
          dialFailed = true;
          onCallPages.delete(metadata.callId); // a later urgent hand-off may try again
        }
        // A newer hand-off that started during the dial owns what the caller
        // hears next; this one must not override it, failed dial or not.
        if (sentGeneration !== sentHandoffGeneration) {
          return JSON.stringify({ tool: 'sage_handoff', result: supersededHandoffAnswer(true) });
        }
        if (dialFailed) {
          // Surface the failed dial to the model instead of implying the
          // on-call human is being connected. The tier-3 urgent ticket was
          // already filed above, so the patient request is not lost. A
          // call-back is promised only if the hand-off was recorded.
          return {
            result: modelResult,
            urgentEscalationDialed: false,
            error: 'urgent_escalation_dial_failed',
            instruction: urgentDialFailedInstruction(outcome),
          };
        }
        // The on-call line was dialled; that is all the code knows. Nothing
        // here may claim a doctor is on the line or that anyone will call.
        if (!isRecordedOutcome(outcome)) {
          return {
            result: modelResult,
            urgentEscalationDialed: true,
            instruction:
              'The on-call line has been dialled into this call. Do not say a doctor is on the line until someone speaks, and do not promise a call-back. ' +
              (outcome === 'identity_refused'
                ? "Follow the result's agent_instruction (verify the caller, then call sage_handoff again). " + URGENT_SAFETY_ADVICE
                : 'Follow voice_app_instruction in the result.'),
          };
        }
      }
      return modelResult;
    })()),
  });

  const transferToOfficeTool = tool({
    name: 'transfer_to_office',
    description:
      `Connect the caller LIVE to the office queue. Use ONLY after sage_handoff answered ok: true with next_action 'transfer_to_office'. ` +
      `BEFORE calling this, say EXACTLY: "${HOLD_LADDER.connecting}" THEN call this. ` +
      'The caller hears silence (never ringing) while the office is dialed for 45 seconds. ' +
      'The system will hand you two scripted cut-ins during that wait, at 15 and 30 seconds — say each one EXACTLY as given, then go quiet. Do not improvise a hold line and do not invent your own. ' +
      'transferred=true → the office answered and the calls are merged; your part is over, say NOTHING more. ' +
      'transferred=false → the 45 seconds are up: say the `say` line you are given, take the message, and wrap up. The callback ticket is filed automatically — never end the call without either a completed transfer or that message.',
    parameters: z.object({}),
    execute: async () => {
      const callId = metadata?.callId;
      // Already connected: a repeat invocation is a no-op, not a second dial.
      // Re-dialling an office that is already merged into this caller's
      // conference times out and files a failure ticket for a call that
      // succeeded — the spurious TRANSFER NOT ANSWERED staff were seeing.
      if (callId && transferredCalls.has(callId)) {
        return { transferred: true };
      }
      /**
       * WE RANG THE FRONT OFFICE FOR CALLS THAT HAD ALREADY ENDED.
       *
       * On CAed3c6b49 the agent called terminate_call at 22:19:01 and then
       * dialled the office THREE more times — 40s, 40s and 41s — finishing at
       * 22:19:29. Real phones rang at the Encinitas front desk for a patient
       * who was no longer on the line, and a staffer picking one up would have
       * heard a briefing for a call that did not exist.
       *
       * `markCallConcluded` is already set by terminate_call and by the
       * deliberate-hangup path, and the SIP recovery logic already reads it for
       * exactly this class of decision. Reuse it rather than inventing a second
       * notion of "this call is over".
       */
      if (callId && getCallConclusion(callId)) {
        console.warn(`[AZUL-SCHED] transfer_to_office refused — call ${callId} already concluded; not ringing the office`);
        return {
          transferred: false,
          error: 'call_already_ended',
          instruction: 'This call has already ended. Do not dial, do not speak, and do not call any further tools.',
        };
      }
      const target = callId ? transferTargets.get(callId) : undefined;
      if (!callId || !target) {
        return {
          transferred: false,
          error: 'no_transfer_packet',
          instruction:
            'No recorded transfer exists for this call. Follow sage_handoff\'s answer: if you have not called it, call it first; ' +
            'promise a call-back only if it answered ok: true with next_action promise_callback; ' +
            'if it answered ask_caller_to_call_office, promise nothing, read its say and ask the caller to call the office.',
        };
      }
      const dial = officeTransferCallbacks.get(callId);
      if (!dial) {
        noteTransferDialed(callId, target);
        return {
          transferred: false,
          error: 'transfer_unavailable',
          instruction: 'Live transfer is not available on this call. Apologize and promise the callback — the office queue is notified automatically when the call ends.',
        };
      }
      /**
       * RECORDED WHEN THE DIAL STARTS, NOT WHEN IT FAILS.
       *
       * This used to be set only in the failure branch below — after the 45
       * second await. The terminal sweep runs the moment the call ends, and
       * the caller hangs up (or the model calls terminate_call) DURING that
       * wait far more often than after it. On CA880f3254: terminate at
       * 20:14:16, dial resolved at 20:14:30. The sweep looked for a failed
       * attempt fourteen seconds before one was recorded, found nothing, and
       * filed nothing — for a patient who had just been promised a callback.
       *
       * Setting it up front makes the record exist for the whole window it
       * could be needed in. The success path deletes it, so "an attempt is on
       * file" means exactly "a dial started and has not been confirmed
       * connected" — which is the condition the sweep actually wants.
       */
      noteTransferDialed(callId, target);
      // THE HOLD IS A SCRIPT NOW, NOT AN IMPROVISATION.
      //
      // Operator, 2026-08-16: "45 seconds total before we give up, like this,
      // one moment while I try to connect you to the office, 15 seconds, still
      // trying, 15 seconds, my last attempt, 15 seconds, I apologize but it
      // seems our staff are attending other calls at the moment, I will have to
      // take a message for a call back."
      //
      // What was here before told the model to "cut in with ONE short, warm
      // reassurance (vary the wording)" every ten seconds from eight seconds
      // in. Two problems. The caller heard the SAME improvised sentence three
      // times anyway — on CAa9a11c3f it was "Still trying the office for you —
      // hang tight", and on CAdd8ab6dd the PCP equivalent was word-for-word
      // identical three times over 49 seconds. And "vary the wording" gives the
      // model licence on a line where nothing should be improvised; today's PCP
      // work is the same lesson, that a policy the model can reinterpret is not
      // a policy.
      //
      // Now: two scheduled cut-ins at 15s and 30s, fixed words, and the
      // giving-up line comes from the failure path below at 45s. The ladder
      // TELLS the caller it is finite — "my last attempt" is the difference
      // between waiting and being strung along.
      const hb = holdingCallbacks.get(callId);
      const sayExactly = (line: string) =>
        `Say EXACTLY this to the caller, in their language, then stop and go quiet: "${line}" ` +
        'Add nothing, ask nothing, and do not rephrase it.';
      /**
       * A SKIPPED BEAT MUST NOT BE A LOST BEAT.
       *
       * These were two one-shot setTimeouts. The holding callback SKIPS when
       * the agent is mid-response — correctly, there is no silence to fill —
       * and a one-shot that lands in that window is gone for good, leaving the
       * caller in silence until the 45s giving-up line. The code this replaced
       * used a repeating interval, so it retried by accident; the rewrite lost
       * that without noticing. Caught in review, 2026-08-17.
       *
       * A 2s tick re-attempts the beat that is due until it actually lands, and
       * never re-speaks one that already did. Cheap, and the ladder stays the
       * ladder: at most one "still trying" and one "last attempt", in order.
       */
      const holdStartedAt = Date.now();
      const spoken = { stillTrying: false, lastAttempt: false, stillTryingAt: 0 };
      const holdTick = hb
        ? setInterval(() => {
            const elapsed = Date.now() - holdStartedAt;
            if (elapsed >= HOLD_LADDER_MS.lastAttempt) {
              /**
               * KEEP THE BEATS APART. A `stillTrying` that only lands at ~28s,
               * because the agent was mid-response until then, would otherwise
               * be followed by "my last attempt" two seconds later and then
               * fifteen seconds of silence — the opposite of the even 15/30/45
               * pacing the ladder exists to give. Sixth review pass, 2026-08-17.
               */
              const tooSoon = spoken.stillTryingAt > 0 && Date.now() - spoken.stillTryingAt < 8_000;
              if (!spoken.lastAttempt && !tooSoon && hb(sayExactly(HOLD_LADDER.lastAttempt)) !== false) {
                spoken.lastAttempt = true;
              }
            } else if (elapsed >= HOLD_LADDER_MS.stillTrying) {
              if (!spoken.stillTrying && hb(sayExactly(HOLD_LADDER.stillTrying)) !== false) {
                spoken.stillTrying = true;
                spoken.stillTryingAt = Date.now();
              }
            }
          }, 2_000)
        : undefined;
      const clearHoldTimers = () => { if (holdTick) clearInterval(holdTick); };
      const startedAt = Date.now();
      // Warm-transfer briefing (ship gate): the staffer hears WHO is calling
      // and WHY before accepting — the patient never repeats themselves.
      let parsedHandoff: any = {};
      try {
        const env = JSON.parse(target.resultRaw);
        parsedHandoff = env?.result ?? env;
      } catch { /* raw text */ }
      const briefing = [
        'This is the Azul Vision scheduling assistant with a live patient transfer.',
        target.handoff.patient.name ? `Caller: ${target.handoff.patient.name}.` : null,
        target.handoff.callContext.reasonForCall ? `Reason: ${target.handoff.callContext.reasonForCall}.` : null,
        parsedHandoff?.staffSummary ? `${String(parsedHandoff.staffSummary).split('\n')[0]}` : null,
      ].filter(Boolean).join(' ');
      try {
        console.log(`[AZUL-SCHED] tier-2 WARM transfer → ${target.team ?? 'office queue'} (${target.number})`);
        const outcome = await dial(target.number, target.team ?? 'office queue', briefing);
        recordAzulToolEvent(callId, 'transfer_to_office', { team: target.team, number: target.number }, JSON.stringify(outcome), Date.now() - startedAt, {
          callSid: metadata?.callSid,
          callLogId: metadata?.callLogId,
        });
        if (outcome.ok) {
          // Mark BEFORE clearing the target: a concurrent invocation that is
          // already past the target lookup must still be barred from filing a
          // failure ticket when its own dial times out.
          markAzulTransferAccepted(callId);
          connectedOffices.set(callId, target.office);
          transferTargets.delete(callId);
          // The attempt was recorded up front so a mid-dial teardown could
          // still find it; a connected transfer is the one case where no
          // callback is owed, so clear it here. The sweep's own
          // `transferred` check is the second line of defence.
          settleOnConnect(callId);
          // Accepted transfer = the promise is KEPT — resolve the console
          // callback so staff don't also call the patient back (Phase 1.5
          // double-callback fix). Fire-and-forget; the live call moves on.
          if (parsedHandoff?.callbackId != null) {
            const callbackId = Number(parsedHandoff.callbackId);
            // Remembered so late conference join/leave events can find the row.
            transferBridgeCallbackIds.set(callId, callbackId);
            // Replay anything the conference reported before we knew the row.
            const buffered = pendingBridgeUpdates.get(callId);
            if (buffered?.length) {
              pendingBridgeUpdates.delete(callId);
              for (const b of buffered) recordAzulTransferBridge(callId, b);
            }
            const how =
              outcome.acceptMethod === 'keypress'
                ? 'keypress'
                : outcome.acceptMethod === 'stay_on_line'
                  ? `stayed on the line (AMD: ${outcome.amdVerdict || 'no verdict'})`
                  : 'accepted';
            void callEyecareTool('sage_resolve_callback', {
              callbackId,
              outcome: 'transferred_live',
              detail: `Accepted by ${target.team ?? 'office queue'} (${target.number}) — ${how}`,
              ...(outcome.acceptMethod ? { acceptMethod: outcome.acceptMethod } : {}),
              ...(outcome.amdVerdict !== undefined ? { amdVerdict: outcome.amdVerdict } : {}),
            }).catch(() => {});
          }
          return { transferred: true };
        }
        throw new Error(outcome.detail || 'no_answer');
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        // A concurrent invocation may have connected the caller while this
        // dial was timing out. The patient is with a human either way, so
        // report success and file nothing — telling staff to call back
        // someone who was already helped is the worse error.
        if (transferredCalls.has(callId)) {
          console.warn(`[AZUL-SCHED] tier-2 transfer errored (${detail}) but call already connected — suppressing failure ticket`);
          // Clear the up-front record too: the patient IS with a human, and a
          // stale attempt would have the sweep file a callback for someone who
          // was already helped — the exact error this branch exists to prevent.
          settleOnConnect(callId);
          return { transferred: true };
        }
        console.warn(`[AZUL-SCHED] tier-2 transfer failed: ${detail} — deferring the ticket to the terminal sweep`);
        // Recorded, NOT filed. A later attempt on this same call may still
        // connect; the sweep decides once, at the end, when it knows. A dial
        // for an older packet finishing late leaves the newest obligation and
        // its target alone (noteTransferDialed checks the packet).
        noteTransferDialed(callId, target);
        if (transferTargets.get(callId) === target) transferTargets.delete(callId);
        return {
          transferred: false,
          error: 'office_no_answer',
          detail,
          say: HOLD_LADDER.givingUp,
          instruction:
            target.handoff.handoffReason === 'patient_requested_human'
              ? `The 45-second attempt is over. Say EXACTLY this first, in the caller's language: "${HOLD_LADDER.givingUp}" ` +
                'THEN, because this caller asked for a person without ever saying what they needed, add in the same breath: ' +
                '"— or if you\'d like, tell me what you need and I may be able to take care of it right now." ' +
                'Then FOLLOW THEIR ANSWER. If they want the callback, confirm it warmly and wrap up — the ticket is filed automatically. ' +
                'If they tell you what they need, handle it normally; you can book, cancel, reschedule and confirm appointments. ' +
                'Ask ONCE. If they decline or repeat that they want a person, take the message and stop offering.'
              : `The 45-second attempt is over. Say EXACTLY this, in the caller's language, then take the message and wrap up warmly: ` +
                `"${HOLD_LADDER.givingUp}" Do not rephrase it and do not promise a specific callback time. ` +
                'The ticket is filed automatically when the call ends — never end the call without it.',
        };
      } finally {
        clearHoldTimers();
      }
    },
  });

  // ── read + cancel tools (identity-gated on the service side) ───────────

  const sageInfoTool = tool({
    name: 'sage_info',
    description:
      "Answer MUNDANE questions from the practice knowledge base: office address, cross streets, hours, phone/fax, services offered, insurance acceptance in general, what to bring. Call this FIRST for any such question — no identity verification needed, and NEVER hand off for these. Speak the returned 'say' text (facts verbatim). If it returns found=false, follow its instruction — do not invent an answer.",
    parameters: z.object({
      question: z.string().describe("The caller's question."),
      locationName: z.string().optional().describe("Office the question is about, if stated (e.g. 'Encinitas')."),
    }),
    execute: async (args) => tracked('sage_info', compact(args)),
  });

  const sageInsuranceCheckTool = tool({
    name: 'sage_insurance_check',
    description:
      "Answer 'do you take my insurance?' from the practice's payer master + authorization rules. Pass the plan (and medical group, if mentioned) AS THE CALLER SAID THEM. Speak the returned 'say' (facts verbatim). NEVER answer coverage questions from memory, never discuss costs/copays, and never say a plan is NOT accepted — unmatched plans get verified by the team.",
    parameters: z.object({
      plan: z.string().describe("The insurance/plan as the caller said it (e.g. 'Blue Shield', 'SCAN', 'Cal Optima')."),
      medicalGroup: z.string().optional().describe("Medical group / IPA if mentioned (e.g. 'Optum', 'Prospect', 'Monarch')."),
    }),
    execute: async (args) => tracked('sage_insurance_check', compact({ ...args, callId: metadata?.callId })),
  });

  const sagePracticeTool = tool({
    name: 'sage_practice',
    description:
      "Answer practice-familiarity questions from the practice's own records — never from memory: who our doctors are ('do you have a retina specialist?'), which days a provider is in which office, what visit types we offer and what they are, office hours and the lunch closure, office address/phone. No identity verification needed. Speak the returned 'say' (facts verbatim). CRITICAL: only offer to SCHEDULE with providers the response marks bookable — for every other doctor, say the scheduling team will CALL THE PATIENT BACK to arrange it, never phrasing it so the caller believes the appointment is already being made (never say a doctor 'isn't available' either).",
    parameters: z.object({
      topic: z.enum(['providers', 'provider_schedule', 'services', 'hours', 'location_info']),
      providerName: z.string().optional().describe("Provider as the caller said it (e.g. 'Dr. Nayer'). Required for provider_schedule."),
      locationName: z.string().optional().describe("Office as the caller said it (e.g. 'Encinitas'), when the question is about one office."),
      serviceWords: z.string().optional().describe("The visit type in the caller's words, when they ask what a service is."),
    }),
    execute: async (args) => tracked('sage_practice', compact(args)),
  });

  const verifyIdentityTool = tool({
    name: 'verify_patient_identity',
    description:
      "Verify a patient's identity using FIRST NAME + LAST NAME + DATE OF BIRTH — those three, nothing else. NEVER ask the caller for phone digits (their number is attached automatically and only breaks ties server-side). The result's note may give the ON-FILE spelling — use it from then on. On success the SYSTEM remembers who this call verified — you never pass IDs afterward. Follow matchSignal's guidance ('verified' = proceed; anything else = do not disclose records).",
    parameters: z.object({
      lastName: z.string().describe("Patient's last name."),
      firstName: z.string().optional().describe("Patient's first name — ALWAYS pass it (enables the caller-ID rescue when a spelled last name was mis-transcribed)."),
      dateOfBirth: z.string().describe('YYYY-MM-DD. Ask year, then month, then day; speak it back.'),
      phoneLast4: z.string().optional().describe('Last 4 digits of the phone number on file.'),
    }),
    execute: async (args) => {
      // Guard the ARGUMENTS before they leave, against the caller's own words.
      // Two things this stops, both from call 817162bf (2026-07-31): a date of
      // birth the model reassembled out of the caller's digits, and a retry
      // that resent a value which had already failed. Neither is detectable
      // downstream — the service only ever sees a name and a date that look
      // perfectly well-formed.
      // Grounding verdict: are these names traceable to the caller or to the
      // record the phone matched? Recorded as a NON-PHI code so the shadow
      // (which never receives names) can flag wrong-patient risk. afb1e688.
      try {
        const grounding = checkIdentityGrounding(
          { firstName: args.firstName, lastName: args.lastName },
          callerSpeech(liveTranscriptFor(metadata?.callId)),
          metadata?.precontext,
        );
        if (grounding.code !== 'grounded') {
          recordAzulToolEvent(
            metadata?.callId ?? metadata?.callSid ?? '',
            'identity_grounding',
            {},
            JSON.stringify({
              decision: grounding.code,
              status: `${grounding.firstNameSource}/${grounding.lastNameSource}`,
            }),
            0,
            { callSid: metadata?.callSid, callLogId: metadata?.callLogId, agentSlug: 'azul-scheduling' },
          );
        }
      } catch { /* telemetry must never block a verification */ }

      const verdict = guardIdentityArgs(metadata?.callId, args, liveTranscriptFor(metadata?.callId));
      if (verdict.blocked) {
        console.warn(
          `[AZUL-SCHED] identity guard blocked verify (${verdict.telemetry.dobConflict ? 'dob-conflict' : 'repeat-attempt'}) on call ${metadata?.callId}`,
        );
        recordAzulToolEvent(
          metadata?.callId ?? metadata?.callSid ?? '',
          'verify_patient_identity',
          compact(args),
          JSON.stringify({ blocked: true, ...verdict.telemetry }),
          0,
          { callSid: metadata?.callSid, callLogId: metadata?.callLogId },
        );
        return JSON.stringify({
          verified: false,
          matchSignal: 'not-sent',
          agent_instruction: verdict.instruction,
        });
      }
      // callId stamps the verified identity on the server's call session —
      // sage_book/sage_new_patient_intake are gated to the person THIS call
      // verified (Phase 2 state machine).
      const raw = await tracked(
        'verify_patient_identity',
        compact({ ...args, inboundPhone: metadata?.callerPhone, callId: metadata?.callId }),
      );
      if (!verdict.note) return raw;
      try {
        return JSON.stringify({ ...JSON.parse(raw), agent_instruction: verdict.note });
      } catch {
        return raw;
      }
    },
  });

  const getPatientAppointmentsTool = tool({
    name: 'get_patient_appointments',
    description:
      "The verified caller's appointments (upcoming + optionally recent past), newest first, each with a derived outcome field AND a NUMBER (ordinal). Refer to appointments by that number in later calls (details, cancel). Runs for the identity THIS CALL verified — no IDs.",
    parameters: z.object({
      includePast: z.boolean().optional().describe('Include past appointments. Default false.'),
    }),
    execute: async (args) => tracked('get_patient_appointments', compact({ ...args, callId: metadata?.callId })),
  });

  const getAppointmentDetailsTool = tool({
    name: 'get_appointment_details',
    description:
      "Full record of one of the caller's appointments, by its NUMBER from the get_patient_appointments list. Use before confirming a cancellation so you can read back exactly what is being cancelled.",
    parameters: z.object({
      appointmentOrdinal: z.number().describe('The appointment NUMBER from the get_patient_appointments list.'),
    }),
    execute: async (args) =>
      guardAppointmentOrdinal(metadata?.callId, 'get_appointment_details', args.appointmentOrdinal) ??
      tracked('get_appointment_details', compact({ ...args, callId: metadata?.callId })),
  });

  const cancelAppointmentTool = tool({
    name: 'cancel_appointment',
    description:
      'CANCEL one of the caller\'s appointments. WRITE OPERATION — only after the patient has explicitly confirmed, out loud, the exact appointment being cancelled. Pass the appointment NUMBER from the list; the cancellation reason resolves server-side from your words.',
    parameters: z.object({
      appointmentOrdinal: z.number().describe('The appointment NUMBER from the get_patient_appointments list.'),
      reasonName: z.string().optional().describe("Reason in plain words, e.g. 'patient cancel'. Defaults to the patient-initiated reason."),
      comment: z.string().optional().describe('Brief note, e.g. "Patient called to cancel".'),
    }),
    execute: async (args) =>
      guardAppointmentOrdinal(metadata?.callId, 'cancel_appointment', args.appointmentOrdinal) ??
      tracked('cancel_appointment', compact({ ...args, callId: metadata?.callId })),
  });

  const lookupLocationTool = tool({
    name: 'lookup_location',
    description:
      'Find Azul Vision clinics by name. Returns canonical name and full address — read these VERBATIM, never paraphrase.',
    parameters: z.object({
      name: z.string().describe('Location name fragment (case-insensitive).'),
    }),
    execute: async (args) => tracked('lookup_location', compact(args)),
  });

  const listLocationsTool = tool({
    name: 'list_locations',
    description:
      "List all schedulable Azul Vision clinics (names + cities). Use for 'what locations do you have'.",
    parameters: z.object({}),
    execute: async () => tracked('list_locations', {}),
  });

  const lookupProviderTool = tool({
    name: 'lookup_provider',
    description:
      'Find providers (clinicians) by name. Returns providerId + resourceId per match. When more than one provider matches, ask the patient to disambiguate.',
    parameters: z.object({
      name: z.string().describe('Provider name fragment (case-insensitive).'),
    }),
    execute: async (args) => tracked('lookup_provider', compact(args)),
  });

  const getProviderLocationsTool = tool({
    name: 'get_provider_locations',
    description:
      "Where a provider generally sees patients (per-location counts of upcoming appointments). Use for 'where does Dr. X work'. Pass the provider's NAME as the caller said it — it resolves server-side.",
    parameters: z.object({
      providerName: z.string().describe("The provider's name as the caller said it (e.g. 'Dr. Wernow')."),
    }),
    execute: async (args) => tracked('get_provider_locations', compact(args)),
  });

  // ── call control ───────────────────────────────────────────────────────

  const terminateCallTool = tool({
    name: 'terminate_call',
    description: `Terminate the call server-side immediately. Use this to actually end the call — do NOT rely solely on verbal goodbye.

USE FOR:
- ghost_call: caller not responding after 2-3 prompts
- robot_call: IVR bleed-through or automated system detected
- spam: spam/telemarketing detected
- max_turns_exceeded: call has gone on too long with no resolution
- caller_declined: the caller explicitly declined verification AND declined a callback — end politely; no ticket is created (their choice is respected)

Always say a brief goodbye phrase BEFORE calling this tool.`,
    parameters: z.object({
      reason: z
        .enum(['ghost_call', 'robot_call', 'spam', 'max_turns_exceeded', 'caller_declined'])
        .describe('Reason for terminating the call'),
    }),
    execute: async (params) => {
      const callId = metadata?.callId || metadata?.callSid || '';
      console.log(`[AZUL-SCHED] terminate_call - reason: ${params.reason}, callId: ${callId}`);
      recordAzulToolEvent(callId, 'terminate_call', { reason: params.reason }, '{}', 0, {
        callSid: metadata?.callSid,
        callLogId: metadata?.callLogId,
      });
      try {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey) {
          return { success: false, error: 'missing_api_key' };
        }
        const response = await fetch(
          `https://api.openai.com/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
          },
        );
        if (response.ok) {
          // Deliberate, successful hangup — SIP recovery must not transfer
          // this finished call; marked only on hangup success.
          markCallConcluded(callId, `terminate_call:${params.reason}`);
          return { success: true, reason: params.reason };
        }
        return { success: false, status: response.status };
      } catch (error) {
        console.error('[AZUL-SCHED] terminate_call error:', error);
        return { success: false, error: String(error) };
      }
    },
  });

  const agent = new RealtimeAgent({
    name: 'Azul Vision Scheduling Assistant',
    // Function form keeps the Pacific-time tail fresh; static prefix first
    // preserves prompt caching (same convention as afterHoursAgent).
    instructions: () => buildAzulSchedulingPrompt(metadata),
    tools: [
      sageDecisionTool,
      sagePatientContextTool,
      sageAvailabilityTool,
      sageBookTool,
      sageRescheduleTool,
      sageConfirmAppointmentTool,
      sageHandoffTool,
      transferToOfficeTool,
      sageNewPatientIntakeTool,
      verifyIdentityTool,
      getPatientAppointmentsTool,
      getAppointmentDetailsTool,
      cancelAppointmentTool,
      lookupLocationTool,
      listLocationsTool,
      lookupProviderTool,
      getProviderLocationsTool,
      sageInfoTool,
      sageInsuranceCheckTool,
      sagePracticeTool,
      terminateCallTool,
    ],
  });

  // Agent-level guardrails (same attachment pattern as noIvrAgent) — the
  // session-wide guardrails apply too; this is defense in depth.
  agent.outputGuardrails = medicalSafetyGuardrails;

  return agent;
}
