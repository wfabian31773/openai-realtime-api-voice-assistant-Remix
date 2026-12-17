import { nameKey, rememberVerifiedIdentity } from '../tools/verifiedIdentity';
import { nameOnTheNumber, verifyPatient } from '../services/patientVerification';
import { asksForRecords, withoutRecordsSubjects } from '../tools/recordsAsk';
import { filedUnderAnotherNameNote, recordNameForTheFiling } from './afterHoursFiledName';
import { FOLLOW_UP_OWED_DESCRIPTION, answeredQuestionResult } from './afterHoursAnsweredQuestion';
import { callerAffirmedThePhoneMatch } from '../tools/greetingAffirmation';
import { dobKey } from '../services/callFactsLedger';
import { recognisedFirstName } from '../services/greetingPersonalisation';
import { joinedAppointments, prepareTicketIdentity, scheduleMatchesIdentity, validatedPatientFor, type TicketLocationSource } from '../tools/ticketIdentity';
import { afterHoursRecordsRequestFor, noteAfterHoursRecordsRequest, recordsRequesterPayload, requesterFromCallerType } from '../services/afterHoursRecordsRequest';
import { readDobQuietly } from '../tools/dobParts';
import { dobTheCallerGave, isoDobToUs } from '../services/afterHoursCallFacts';
import { appointmentReadPolicy } from '../services/appointmentReadPolicy';
import { appointmentAccess, unavailableAppointmentAccess } from '../services/appointmentAccess';
import { RealtimeAgent, tool } from "@openai/agents/realtime";
import { z } from "zod";
import { answeredWithoutFollowup, withToolDirection } from '../services/toolDirection';
import { medicalSafetyGuardrails } from "../guardrails/medicalSafety";
import { 
  scheduleLookupService, 
  PatientScheduleContext 
} from "../services/scheduleLookupService";
// LAZY IMPORT: callerMemoryService and SyncAgentService are loaded dynamically inside 
// agent factory/tool handlers to prevent module initialization errors during agent 
// instantiation (ticketingApiClient validation triggers in production)
import type { CallerMemory } from "../services/callerMemoryService";
import { URGENT_SYMPTOMS, getCurrentDateTimeContext } from "../config/knowledgeBase";
// The three presentations the symptom list above cannot express, because two
// of its entries are conditionals written as prose. See afterHoursTriage.ts.
import { renderTriagePrompt } from "../tools/afterHoursTriage";
import { recordingExecute, recordToolEvent, flushAzulTimeline } from "../services/toolTimeline";
import { keepFieldDescriptions, requireOnTheWire } from "../services/toolFieldDescriptions";
// The queue lanes' "ask once, then file anyway" ruling (operator, 2026-09-04),
// which this lane never reached because it builds create_ticket by hand.
import { decideDobEscape, dobStatusNote, dobEscapeMarker, type DobStatus } from "../tools/dobEscape";
// One retry per call on a ticket-API timeout; keyed on the call SID like every
// other bounded ask in this repo.
import { gateRefusalAgeMs, gateRefusalsSoFar, noteGateRefusal } from "../tools/gateAttempts";
import { missingFieldsFromRefusal, routingFieldFromRefusal, spokenFieldName, spokenMissingFields } from "../services/missingFieldsRefusal";
import { buildCompactLocationReference } from "../config/azulVisionKnowledge";
import { buildNoIvrGrokBody, noIvrPromptShape, ON_CALL_APPOINTMENT_ACTION, SUDDEN_OR_GRADUAL_ASK } from "./noIvrPromptForGrok";
import { getNextBusinessDayContext } from "../utils/timeAware";
import { type TriageOutcome } from "../config/afterHoursTicketing";
import { storage } from "../../server/storage";
import { escalationDetailsMap } from "../services/escalationStore";
import { judgeEscalation, mentionsProcedure } from "../services/afterHoursEscalationGate";
import { matchUrgentCategories, urgentReasonFor, visionTiming } from "../config/urgentSymptomList";
import {
  afterHoursRouteNote,
  appointmentTodayHolds,
  POST_PROCEDURE_REQUEST,
  postOpFlagHolds,
  routeAfterHoursTicket,
  sameDayTimeConflict,
  sameDayTimeConflictNote,
  schedulingHintFor,
  existingAppointmentAction,
} from "../services/afterHoursRouting";
import {
  actOnTheAppointment,
  liveActionFor,
  liveActionDoneAny,
  liveRequestIsHandled,
  mentionsAnotherRequest,
  liveActionHandledWords,
  liveAppointmentActionsAvailable,
  recordLiveAction,
  type LiveActionResult,
  type LiveAppointmentAction,
} from "../services/afterHoursAppointmentActions";
import { callbackNeeded, callerAskedToBeContacted } from "../services/callbackRequested";
import { AFTER_HOURS_DEPARTMENT_ID as AFTER_HOURS_ROUTE_DEPARTMENT_ID, afterHoursReasonById } from "../tools/afterHoursTaxonomy";
import { OPTICAL_DEPARTMENT_ID } from "../tools/opticalTaxonomy";
import { otherReasonFor } from "../tools/otherReason";
import { billingPairFor, isAfterTheFactBillingQuestion, namesAProcedure } from "../tools/queueRouting";
import { nameOrStandIn, STAND_IN_NAME_NOTE } from "../services/standInName";
import {
  decideOnCallIdentityAsk,
  decideRefusedEscalationIdentityAsk,
  refusedIdentityAskSpent,
  hasUsableOnCallDob,
  onCallCallbackNumber,
  type RefusedIdentityField,
} from "../services/onCallIdentityBeforeTransfer";
import {
  LOOKUP_UNSURE_FIX,
  LOOKUP_UNSURE_SAY,
  chartNameParts,
  hasVisitHistory,
  spokenFirstNameAgreesWithChart,
} from "../tools/lookupUnsure";
import { callerSaid, callerUtterances, corroborate } from "../services/symptomCorroboration";
import { escalationCallerLanguage } from "../services/callerLanguage";
import { assessUrgentSymptom } from "../services/urgentSymptomOnLine";
import { markCallConcluded } from "../services/callConclusion";
import { GHOST_CALL_RESTRICTION, ghostCallRefusal, hasCallerTranscript } from "../services/ghostCallProtection";
import { requestSipHangup, type SipGhostHangupMetadata } from "../services/sipGhostHangup";
import { callMetadataForDB } from "../services/callMetadataStore";
import { EMAIL_FIELD_DESCRIPTION, LAST_NAME_FIELD_DESCRIPTION } from "../tools/contactCaptureGuidance";
import { registerAfterHoursFloor, markAfterHoursTicketFiled, reserveAfterHoursTicketFiling } from '../services/afterHoursTeardownFloor';
export { sweepAfterHoursUnfiledCall } from '../services/afterHoursTeardownFloor';

/**
 * AN EMAIL PREFERENCE WITHOUT AN ADDRESS IS A QUESTION, NOT A FAILURE.
 *
 * `CA42f5b35d3924b8a1e5e66c00ee927742`, no-ivr, 2026-09-27 20:48 UTC, 217 s,
 * 14 caller lines. A reschedule request; the caller asked to be reached by
 * email and spelled the address out on the call. The model called
 * `create_ticket` with `preferred_contact: "email"` and no `email` argument.
 * The ticketing app requires `patientEmail` when the contact method is email
 * (its `voice-agent-ticket-service.ts`), refused the POST with HTTP 400, and
 * the refusal reached this handler in the app's own spelling — "Missing
 * required fields" — which nothing here matched. So it fell to the generic
 * branch and the agent said *"I'm experiencing a technical issue on my end
 * right now. I have your information and our team will call you back."* No
 * ticket of any provenance exists for that call.
 *
 * 14-day control, `voice_agent_api_logs`: of the no-ivr POSTs carrying an
 * email preference, 8 were accepted (every one with an address) and 2 were
 * refused for `patientEmail`. Small, and each one is a request lost after a
 * caller has spent three minutes on the phone.
 *
 * THE ASK IS BOUNDED THE WAY THE DATE-OF-BIRTH ASK IS: once per call, keyed on
 * the CallSid through `gateAttempts`, and on the next attempt the request
 * FILES — for a phone callback at the number already on it, with a note for
 * the staffer. A missing email must never hold a request; the callback number
 * is required on every call and the app accepts a phone preference with it.
 * The caller's words never reach the note; the recording has them.
 *
 * THE NOTE SAYS WHAT THE CODE KNOWS AND NO MORE (Codex P2, #335): on the
 * corpus call the caller DID spell the address out, and the model sent no
 * `email` argument anyway. This handler cannot tell "the caller never gave
 * one" from "the model dropped it", so the note says no address reached the
 * TICKET and points the staffer at the recording, rather than claiming the
 * address was absent from the call — a claim that was false on the very call
 * this was written for, and that would have sent a staffer past an address
 * sitting in the recording.
 */
/**
 * v186: the gateAttempts key for the after-hours office-or-surgeon ask, and the
 * batch window inside which a second invocation is the same model response,
 * not a later turn (the records lane's ASK_BATCH_WINDOW_MS, 2 s, measured on
 * #338: siblings 3–1,178 ms apart, the first genuine re-ask at 4,807 ms).
 */
export const ROUTING_ASK_FIELD = 'routing_field';
export const ROUTING_ASK_BATCH_WINDOW_MS = 2_000;

export const EMAIL_ASK_ONCE =
  "Missing required information: email address. The caller asked to be reached by EMAIL " +
  "and no address was sent, so the request cannot be filed that way yet. Ask ONCE, in " +
  "these words: \"What email address should we use? Please spell it out for me, letter " +
  "by letter.\" Read the complete address back and wait for confirmation. Pass the full " +
  "address unchanged, then call create_ticket again with it in the email field. If " +
  "they would rather not, or cannot, call create_ticket again with preferred_contact set " +
  "to \"phone\" — the callback number is already on the request. Nothing has failed: do " +
  "not apologise and do not say there was a problem.";

export const EMAIL_ESCAPE_NOTE =
  "CONTACT PREFERENCE: the caller asked to be reached by EMAIL, but no address reached " +
  "this ticket — filed for a PHONE callback at the number on this ticket. The caller may " +
  "well have given the address on the call; the recording has what they said.";

export function emailEscapeMarker(callSid: string): string {
  return `[EMAIL ESCAPE] create_ticket: asked once and still no email address reached the tool — `
    + `filing for a phone callback instead (${callSid})`;
}

const CONTEXT_LOOKUP_TIMEOUT_MS = 2000;

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  const safePromise = promise.catch((err) => {
    console.error('[withTimeout] Promise rejected after potential timeout:', err);
    return fallback;
  });
  
  return Promise.race([
    safePromise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))
  ]);
}

function phoneLast4(phone?: string): string {
  return phone ? `***${phone.slice(-4)}` : 'unknown';
}

function normalizePhoneNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.startsWith('1') && digits.length === 11 ? digits.slice(1) : digits;
}

/** A phone candidate may normalize a name, but cannot correct its spelling:
 * even a one-character difference can identify another household member. */
function nameMatchesCandidate(supplied: string, onFile: string): boolean {
  const normalize = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();
  const given = normalize(supplied);
  const candidate = normalize(onFile);
  return Boolean(given && candidate && given === candidate);
}

/** Optimal-string-alignment distance: insertions, deletions, substitutions
 * and adjacent transpositions ("Exampel" -> "Example" is 1). */
function nameEditDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/**
 * Wayne's decision on #392 (2026-10-28): the VA-76221 chart-name retry may
 * correct a LIMITED misspelling of the last name (the first name must match
 * exactly, as must the DOB). Conservative: same first
 * letter, names of 5+ letters, distance <= 1 (<= 2 from 9 letters). Short or
 * clearly different surnames never qualify.
 */
export function lastNameCloseToChart(spoken: string, onFile: string): boolean {
  const norm = (n: string) => n.trim().toLowerCase().replace(/[^a-z]/g, '');
  const a = norm(spoken);
  const b = norm(onFile);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter < 5 || a[0] !== b[0]) return false;
  return nameEditDistance(a, b) <= (shorter >= 9 ? 2 : 1);
}

function callbackMismatchStaffNote(callbackNumber: string, callerId?: string): string | null {
  if (!callerId) return null;
  const callbackDigits = normalizePhoneNumber(callbackNumber);
  const callerIdDigits = normalizePhoneNumber(callerId);
  if (callbackDigits.length !== 10 || callerIdDigits.length !== 10 || callbackDigits === callerIdDigits) {
    return null;
  }
  return `CALLBACK NUMBER MISMATCH — caller ID: +1${callerIdDigits}; caller-provided callback: +1${callbackDigits}.`;
}

export type NoIvrAgentVariant = 'production' | 'development';

export interface NoIvrAgentMetadata extends SipGhostHangupMetadata {
  callId: string;
  callSid?: string;
  callerPhone?: string;
  dialedNumber?: string;
  callLogId?: string; // Database call log ID for patient context updates
  variant?: NoIvrAgentVariant; // Production or development variant
  /** Caller-ID pre-context from the full person base (sage_precontext): who
   *  this number likely belongs to. A candidate until the caller supplies
   *  exact names (ignoring case/whitespace) and a matching DOB; then lookup_schedule uses its canonical name. */
  precontext?: import('./azulSchedulingAgent').AzulPrecontext;
  /** Live transcript up to the moment of filing — lets the ticketing app generate its staff-facing summary at creation instead of waiting for post-call enrichment. */
  getTranscript?: () => string;
  /** Set by the Grok runtime (voiceRuntime.ts) and by nothing else. Picks the
   *  prompt body written for that pipeline — see noIvrPromptForGrok.ts. */
  pipeline?: 'runtime';
}

// Operator mandate 2026-07-25: department-by-call-content, urgents-only in
// the After Hours queue. This agent (the PRODUCTION after-hours line) has
// always submitted through /api/voice-agent/submit-ticket, where the
// ticketing app's own router decides the department — but it never forwarded
// the triage category it collects, leaving routing to keyword guessing. A
// "Request Type:" header pins the unambiguous cases so the app's PRIORITY-1
// database lookup wins. Labels must match the afterHoursAgent map exactly.
/**
 * A REFUSED ESCALATION FILES THE TICKET.
 *
 * Operator, 2026-09-29: "fix the no-ivr refused escalation so it files a
 * ticket." The corpus is CA05daa62fd6c7156a322ea4810d590923 (00:09 UTC that
 * morning, 417 seconds, 26 caller lines): escalate_to_human was refused twice
 * by the gate in under 3 ms, the agent then said TWICE that it would connect
 * the caller with the on-call team, create_ticket never ran, and the call
 * ended on terminate_call with no ticket of any provenance. Over the fourteen
 * days before it, 9 after-hours calls had an escalation refused and 3 of them
 * left no ticket — every one of the 3 spoke a promise to connect and never
 * called create_ticket. The refusal's directive already SAID "call
 * create_ticket now"; a directive is a sentence the model may obey. So the
 * refusal now files the ticket itself, from the escalation's own arguments
 * plus caller ID, and its result tells the model what has ALREADY happened
 * and what to say — never a transfer it cannot make.
 *
 * WHAT IT FILES: the reason the model gave (with symptoms and provider lines
 * where it gave them), the name and date of birth if collected, the callback
 * number or the caller ID, and a note in additionalDetails saying the
 * escalation was asked for and not sanctioned. Never at the head of
 * reasonForCalling: the `Request Type:` header rule (operator, 2026-07-25).
 * On `symptoms_not_stated_by_caller` the reason is NOT the model's — that
 * arm exists because the model wrote symptoms the caller never said, and
 * the on-call provider acts on what is written — so the ticket says the
 * claims were uncorroborated and points a staffer at the recording.
 *
 * WHAT IT DOES NOT DO: it does not make the escalation succeed (the three
 * cases are the operator's, unchanged), it does not page anybody, and it
 * does not open a second ticket beside one the model already filed —
 * submitSimplifiedTicket sends `idempotencyKey: call-<sid>`, so a call that
 * already holds a ticket gets that ticket's number back. A later
 * create_ticket on the same call returns the same cached ticket; the
 * post-call sync then carries the whole transcript onto it, so nothing the
 * caller says afterwards is lost to the team.
 *
 * WHAT IT SAYS: the spoken line carries no promise of a connection and names
 * where the callback goes — the number they gave, this number, or a question
 * for one when neither is known (a withheld caller ID arrives as a WORD, the
 * v40 lesson, so "known" means ten digits and not a truthy string).
 */
export type RefusedEscalationCode =
  | 'communication_failure'
  | 'administrative_request'
  | 'symptoms_not_stated_by_caller'
  | 'post_op_medication'
  | 'provider_not_stated_by_caller'
  | 'records_request'
  | 'triage_first'
  | 'triage_no_emergency'
  | FunnelRefusalCode;

/**
 * v284 (operator ruling 2026-11-30, gate options a to f): the four refusals
 * that funnel the caller with ONE question. Each files an URGENT ticket for
 * the After Hours team at once, as post_op_medication does, and the agent asks
 * the gate's one question; the caller's answer is the bounded second pass
 * (noteFunnelRefusal / takeFunnelSecondPass).
 */
export type FunnelRefusalCode = 'floaters_only' | 'blood_only' | 'post_op_minor_symptom' | 'symptom_not_severe';

export const FUNNEL_REFUSAL_CODES: ReadonlySet<string> = new Set<FunnelRefusalCode>([
  'floaters_only',
  'blood_only',
  'post_op_minor_symptom',
  'symptom_not_severe',
]);

export function isFunnelRefusal(code: string): code is FunnelRefusalCode {
  return FUNNEL_REFUSAL_CODES.has(code);
}

/**
 * v314 (Wayne, 2026-12-10): the refusals that hand the agent ONE question and
 * the caller ONE second pass. The four funnel codes, plus
 * `symptoms_not_stated_by_caller`: a caller who has not described the symptom
 * clearly is asked one simple, open question before the on-call is refused
 * (VA-95541, VA-95557). Unlike the funnel codes it does not file URGENT at
 * the refusal: what was written is the agent's, not the caller's.
 */
export function asksOneQuestion(code: string): code is FunnelRefusalCode | 'symptoms_not_stated_by_caller' {
  return isFunnelRefusal(code) || code === 'symptoms_not_stated_by_caller';
}

/**
 * v300: calls whose cancel or confirm create_ticket was sent back once to the
 * on-call tool (the agent had a verified record and had not tried it). A
 * second attempt files. Bounded.
 */
const LIVE_ACTION_NUDGED = new Set<string>();
const LIVE_ACTION_NUDGED_CAP = 5000;

/** What the agent hears back from cancel_appointment / confirm_appointment. */
export function liveActionReply(result: LiveActionResult): Record<string, unknown> {
  const verb = result.action === 'cancel' ? 'cancelled' : 'confirmed';
  if (result.ok) {
    const when = [result.isoDate, result.startTimes.length ? `at ${result.startTimes.join(' and ')}` : '']
      .filter(Boolean).join(' ');
    return {
      success: true,
      status: verb,
      appointment: { isoDate: result.isoDate, startTimes: result.startTimes },
      agent_instruction:
        `Done in the schedule: the appointment on ${when} is ${verb}` +
        (result.already ? ' (it already was).' : '.') +
        ` Tell the caller it is ${verb}. No ticket is needed: do NOT call create_ticket for this, and do not say ` +
        'it was logged, noted, submitted or passed along. Ask if they need anything else; if not, call ' +
        'record_answered_question with follow_up_owed false.',
    };
  }
  if (result.reason === 'caller_not_verified') {
    return {
      success: false,
      status: 'not_done',
      reason: result.reason,
      agent_instruction:
        'Nothing was changed. The caller is not verified on this call. Confirm their full name and date of birth ' +
        'with lookup_schedule, then try again. If they cannot be verified, file it with create_ticket.',
    };
  }
  if (result.reason === 'time_unclear' && result.readBackTime) {
    return {
      success: false,
      status: 'not_done',
      reason: result.reason,
      agent_instruction:
        `Nothing was changed. The time given could not be matched to the appointment. Read the appointment's own time back ` +
        `to the caller: ${result.readBackDate ? `${result.readBackDate} at ` : ''}${result.readBackTime}. Only if they say yes to that exact date and time, call ${result.action}_appointment again ` +
        `with ${result.readBackDate ? `appointment_date "${result.readBackDate}", ` : ''}appointment_time "${result.readBackTime}" and caller_said_yes true. If they do not, or you cannot, file it with ` +
        `create_ticket (request_category ${result.action}_appointment). Never say it was ${verb} before the tool says so.`,
    };
  }
  return {
    success: false,
    status: 'not_done',
    reason: result.reason,
    agent_instruction:
      `The schedule change could not be confirmed. Never say the appointment was ${verb}. File it with create_ticket ` +
      `(request_category ${result.action}_appointment) so the scheduling team can check it and finish it, and only after ` +
      'create_ticket succeeds tell the caller their request was sent to the scheduling team.',
  };
}

/**
 * Wayne 2026-12-06: a refused escalation whose reason or summary names
 * anything on the urgent list (src/config/urgentSymptomList.ts) files URGENT
 * to After Hours, whatever the refusal code. VA-94251 was sent only a
 * classifier hint and the server's keywords filed it as scheduling; the
 * explicit department, priority and type-34 pair win over those. Never 159:
 * this goes through submit-ticket, which refuses a hinted 159 by agreement.
 * A vision change told as gradual, with nothing else listed, is not forced
 * urgent (over time with an appointment ask is routine). Null: file as before.
 */
export function urgentRefusalFiling(text: string): {
  departmentId: number;
  priority: 'urgent';
  suggestedRequestTypeId: 34;
  suggestedRequestReasonId: number;
  suggestedRequestReason: string | undefined;
  suggestedUrgent: true;
} | null {
  const gradual = visionTiming(text) === 'gradual';
  const listed = matchUrgentCategories(text, { procedureContext: mentionsProcedure(text) }).filter(
    (m) => !(gradual && m.categoryId === 'sudden_vision_loss_or_drop'),
  );
  if (listed.length === 0) return null;
  const pair = urgentReasonFor(listed);
  return {
    departmentId: AFTER_HOURS_ROUTE_DEPARTMENT_ID,
    priority: 'urgent',
    suggestedRequestTypeId: pair.requestTypeId,
    suggestedRequestReasonId: pair.requestReasonId,
    // Undefined still overwrites a stale name from the classifier hint.
    suggestedRequestReason: afterHoursReasonById(pair.requestReasonId)?.requestReason,
    suggestedUrgent: true,
  };
}

export const REFUSED_ESCALATION_WHY: Record<RefusedEscalationCode, string> = {
  communication_failure:
    'not being able to collect a detail is not an emergency, and this line does not transfer for it',
  administrative_request:
    'this is a routine request however urgently the caller phrased it, and this line transfers only for ' +
    'an eye emergency or a clinician calling about a patient',
  symptoms_not_stated_by_caller:
    'the caller did not describe the symptoms you wrote, and the on-call provider acts on what you write',
  post_op_medication:
    'a post-operative medication or prescription problem with no new symptom is filed URGENT for the After ' +
    'Hours team rather than transferred (operator ruling 2026-10-02)',
  provider_not_stated_by_caller:
    'the caller has not said they are a doctor, a nurse, or calling from a doctor\'s office, hospital, ER, ' +
    'lab or clinic, and this line transfers a provider call only when the caller says so (operator rulings ' +
    '2026-10-19 and 2026-10-21)',
  records_request:
    'a medical records request is never a transfer on this line, whoever is asking (operator ruling 2026-11-09)',
  floaters_only:
    'floaters on their own, with no flashes, curtain, shadow or loss of vision, are filed URGENT for the After ' +
    'Hours team rather than transferred (operator ruling 2026-11-30)',
  blood_only:
    'blood or a red spot on the eye with no injury, pain or change in vision is filed URGENT for the After ' +
    'Hours team rather than transferred (operator ruling 2026-11-30)',
  post_op_minor_symptom:
    'after surgery this line transfers for new pain, a change in vision or discharge; a minor symptom on its ' +
    'own is filed URGENT for the After Hours team (operator ruling 2026-11-30)',
  symptom_not_severe:
    'a symptom the caller has not called severe or sudden is filed URGENT for the After Hours team rather ' +
    'than transferred (operator ruling 2026-11-30)',
  triage_first:
    'the caller has not yet said, in their own words, that this is an emergency; ask the triage questions ' +
    'before the on-call doctor is paged (Wayne, 2026-12-12)',
  triage_no_emergency:
    'after the triage questions the caller described no emergency in their own words, so it is filed URGENT ' +
    'for the After Hours team rather than transferred (Wayne, 2026-12-12)',
};

/**
 * v284: THE ONE QUESTION, AND ONE SECOND PASS PER CALL.
 *
 * A funnel refusal hands the agent one question. When the caller answers it
 * and the agent escalates again, the gate is told the caller was asked
 * (`callerWasAsked`), so the model's relay of a "yes" is trusted on that one
 * call. It is earned only when the caller has SPOKEN since the refusal (the
 * caller-speech ledger grew), and it is spent once: a third escalation is
 * judged as the first one was. Keyed on the call id; counts only, no words.
 */
interface FunnelState {
  utterancesAtRefusal: number;
  lastUtteranceAtRefusal: string | undefined;
  spent: boolean;
  /** Which refusal's question this pass answers (v313). */
  askedFor?: string;
  /** v313: the severity question after the open symptoms question, once. */
  chained?: boolean;
}
const funnelStateByCall = new Map<string, FunnelState>();
const FUNNEL_STATE_CAP = 500;

export function noteFunnelRefusal(callId: string, utterances: readonly string[], code?: string): void {
  if (!callId) return;
  const prior = funnelStateByCall.get(callId);
  // v313 (VA-95557): the open symptoms question answered, the pass spent, and
  // the gate now asks how bad it is: that question gets its own pass, once.
  if (
    prior &&
    prior.spent &&
    !prior.chained &&
    prior.askedFor === 'symptoms_not_stated_by_caller' &&
    code !== undefined &&
    code !== 'symptoms_not_stated_by_caller'
  ) {
    funnelStateByCall.set(callId, {
      utterancesAtRefusal: utterances.length,
      lastUtteranceAtRefusal: utterances[utterances.length - 1],
      spent: false,
      askedFor: code,
      chained: true,
    });
    return;
  }
  // The first refusal sets the mark; a refusal ON the second pass keeps it spent.
  if (prior) return;
  if (funnelStateByCall.size >= FUNNEL_STATE_CAP) {
    const oldest = funnelStateByCall.keys().next().value;
    if (oldest !== undefined) funnelStateByCall.delete(oldest);
  }
  funnelStateByCall.set(callId, {
    utterancesAtRefusal: utterances.length,
    lastUtteranceAtRefusal: utterances[utterances.length - 1],
    spent: false,
    ...(code ? { askedFor: code } : {}),
  });
}

/** v313: which refusal's question the current pass answers. */
export function funnelAskedFor(callId: string): string | undefined {
  return callId ? funnelStateByCall.get(callId)?.askedFor : undefined;
}

/**
 * True, once per call, when a funnel refusal came before and the caller has
 * spoken since. Spends the pass when it answers true.
 */
export function takeFunnelSecondPass(callId: string, utterances: readonly string[]): boolean {
  const state = callId ? funnelStateByCall.get(callId) : undefined;
  if (!state || state.spent) return false;
  const spokeSince =
    utterances.length > state.utterancesAtRefusal ||
    // The ledger is capped; at the cap a new line shows as a new last line.
    (utterances.length > 0 &&
      utterances.length === state.utterancesAtRefusal &&
      utterances[utterances.length - 1] !== state.lastUtteranceAtRefusal &&
      utterances.length >= 400);
  if (!spokeSince) return false;
  state.spent = true;
  return true;
}

/**
 * A second pass the gate SANCTIONED but the identity ask paused (VA-76222)
 * is handed back, so the escalation that follows the name and date of birth
 * is judged as the second pass it is, not refused as a first one.
 */
export function returnFunnelSecondPass(callId: string): void {
  const state = callId ? funnelStateByCall.get(callId) : undefined;
  if (state) state.spent = false;
}

export function funnelSecondPassSpent(callId: string): boolean {
  return Boolean(callId && funnelStateByCall.get(callId)?.spent);
}

/** Test seam. */
export function resetFunnelStateForTests(): void {
  funnelStateByCall.clear();
}

/**
 * v284 ER RULE (operator, 2026-12-01): "For truly severe eye pain, ring the
 * on-call doctor AND tell the caller to go to the ER if it gets worse." Read
 * from the CALLER's own words (corroboration), never the model's paraphrase:
 * the caller said it was severe or sudden, and the caller mentioned pain.
 * Returns the instruction added to the sanctioned result, or null. Ringing
 * the on-call provider does not change either way.
 */
const CALLER_PAIN = /\b(?:pain|painful|hurt|hurts|hurting|ache|aches|aching|sore|dolor|doler|duele|duelen)\b/;

export function erAdvisoryFor(
  corroboration: { haveSpeech?: boolean; severityStated?: boolean } | undefined,
  callerWords: string,
): string | null {
  if (!corroboration?.haveSpeech || !corroboration.severityStated) return null;
  const words = (callerWords ?? '').toLowerCase().replace(/[’‘]/g, "'");
  // "no pain", "not painful", "doesn't hurt", "sin dolor" are not pain.
  const withoutDenied = words.replace(
    /(?:\b(?:no|not|without|sin)|n't)\s+(?:[a-z']+\s+){0,2}?(?:pain|painful|hurt|hurts|hurting|ache|aches|aching|sore|dolor|doler|duele|duelen)\b/g,
    ' ',
  );
  if (!CALLER_PAIN.test(withoutDenied)) return null;
  return (
    'The caller described severe or sudden eye pain. In the caller\'s language, tell them the on-call ' +
    'doctor is being reached now, and that if it gets worse while they wait for the callback they should ' +
    'go to the nearest emergency room, and call 911 for a life-threatening emergency.'
  );
}

/** The ER advice when the on-call dial did not connect: no claim the doctor is being reached. */
export const ER_ADVICE_AFTER_A_FAILED_HANDOFF =
  'The caller described severe or sudden eye pain: also tell them, in their language, that if it gets worse ' +
  'while they wait for the callback they should go to the nearest emergency room, and call 911 for a ' +
  'life-threatening emergency.';

/**
 * v190: who is asking for records, as create_ticket's `records_requester`
 * offers it to the model, mapped to the records lane's requester types.
 */
export const RECORDS_REQUESTER_TYPES = {
  patient: 'patient',
  family_or_representative: 'personal_representative',
  provider_office: 'provider',
  health_plan: 'health_plan',
  attorney: 'legal',
  other: 'other',
} as const;

/**
 * v190: the escalation result for a records request. Nothing is filed here,
 * unlike every other refusal (v80): the caller is still on the line and the
 * request needs the PATIENT's details, which the agent collects next and files
 * with create_ticket. A caller who hangs up first is filed by the teardown
 * floor, to Medical Records, with the requester noted below.
 */
export function recordsRequestEscalationResult(directive: string): {
  success: false;
  refused: 'records_request';
  ticket_filed: false;
  message: string;
} {
  return {
    success: false,
    refused: 'records_request',
    ticket_filed: false,
    message:
      `Escalation is not available: ${REFUSED_ESCALATION_WHY.records_request}. Nothing has been filed yet. ` +
      'Do NOT say you will connect, transfer or put anyone through, and do NOT say there is a technical issue. ' +
      directive,
  };
}

export const REFUSED_ESCALATION_LINE = {
  gave:
    "I'm not able to put you through to the on-call team for this, but I've logged your message and " +
    'our team will call you back at the number you gave me.',
  callerId:
    "I'm not able to put you through to the on-call team for this, but I've logged your message and " +
    'our team will call you back at this number.',
  none:
    "I'm not able to put you through to the on-call team for this, but I've logged your message. " +
    'What is the best number to reach you on?',
} as const;

/**
 * Wayne 2026-12-12 (card "Follow-up ticket, not urgent", VA-97207): when the
 * on-call doctor answered, the record ticket is the staff follow-up, not an
 * emergency. Over the 30 days to 2026-12-12, 21 such tickets were filed, all
 * urgent; in about 7 staff booked the visit the doctor wanted, about 7 were
 * already handled, the rest could not reach the caller or had too little.
 * What the doctor said is on the call recording after the transfer (our
 * transcript stops at the handoff) and sometimes in NextGen; since the
 * dictation step (onCall/providerDictation.ts) the doctor can also speak a
 * summary after the patient hangs up, added under PROVIDER SUMMARY.
 */
export const ON_CALL_FOLLOW_UP_PRIORITY = 'high' as const;
export const ON_CALL_FOLLOW_UP_LINE =
  'ON-CALL FOLLOW-UP, NOT AN EMERGENCY: the on-call doctor answered and spoke with the caller. Read the ' +
  'PROVIDER SUMMARY in the call transcript (the doctor may add it after the patient hangs up), or the call ' +
  'recording or NextGen note if there is none, and book any visit or callback the doctor asked for. ' +
  'If nothing was asked for, resolve it.';

export function refusedEscalationNote(code: RefusedEscalationCode): string {
  if (code === 'triage_no_emergency') {
    return (
      `ESCALATION REQUESTED, NOT SANCTIONED (${code}): the agent asked the triage questions (what is happening, ` +
      'when it started, how much they can see) and the caller described no emergency in their own words. ' +
      'Filed URGENT for the After Hours team. Read the recording for their answers.'
    );
  }
  if (isFunnelRefusal(code)) {
    return (
      `ESCALATION REQUESTED, NOT SANCTIONED (${code}): the caller asked for the on-call team. ` +
      `${REFUSED_ESCALATION_WHY[code]}. Filed URGENT for the After Hours team automatically at the refusal; ` +
      'the agent asked the caller one follow-up question. Read the recording for their answer.'
    );
  }
  return (
    `ESCALATION REQUESTED, NOT SANCTIONED (${code}): the caller asked for the on-call team. ` +
    'This line transfers only for an eye emergency or a clinician calling about a patient. ' +
    'Filed automatically at the refusal so the request is not lost.'
  );
}

/** Ten digits or nothing — "anonymous" is a word, not a number (v40). */
export function knownNumber(value: string | undefined): boolean {
  return (value ?? '').replace(/\D/g, '').length >= 10;
}

/** What the agent says before asking: no promise of a connection, and nothing filed yet. */
export const REFUSED_ESCALATION_TAKE_A_MESSAGE =
  "I'm not able to put you through to the on-call team for this, but I can take a message for the team.";

/** One field per question, the format inside the question (RULE ZERO 2b). */
export const REFUSED_IDENTITY_QUESTION: Record<RefusedIdentityField, string> = {
  name: "What is the patient's first and last name?",
  dob: "And the patient's date of birth, starting with the month, then the day, then the year?",
};

/**
 * The first refusal on an administrative request or an unstated provider
 * files NOTHING and asks who the request is about (2026-11-16, see
 * decideRefusedEscalationIdentityAsk). The next escalate_to_human files it.
 * `message` is the model channel; the quoted sentences are what gets spoken.
 */
export function refusedEscalationIdentityAsk(args: {
  code: RefusedEscalationCode;
  missing: RefusedIdentityField[];
}): {
  success: false;
  refused: RefusedEscalationCode;
  need_identity: true;
  ticket_filed: false;
  message: string;
} {
  const { code, missing } = args;
  const facilityFirst =
    code === 'provider_not_stated_by_caller'
      ? ' FIRST ask ONE question: "Are you calling from a doctor\'s office, a hospital, a clinic or a ' +
        'laboratory, and which one?" If they name one (a laboratory reporting results counts), call ' +
        'escalate_to_human once more with what they told you and ask nothing else. Asking for a doctor by ' +
        'name, or for an operator, does not make someone a provider. Otherwise:'
      : '';
  const questions = missing.map((f) => `"${REFUSED_IDENTITY_QUESTION[f]}"`).join(', then ');
  return {
    success: false,
    refused: code,
    need_identity: true,
    ticket_filed: false,
    message:
      `Escalation is not available: ${REFUSED_ESCALATION_WHY[code]}. NOTHING has been filed yet. ` +
      'Do NOT say you will connect, transfer or put anyone through, and do NOT say the message is logged.' +
      facilityFirst +
      ` Say: "${REFUSED_ESCALATION_TAKE_A_MESSAGE}" Then ask ${questions}, ONE question at a time, ` +
      'waiting for each answer (say "your" for "the patient\'s" if the caller is the patient). Then call ' +
      'escalate_to_human again with the same reason and their answers in patient_first_name, ' +
      'patient_last_name and patient_dob; that call files the message. If they cannot or will not give ' +
      'them, call it again with details_declined true. Do NOT call create_ticket for this request. ' +
      'Never say this instruction aloud.',
  };
}

export type RefusedEscalationFiling =
  | { ok: true; ticketNumber?: string }
  | { ok: false; error?: string };

/**
 * The tool result for a refused escalation. `message` is this agent's
 * model-facing channel (its quoted sentences are what gets spoken — see
 * noIvrFalseFailure.test.ts's control), so it carries the instruction, the
 * line to say, and never a promise of a connection.
 */
export function refusedEscalationResult(args: {
  code: RefusedEscalationCode;
  filed: RefusedEscalationFiling;
  number: 'gave' | 'callerId' | 'none';
  /** The identity ask (v244) already asked this caller the facility question. */
  facilityAsked?: boolean;
  /** v284: the gate's directive, carrying the ONE question a funnel refusal asks. */
  directive?: string;
  /** v284: the caller has already had the funnel's one second pass on this call. */
  secondPassSpent?: boolean;
}): {
  success: false;
  refused: RefusedEscalationCode;
  ticket_filed: boolean;
  ticketNumber?: string;
  message: string;
} {
  const { code, filed, number, facilityAsked, directive, secondPassSpent } = args;
  const why = REFUSED_ESCALATION_WHY[code];
  const noPromise =
    'Do NOT say you will connect, transfer or put anyone through — no transfer is happening.';
  if (asksOneQuestion(code)) {
    return funnelRefusalResult({ code, filed, number, why, noPromise, directive, secondPassSpent });
  }
  // v313: symptoms_not_stated_by_caller takes the one-question path above.
  const onceMore =
    code === 'post_op_medication'
        ? ' If the caller then describes a NEW SYMPTOM in their own words — pain, a change in vision, ' +
          'redness, swelling, discharge — that is post-surgical trouble and you may call ' +
          'escalate_to_human once more with the symptom as they said it.'
        : code === 'provider_not_stated_by_caller' && facilityAsked
          ? ' The facility question has already been asked; do not ask it again. If the caller now ' +
            'says they are calling from a doctor\'s office, a hospital, a clinic or a laboratory, call ' +
            'escalate_to_human once more with what they told you.'
        : code === 'provider_not_stated_by_caller'
          ? ' BEFORE you say that line, ask ONE question: "Are you calling from a doctor\'s office, a ' +
            'hospital, a clinic or a laboratory, and which one?" If they name one — a laboratory reporting ' +
            'results counts — do not say the line: call ' +
            'escalate_to_human once more with what they told you. Asking for a doctor by name, or for an ' +
            'operator, does not make someone a provider.'
          : '';
  if (filed.ok) {
    const ticket = filed.ticketNumber ? ` (${filed.ticketNumber})` : '';
    const afterLine =
      number === 'none'
        ? ' When they give a number, read it back one digit at a time; it reaches the team with ' +
          "this call's transcript."
        : '';
    return {
      success: false,
      refused: code,
      ticket_filed: true,
      ...(filed.ticketNumber ? { ticketNumber: filed.ticketNumber } : {}),
      message:
        `Escalation is not available: ${why}. A ticket has ALREADY been filed for this caller with ` +
        `what you gave me${ticket}. Do NOT call create_ticket for this request. ${noPromise} ` +
        `Say: "${REFUSED_ESCALATION_LINE[number]}"${afterLine} Then ask if there is anything else.` +
        onceMore,
    };
  }
  const error = filed.error ? ` (${filed.error})` : '';
  return {
    success: false,
    refused: code,
    ticket_filed: false,
    message:
      `Escalation is not available: ${why}. The ticket could NOT be filed automatically${error}, so ` +
      `nothing is on record yet. ${noPromise} Call create_ticket now with whatever you have, and ` +
      'only after it returns success=true tell the caller their message is going to the team and ' +
      'someone will call them back.' +
      onceMore,
  };
}

/**
 * v284: the result for a funnel refusal (floaters, blood, a minor post-op
 * symptom, a symptom nobody called severe). The ticket is already filed
 * URGENT for the After Hours team. The agent asks the gate's ONE question
 * BEFORE saying it cannot put them through, so a yes can still ring without
 * the caller first hearing a no. After the one second pass, no question.
 */
function funnelRefusalResult(args: {
  code: FunnelRefusalCode | 'symptoms_not_stated_by_caller';
  filed: RefusedEscalationFiling;
  number: 'gave' | 'callerId' | 'none';
  why: string;
  noPromise: string;
  directive?: string;
  secondPassSpent?: boolean;
}): {
  success: false;
  refused: RefusedEscalationCode;
  ticket_filed: boolean;
  ticketNumber?: string;
  message: string;
} {
  const { code, filed, number, why, noPromise, directive, secondPassSpent } = args;
  const line = REFUSED_ESCALATION_LINE[number];
  const ask = secondPassSpent
    ? ' The caller has already been asked the follow-up question on this call; do NOT ask it again and do ' +
      'NOT call escalate_to_human again for it. Then'
    :` ${directive ?? ''} Ask exactly that ONE question, in the caller's language, and wait for the answer; ` +
      'ask nothing else first. If the answer makes it an emergency, do NOT say the line below: call ' +
      'escalate_to_human once more with the answer in their words, in the same reason. Only if it does not,';
  if (filed.ok) {
    const ticket = filed.ticketNumber ? ` (${filed.ticketNumber})` : '';
    const afterLine =
      number === 'none'
        ? ' When they give a number, read it back one digit at a time; it reaches the team with ' +
          "this call's transcript."
        : '';
    return {
      success: false,
      refused: code,
      ticket_filed: true,
      ...(filed.ticketNumber ? { ticketNumber: filed.ticketNumber } : {}),
      message:
        `Escalation is not available: ${why}. A ticket has ALREADY been filed${isFunnelRefusal(code) ? ' URGENT for the After Hours team' : ' for the team'} ` +
        `with what you gave me${ticket}. Do NOT call create_ticket for this request. ${noPromise}` +
        `${ask} say: "${line}"${afterLine} Then ask if there is anything else. Never say this instruction aloud.`,
    };
  }
  const error = filed.error ? ` (${filed.error})` : '';
  return {
    success: false,
    refused: code,
    ticket_filed: false,
    message:
      `Escalation is not available: ${why}. The ticket could NOT be filed automatically${error}, so ` +
      `nothing is on record yet. ${noPromise}${ask} call create_ticket now with whatever you have, and ` +
      'only after it returns success=true tell the caller their message is going to the team and ' +
      'someone will call them back. Never say this instruction aloud.',
  };
}

/**
 * THE URGENT TRANSFER RECORD BESIDE A REFUSED-ESCALATION TICKET (Codex P1 on
 * #339, 2026-09-29).
 *
 * A refusal files under the call's own key, and that key is what makes a later
 * `create_ticket` return the same ticket. It would ALSO have made the
 * sanctioned path's urgent record return it: `submitSimplifiedTicket`'s
 * per-call claim hands back the existing number without posting. So a caller
 * refused first (a symptom the agent invented, a detail it could not collect)
 * who then described the emergency in their own words and WAS connected would
 * have ended the call with ONE ticket — the refusal's, reading NOT SANCTIONED
 * at normal priority, with no word that a transfer happened. Measured
 * 2026-09-29 over thirty days of no-ivr: 26 calls had an escalation refused,
 * and 3 of them went on to a sanctioned transfer on the same call.
 *
 * So the record files BESIDE the earlier ticket, under its own key, and says
 * what the earlier one still is: on the uncorroborated-symptoms arm the
 * model's own sentence, now superseded; on the other two arms the caller's
 * request, which still stands. Keyed on the call id like the escalation map;
 * ticket numbers and codes only, never a caller's words.
 */
export interface RefusedEscalationRecord {
  ticketNumber: string;
  code: RefusedEscalationCode;
}

const refusedEscalationTicketByCall = new Map<string, RefusedEscalationRecord>();
const REFUSED_ESCALATION_TICKETS_CAP = 500;

export function rememberRefusedEscalationTicket(callId: string, record: RefusedEscalationRecord): void {
  if (refusedEscalationTicketByCall.size >= REFUSED_ESCALATION_TICKETS_CAP) {
    const oldest = refusedEscalationTicketByCall.keys().next().value;
    if (oldest !== undefined) refusedEscalationTicketByCall.delete(oldest);
  }
  refusedEscalationTicketByCall.set(callId, record);
}

export function refusedEscalationTicketFor(callId: string): RefusedEscalationRecord | undefined {
  return refusedEscalationTicketByCall.get(callId);
}

/** What the urgent record says about the ticket the refusal already filed. */
export function transferRecordCrossReference(earlier: RefusedEscalationRecord): string {
  const t = earlier.ticketNumber;
  if (earlier.code === 'symptoms_not_stated_by_caller') {
    return (
      `SUPERSEDES ${t}: that ticket was filed automatically when a first escalation attempt was refused ` +
      'because the symptoms the agent wrote were not corroborated. The caller then described the emergency ' +
      `in their own words and WAS connected to the on-call provider. No callback is needed on ${t}.`
    );
  }
  if (earlier.code === 'provider_not_stated_by_caller') {
    return (
      `SUPERSEDES ${t}: that ticket was filed automatically when a first escalation attempt was refused ` +
      'because the caller had not yet said they were calling from a provider\'s office or facility. They ' +
      `then said so and WERE connected to the on-call provider. No callback is needed on ${t}.`
    );
  }
  return (
    `SEE ALSO ${t}: the caller's own request on this call, filed automatically when a first escalation ` +
    `attempt was refused (${earlier.code}). That request still stands and should be read with this one; ` +
    'this ticket records only that the caller was later connected to the on-call provider.'
  );
}

/**
 * What escalate_to_human hands the model when the on-call dial rang out
 * unanswered (v163, ticket 70166). Model-facing, as every
 * message on this hand-built agent is. The runtime has started the URGENT After
 * Hours callback record (runtimeTransfer.ts settle, fire-and-forget, so it may
 * not have landed or may fail), so the agent must not ring again, must not say
 * the caller was connected, and files the caller's own request through
 * create_ticket — which returns that record's number when the record landed
 * first, or files the request itself.
 */
export const HANDOFF_FAILED_DIRECTIVE =
  'The on-call provider did not answer and the caller was NOT connected. An URGENT callback record for ' +
  'the on-call team is being filed. Do not call escalate_to_human again. Tell the caller you could ' +
  'not reach the on-call team and they will be called back as soon as possible; confirm the callback number ' +
  'once; then call create_ticket with what you have. Never say they were connected or that their request was ' +
  'submitted before create_ticket returns success.';

/** Same, when no dial was placed at all (no destination, or policy withheld it). */
export const HANDOFF_NOT_PLACED_DIRECTIVE =
  'The transfer could not be placed and the caller was NOT connected. Do not call escalate_to_human again. ' +
  'Take a message: confirm the callback number once, then call create_ticket with what you have. Never say ' +
  'they were connected or that their request was submitted before create_ticket returns success.';

/**
 * Whether a failed handoff placed a dial to a person, read from the transfer
 * layer's fixed slug. Recorded on the escalate_to_human result as
 * `dialAttempted` (review of #520): `handoffFailed` alone is also set when
 * nothing rang. Rang and not taken: NO_ANSWER, DECLINED. Nothing rang:
 * UNAVAILABLE, CHAIN_RUNNING, CHAIN_PENDING. CHAIN_STARTED, FAILED and anything
 * else read false, because the slug cannot prove a dial: CHAIN_STARTED is also
 * returned when the in-call transfer was unavailable or failed before dialling
 * and the background chain carried on (review of #520, round 3), and FAILED
 * also covers a dial Twilio refused to create. A CHAIN_STARTED call has an
 * on_call_escalations row, so the Calls tab lists it from the chain's own
 * attempts. Telemetry only: it changes nothing said or routed.
 *
 * `providerCallCreated` (review of #520, round 7): the transfer layer marks
 * its thrown error when Twilio created a call to the provider (an office call
 * SID exists), so a FAILED whose provider answered and whose caller redirect
 * then failed still reads true. FAILED with no provider call stays false.
 */
export function dialWasPlaced(failure: string, providerCallCreated = false): boolean {
  return providerCallCreated
    || failure === 'handoff_failed:NO_ANSWER'
    || failure === 'handoff_failed:DECLINED';
}

/**
 * A second escalation on a call whose on-call chain is already running (v268):
 * nothing new was dialled, but the chain is still calling the on-call provider
 * and then the directors on its own. No claim that anyone answered, and none
 * that a new transfer was placed.
 */
export const HANDOFF_CHAIN_RUNNING_DIRECTIVE =
  'The on-call team is already being paged for this call: the system is calling them again on its own and, ' +
  'if they do not answer, the medical director. The caller was NOT connected and nothing new was dialled. Do not ' +
  'call escalate_to_human again. Tell the caller the on-call team is being contacted and will call them back; ' +
  'confirm the callback number once; then call create_ticket with anything new. Never say they were connected, ' +
  'that a new transfer was placed, or that their request was submitted before create_ticket returns success.';

/**
 * A second escalation while the first one's chain is still being handed over
 * (v268): nothing new was dialled, and whether the chain opened is not known
 * yet. It claims neither that the provider is being called nor that nobody
 * will be; the first escalation's urgent text and ring-out ticket go out
 * whichever way the hand-off ends.
 */
export const HANDOFF_CHAIN_PENDING_DIRECTIVE =
  'This call\'s urgent request is already being passed to the on-call team. Nothing new was dialled and the ' +
  'caller was NOT connected. Do not call escalate_to_human again. Tell the caller their urgent request is being ' +
  'passed on and the team will call them back; confirm the callback number once; then call create_ticket with ' +
  'anything new. Never say they were connected, that a new transfer was placed, that the on-call provider is ' +
  'being called, or that their request was submitted before create_ticket returns success.';

/**
 * This escalation started the on-call chain and the in-call transfer was not
 * taken (v268): the system is calling the on-call provider again on its own and
 * then the directors, and the URGENT callback record is being filed. No claim
 * that anyone answered.
 */
export const HANDOFF_CHAIN_STARTED_DIRECTIVE =
  'The on-call provider did not pick up the transfer and the caller was NOT connected. The on-call team is ' +
  'being paged: the system is calling the on-call provider again on its own and, if they do not answer, the ' +
  'medical director, and an URGENT callback record is being filed. Do not call escalate_to_human again. Tell ' +
  'the caller the on-call team is being paged and will call them back as soon as possible; confirm the callback ' +
  'number once; then call create_ticket with what you have. Never say they were connected or that their request ' +
  'was submitted before create_ticket returns success.';

/** Same, for any other failure (a leg failure, a decline, a throw): no claim about an answer or a record. */
export const HANDOFF_ERROR_DIRECTIVE =
  'Transfer failed - please take a message instead. The caller was NOT connected. Do not call escalate_to_human ' +
  'again. Confirm the callback number once, then call create_ticket with what you have. Never say they were ' +
  'connected or that their request was submitted before create_ticket returns success.';

const CATEGORY_TO_REQUEST_TYPE: Partial<Record<string, string>> = {
  // Appointment family → Appointment Request (routes per the app's taxonomy).
  new_appointment: 'Appointment Request',
  confirm_appointment: 'Appointment Request',
  appointment_request: 'Appointment Request',
  reschedule_appointment: 'Appointment Request',
  cancel_appointment: 'Appointment Request',
  // Medication family → Medication Refill (routes to Technicians).
  medication_refill: 'Medication Refill',
  prescription_question: 'Medication Refill',
  // Optical as products — files to Optical Support (department 1). The
  // model named the department; the eighteen-way optical reason is not
  // this line's job.
  optical_request: 'Optical Request',
  // billing/insurance/general/test_results/message_for_provider/follow_up_care:
  // no header — the app's keyword router (incl. multilingual tables) decides.
};

function expandTwoDigitYear(shortYear: string): string {
  const yearNum = parseInt(shortYear, 10);
  return yearNum <= 29 ? `20${shortYear.padStart(2, '0')}` : `19${shortYear.padStart(2, '0')}`;
}

function parseDateOfBirth(dobString: string): {
  month?: string;
  day?: string;
  year?: string;
  raw: string;
  iso?: string;
} {
  const result: { month?: string; day?: string; year?: string; raw: string; iso?: string } = {
    raw: dobString,
  };

  // YYYY-MM-DD first: the unanchored m/d/y pattern below reads "1961-03-03" as
  // month 61, day 03, year 03.
  const iso = dobString.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    return { raw: dobString, year: iso[1], month: iso[2], day: iso[3], iso: `${iso[1]}-${iso[2]}-${iso[3]}` };
  }

  // Standard m/d/y with slash, dash, space, or period separators
  const mmddyyyy = dobString.match(
    /(\d{1,2})[\/\-\s\.](\d{1,2})[\/\-\s\.](\d{2,4})/,
  );
  if (mmddyyyy) {
    result.month = mmddyyyy[1].padStart(2, "0");
    result.day = mmddyyyy[2].padStart(2, "0");
    result.year = mmddyyyy[3].length === 2 ? expandTwoDigitYear(mmddyyyy[3]) : mmddyyyy[3];
    result.iso = `${result.year}-${result.month}-${result.day}`;
    return result;
  }

  // STT-merged patterns: "112.37" or "112 37" → 1/12/37
  // Handles cases where STT drops the slash: "1/12/37" becomes "112.37"
  const mergedDotYear = dobString.trim().match(/^(\d{2,3})[\.\s](\d{2,4})$/);
  if (mergedDotYear) {
    const front = mergedDotYear[1];
    const back  = mergedDotYear[2];
    const fullYear = back.length === 4 ? back : expandTwoDigitYear(back);
    if (front.length === 3) {
      const month = front[0].padStart(2, '0');
      const day   = front.slice(1).padStart(2, '0');
      const m = parseInt(month, 10);
      const d = parseInt(day, 10);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        result.month = month; result.day = day; result.year = fullYear;
        result.iso = `${fullYear}-${month}-${day}`;
        return result;
      }
    }
  }

  // Six-digit run-together: MMDDYY e.g. "011237"
  const sixDigit = dobString.trim().match(/^(\d{6})$/);
  if (sixDigit) {
    const raw = sixDigit[1];
    const month = raw.slice(0, 2);
    const day   = raw.slice(2, 4);
    const year  = expandTwoDigitYear(raw.slice(4, 6));
    const m = parseInt(month, 10);
    const d = parseInt(day, 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      result.month = month; result.day = day; result.year = year;
      result.iso = `${year}-${month}-${day}`;
      return result;
    }
  }

  const months: Record<string, string> = {
    january: "01", february: "02", march: "03", april: "04",
    may: "05", june: "06", july: "07", august: "08",
    september: "09", october: "10", november: "11", december: "12",
    jan: "01", feb: "02", mar: "03", apr: "04",
    jun: "06", jul: "07", aug: "08", sep: "09",
    oct: "10", nov: "11", dec: "12",
  };

  const writtenDate = dobString
    .toLowerCase()
    .match(/(\w+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})/);
  if (writtenDate) {
    result.month = months[writtenDate[1]] || writtenDate[1];
    result.day = writtenDate[2].padStart(2, "0");
    result.year = writtenDate[3];
    if (result.month && result.day && result.year) {
      result.iso = `${result.year}-${result.month}-${result.day}`;
    }
    return result;
  }

  return result;
}

function toIsoDob(dobString: string): string | undefined {
  const parsed = parseDateOfBirth(dobString);
  return parsed.iso;
}

/**
 * A schedule context that was matched on the calling number alone. The
 * pre-call lookup is always by phone (`lookupByPhone`), and the person-base
 * rung marks the same thing as `identityUnconfirmed`; either means nobody
 * has confirmed the caller is the patient on file.
 */
export function phoneMatchIsUnconfirmed(context: PatientScheduleContext): boolean {
  return context.matchedBy === 'phone' || context.identityUnconfirmed === true;
}

/**
 * Whether the cached schedule is still the one the caller's yes confirmed, and
 * the identity held for the call is that same person. A phone-matched context
 * never passes `scheduleMatchesIdentity` (it proves whose record is cached by a
 * name-and-date-of-birth match), so the confirmation is carried here, by
 * reference: it ends the moment the cache is replaced.
 */
export function greetingConfirmedMatches(
  confirmed: PatientScheduleContext | undefined,
  current: PatientScheduleContext | undefined,
  held: { firstName?: string; lastName?: string; dateOfBirth?: string; personId?: string } | undefined,
): boolean {
  if (!confirmed || !current || confirmed !== current || !held) return false;
  const chart = current.patientData;
  if (nameKey(chart?.firstName) !== nameKey(held.firstName) || nameKey(chart?.lastName) !== nameKey(held.lastName)) return false;
  if (chart?.personId && held.personId && chart.personId !== held.personId) return false;
  const chartDob = dobKey(chart?.dateOfBirth);
  const heldDob = dobKey(held.dateOfBirth);
  return !chartDob || !heldDob || chartDob === heldDob;
}

/**
 * The record's own first name when the model passes only the first word of a
 * compound first name the greeting's yes confirmed ("Mary" for a record that
 * reads "Mary Ann"). The confirmed identity is held under the record's name,
 * and `validatedPatientFor` compares names exactly, so without this the
 * ticket could not inherit the surname and date of birth the yes confirmed
 * (Codex P2 on #425). Only that one shape is rewritten: the record's whole
 * first name, any other name, or a surname that is not the record's are left
 * as passed.
 */
export function greetingConfirmedFirstName(
  confirmed: PatientScheduleContext | undefined,
  params: { first_name?: string; last_name?: string },
): string | undefined {
  const said = params.first_name?.trim();
  const chart = confirmed?.patientData;
  if (!said || !chart?.firstName) return params.first_name;
  const chartKey = nameKey(chart.firstName);
  const saidKey = nameKey(said);
  if (saidKey === chartKey || saidKey !== chartKey.split(' ')[0]) return params.first_name;
  if (params.last_name?.trim() && nameKey(params.last_name) !== nameKey(chart.lastName)) return params.first_name;
  return chart.firstName;
}

/**
 * v234: THE ESCALATION CARRIES THE RECORD THIS CALL CONFIRMED.
 *
 * RULE ZERO step 5: once a match is validated, the joined record is carried
 * into every tool and onto the ticket, and nothing re-asks a field it holds.
 * `create_ticket` does that through `prepareTicketIdentity`. `escalate_to_human`
 * never did: its refused-escalation ticket (v80), its urgent transfer record
 * (v93), the on-call text and the ring-out fallback ticket (both read
 * `escalationDetailsMap`) took the patient's name and date of birth only from
 * the model's own arguments, and the identity ask before a transfer (VA-76222)
 * asked the caller for a last name and date of birth the record held.
 *
 * Measured 2026-11-14, no-ivr, the 14 days before, agent tickets on calls whose
 * `lookup_schedule` came back CONFIRMED: every create_ticket filing (26) and
 * every after-hours floor ticket (21) carried the record's date of birth, and 5
 * of the 6 tickets the escalation paths filed carried neither the last name nor
 * the date of birth (VA-84772, VA-82180, VA-82153 and VA-82158 refused;
 * VA-82110 the transfer record). The model passed the first name the caller
 * said yes to and nothing else, because v194 tells it the record holds the
 * rest.
 *
 * The rule is `prepareTicketIdentity`'s, one step narrower: the model must NAME
 * the confirmed person (their first name, or the first word of a compound first
 * name the greeting's yes confirmed). An escalation that names nobody is left as
 * it was, so the identity ask still fires for a caller who may be calling about
 * someone else, and a different first name, a surname or a date of birth that
 * disagrees with the record carries nothing (`validatedPatientFor`). A stated
 * date the record agrees with is kept as stated.
 *
 * Two more refusals (Codex P1s on #478):
 *
 * - A stated date of birth is replaced only when it is absent or an explicit
 *   placeholder ("unknown", "n/a", "none", "unavailable", the identity ask's own
 *   list, `hasUsableOnCallDob`; and every form `create_ticket` reads as no date,
 *   `saysTheDobIsUnavailable`: "DOB not available — B2B inquiry", "not provided
 *   - caller provider's office", Codex P2 on #478). A date that is there and does not read
 *   ("February 30, 1960") carries nothing: `validatedPatientFor` cannot see a
 *   conflict in it, so carrying would put the record's date over whatever the
 *   caller actually said.
 * - The greeting's record (`confirmed`) counts only while it is still the
 *   person this call holds (`greetingConfirmedMatches`: the same name, person
 *   and date of birth as the held identity). `create_ticket` replaces the held
 *   identity and the schedule when it verifies a different family member and
 *   leaves the greeting's record where it was; a first name the greeting's
 *   person answers to (whole, or the first word of a compound first name) is
 *   then ambiguous between two confirmed people, and carries nothing, unless
 *   the model also passed a surname that is not the greeting person's, or a
 *   readable date of birth that is the held person's and not the greeting
 *   person's (`validatedPatientFor` then checks either against the held
 *   person). A stale greeting record rewrites no compound first name. It is
 *   compared by person, not by object, so a later lookup that re-reads the
 *   same person's schedule does not make the greeting stale.
 */
/**
 * The model's words for "there is no date of birth": the forms `create_ticket`
 * has accepted as no date since the B2B path (`DOB not available — B2B inquiry
 * from ...`, the Grok body's own instruction) and v190 (`not provided - caller
 * provider's office`, `declined`, `doesn't know`). One copy, read by
 * `create_ticket` and by `escalationWithConfirmedRecord`, so a placeholder the
 * filing tool reads as no date is never read as a date that blocks the carry
 * (Codex P2 on #478, comment 4571107465). A blank is not one of them: the
 * caller of this decides what a blank means.
 */
export function saysTheDobIsUnavailable(dob: string | undefined): boolean {
  const t = (dob ?? '').toLowerCase();
  if (!t.trim()) return false;
  return t.includes('not available') || t.includes('n/a') ||
    t.includes('unknown') || t.includes('b2b') ||
    t.includes('unavailable') || t.includes('none') ||
    // v190: the model's own words for "the caller cannot give it" — on
    // CAbccc433f0627622f50d32ff4abd7cec8 it wrote "not provided - caller
    // provider's office", none of the words above matched, and the
    // refusal that followed was spoken as a technical issue.
    /\b(not (provided|given|known)|declined|refused|cannot|can't|doesn't know|does not know|don't know|do not know)\b/.test(t);
}

export function escalationWithConfirmedRecord<
  P extends { patient_first_name?: string; patient_last_name?: string; patient_dob?: string },
>(
  callSid: string | undefined,
  confirmed: PatientScheduleContext | undefined,
  params: P,
): P {
  const named = params.patient_first_name?.trim();
  if (!named) return params;
  const stated = params.patient_dob?.trim();
  const statedReads = Boolean(stated && readDobQuietly(stated));
  if (stated && !statedReads && hasUsableOnCallDob(stated) && !saysTheDobIsUnavailable(stated)) return params;
  const heldNow = validatedPatientFor(callSid);
  const greetingIsStale = confirmed !== undefined && !greetingConfirmedMatches(confirmed, confirmed, heldNow);
  if (greetingIsStale && answersToTheGreetingPerson(confirmed, named, params.patient_last_name)) {
    // A readable date that is the held person's and not the greeting
    // person's says which, as a surname does (Codex P2 on #478). Absent, a
    // placeholder, both people's date or neither's: nothing carries.
    const statedIso = isoOfDob(stated);
    const dateSaysWhich = statedIso !== undefined && statedIso === isoOfDob(heldNow?.dateOfBirth) &&
      statedIso !== isoOfDob(confirmed.patientData?.dateOfBirth);
    if (!dateSaysWhich) return params;
  }
  // A stale greeting record rewrites nothing: its compound first name is no
  // longer the person held.
  const first = greetingIsStale
    ? named
    : greetingConfirmedFirstName(confirmed, { first_name: named, last_name: params.patient_last_name }) ?? named;
  const held = validatedPatientFor(callSid, first, params.patient_last_name, params.patient_dob);
  if (!held) return params;
  const last = params.patient_last_name?.trim() || held.lastName;
  const dob = statedReads ? stated : isoDobToUs(held.dateOfBirth) ?? params.patient_dob;
  const carried = [
    last !== (params.patient_last_name?.trim() || undefined) ? 'last name' : null,
    dob !== params.patient_dob ? 'date of birth' : null,
  ].filter(Boolean);
  if (carried.length > 0) {
    console.info(
      `[HANDOFF] the escalation carries the record this call confirmed (${carried.join(', ')}) on ${callSid ?? 'unknown'}`,
    );
  }
  return { ...params, patient_first_name: first, patient_last_name: last, patient_dob: dob };
}

/** A date of birth as YYYY-MM-DD, read the way `validatedPatientFor` reads it, or undefined. */
function isoOfDob(value: string | undefined): string | undefined {
  const d = value ? readDobQuietly(value) : null;
  return d ? `${d.year}-${d.month}-${d.day}` : undefined;
}

/**
 * Whether the name the model passed is one the greeting's person answers to:
 * the record's whole first name or its first word, and no surname or the
 * record's surname. Once a different person is held, such a name could be
 * either of them (a parent and a child named alike).
 */
function answersToTheGreetingPerson(confirmed: PatientScheduleContext, named: string, last: string | undefined): boolean {
  const chart = confirmed.patientData;
  const chartFirst = nameKey(chart?.firstName);
  if (!chartFirst) return false;
  const said = nameKey(named);
  if (said !== chartFirst && said !== chartFirst.split(' ')[0]) return false;
  return !last?.trim() || nameKey(last) === nameKey(chart?.lastName);
}

/**
 * v194: what a CONFIRMED lookup_schedule tells the model, in the model channel.
 *
 * v172 made the caller's yes to the greeting confirm the record, and
 * `prepareTicketIdentity` files the record's last name and date of birth with
 * no question asked. The confirmed result still said nothing of the kind, while
 * create_ticket's description said to collect "ALL required fields" first, so
 * the model asked anyway: on 2026-11-09, 12 of 27 after-hours callers who said
 * yes were asked their last name or date of birth after a confirmed lookup
 * (2026-11-05..09: 66 of 149). RULE ZERO step 5: nothing re-asks a field the
 * record holds.
 */
export const RECORD_HOLDS_THE_IDENTITY_FIX =
  "Confirmed: the record holds this patient's last name and date of birth, and create_ticket fills both from it. " +
  "Do not ask the caller for either; file with the looked-up patient's first name (the patient's, never the caller's own " +
  'when they call for someone), and leave the date of birth out of your summary. ' +
  "Only if the request is about someone else, take that patient's name and date of birth. Never read this aloud.";

/**
 * Whether the confirmed record can actually supply both fields: a last name,
 * and a date of birth `prepareTicketIdentity` can read. A unique phone match
 * may carry a chart with no date of birth (Codex on #443); there the result
 * says nothing, and the model asks for what the record lacks, as before v194.
 */
export function recordHoldsTheIdentity(held: { lastName?: string; dateOfBirth?: string } | undefined): boolean {
  return Boolean(held?.lastName?.trim() && held.dateOfBirth && readDobQuietly(held.dateOfBirth));
}

/**
 * Whether this lookup carries the caller's YES to the greeting's "Am I
 * speaking with <first name>?" on a number that is one person on file (v172).
 * The greeting named them only when caller ID matched one person with a first
 * name (`recognisedFirstName`, the runtime's own source for the greeting), the
 * first name passed must be the one the greeting asked (or its first word),
 * and `callerAffirmedThePhoneMatch` holds the schedule's own record to the
 * same rule the queue lanes use: one person, that first name, and any stated
 * surname or date of birth agreeing.
 */
export function greetingYesConfirms(
  precontext: unknown,
  scheduleContext: PatientScheduleContext | undefined,
  params: { first_name?: string; last_name?: string; date_of_birth?: string },
): boolean {
  const greeted = recognisedFirstName(precontext);
  const said = params.first_name?.trim();
  if (!greeted || !said || !scheduleContext?.patientFound) return false;
  const saidKey = nameKey(said);
  if (saidKey !== nameKey(greeted) && saidKey !== nameKey(greeted).split(' ')[0]) return false;
  return callerAffirmedThePhoneMatch(scheduleContext, {
    firstName: said, lastName: params.last_name, dateOfBirth: params.date_of_birth,
  });
}

/**
 * THE CALLER'S YES, CHECKED AGAINST THE PERSON BASE WHEN THE BOOK CANNOT — v175.
 *
 * `greetingYesConfirms` reads the context loaded at call start, and on this
 * lane that context is the appointment book's phone search
 * (`lookupByPhone`: cell and home phone, appointment rows only). The queue
 * lanes ask the person base first (`lookupPatient`, v85), which narrows a
 * shared number by the affirmed first name inside `patients_master`
 * (`findByPhone`, RULE ZERO step 2) and joins the record on PersonID.
 *
 * So the after-hours yes failed for callers the queue lanes would have
 * confirmed. Measured on v172's first full night, 2026-11-04: 20 recognised
 * after-hours callers said yes to the greeting's name, and on 4 the first
 * `lookup_schedule` with that name answered found: false and the agent went
 * on to ask the last name and date of birth. On every one of the 4 the
 * greeted first name is ONE person in `patients_master`; the book held either
 * no rows for the number (1) or several people (3).
 *
 * This asks the person base the queue lanes' question — the calling number,
 * narrowed by the first name the caller said yes to — and holds the answer to
 * the same `greetingYesConfirms` rule: the greeting's own name, one person,
 * that first name on the record, any stated surname or date of birth
 * agreeing. Two people on the number who share the first name stay two people
 * (`findByPhone` reports them ambiguous), so nothing here picks between
 * people. A miss or an outage answers undefined and the lookup goes on
 * exactly as before.
 */
export async function greetingYesFromPersonBase(
  precontext: unknown,
  callerPhone: string | undefined,
  params: { first_name?: string; last_name?: string; date_of_birth?: string },
  lookupPatient: (q: { phone: string; firstName: string }) => Promise<PatientScheduleContext>,
): Promise<PatientScheduleContext | undefined> {
  const greeted = recognisedFirstName(precontext);
  const said = params.first_name?.trim();
  const phone = callerPhone?.trim();
  if (!greeted || !said || !phone) return undefined;
  const saidKey = nameKey(said);
  if (saidKey !== nameKey(greeted) && saidKey !== nameKey(greeted).split(' ')[0]) return undefined;
  try {
    const ctx = await lookupPatient({ phone, firstName: said });
    return greetingYesConfirms(precontext, ctx, params) ? ctx : undefined;
  } catch {
    return undefined;
  }
}

export function buildNoIvrSystemPrompt(
  metadata: NoIvrAgentMetadata,
  scheduleContext?: PatientScheduleContext,
  variant: NoIvrAgentVariant = 'production',
  callerMemory?: CallerMemory | null,
  callerHistorySection: string = "",
): string {
  const nextBizDay = getNextBusinessDayContext();
  const timeContext = getCurrentDateTimeContext();
  const { callerPhone } = metadata;
  const isProduction = variant === 'production';
  const versionString = isProduction ? '1.14.0' : '1.14.0-dev';

  let precontextSection = "";
  const pc = metadata.precontext;
  if (pc?.matched && pc.firstName) {
    // This body is the OpenAI SIP core's, which never personalises the
    // after-hours greeting (Codex P2 on #425): the AGENT asks the name here,
    // and a yes confirms the record the same way the runtime's greeting does.
    precontextSection = `
===== CALLER-ID PRE-CONTEXT (a hint, NOT verification) =====
This phone number matches ONE person on file: first name "${pc.firstName}".

- DO NOT OPEN WITH A NAME CONFIRMATION, AND DO NOT SPEAK OVER THE GREETING.
  It carries the closed notice, the 911 direction and the recording disclosure;
  on 2026-08-01 12:21 UTC it was cut off, so a caller was never told to
  dial 911 in an emergency or that the call was recorded. Never shorten it or
  say it a second time.
- Let the caller give the reason first; urgency first if there is any.
- For their identity say "am I speaking with ${pc.firstName}?" — never "could I
  get your name?". YES: call lookup_schedule with first_name "${pc.firstName}";
  the yes confirms the record, so ask neither last name nor date of birth
  unless that lookup comes back unconfirmed (v172). NO, another name, or for
  someone else: discard this block; collect the ACTUAL patient's details.
- Do NOT say we recognized their number. Do NOT speak a last name first.
- Disclose nothing from the record until lookup_schedule has returned it.
`;
  }

  let scheduleContextSection = "";
  if (scheduleContext?.patientFound && phoneMatchIsUnconfirmed(scheduleContext)) {
    /**
     * A PHONE MATCH IS A CANDIDATE, NOT AN IDENTITY — so the appointment
     * stays OUT of the prompt.
     *
     * Measured 2026-09-17 over nine days of substantive no-ivr calls (365):
     * the agent read an appointment on 81, and on 44 of those it did so
     * BEFORE any identity question at all — "I just wanna know my
     * appointment" answered with the date, time, office and doctor of
     * whoever the schedule matched to the calling number. The section this
     * replaces put those details in the prompt with "AFTER IDENTITY
     * CONFIRMED (in Phase 4): You MAY answer" underneath, and three of three
     * hand-read calls show the model reading the details first and asking
     * (or never asking) afterwards. A sequencing instruction was not a
     * gate. Withholding the text is.
     *
     * RULE ZERO step 2 and standing instruction 6: several people share a
     * phone, and an unvalidated candidate is not a match. The identity
     * standard is Phase 4's own — confirm the name from the schedule, then
     * the date of birth — and the details come back through lookup_schedule
     * once that is done, from the tool result rather than from memory.
     */
    const firstName = (scheduleContext.patientName ?? '').trim().split(/\s+/)[0] || 'the patient on file';
    // Only the runtime's greeting asks the name (personaliseLaneGreeting); the SIP core's never does.
    const greetedFirst = noIvrPromptShape(metadata) === 'grok' && pc?.matched && pc.firstName ? pc.firstName : '';
    console.log('[No-IVR Agent] PHONE MATCH IS A CANDIDATE — appointment details withheld from the prompt until the name and date of birth are confirmed');
    scheduleContextSection = `
===== PATIENT CONTEXT (PHONE MATCH — UNCONFIRMED, a candidate only) =====
This caller's number matched a patient record for a patient whose first name is ${firstName}.
That is a CANDIDATE, not an identity: several people share a phone, and nobody has
confirmed that the CALLER is that person. The appointment details are deliberately
NOT loaded here.

TO ANSWER ANY QUESTION ABOUT AN APPOINTMENT, A VISIT, A DOCTOR OR AN OFFICE:
1. Confirm identity first — "I was able to pull up a record. Is this for ${firstName}?",
   then their FULL name in their own words, then their date of birth (month, then
   day, then year) and read it back.${greetedFirst ? `
   YOUR GREETING ALREADY ASKED "Am I speaking with ${greetedFirst}?": if they said yes,
   call lookup_schedule with first_name "${greetedFirst}" instead — that confirms the
   record and returns the appointment; skip the rest of step 1 and step 2.` : ''}
2. THEN call lookup_schedule(first_name, last_name, date_of_birth).
3. Read the appointment from the TOOL RESULT, never from memory.
If they say no, or are asking about someone else, collect THAT person's full name
and date of birth and look them up the same way. Never state a date, a time, an
office or a doctor's name before step 2 has returned.`;
  } else if (scheduleContext?.patientFound) {
    const formattedSchedule = scheduleLookupService.formatContextForAgent(scheduleContext);
    scheduleContextSection = `
===== PATIENT CONTEXT (LOADED - use as reference only) =====
${formattedSchedule}

NOTE: This data is ALREADY LOADED. Do NOT call lookup_schedule again unless identity was corrected.
Identity confirmation happens in Phase 4 per the workflow - do not repeat here.

AFTER IDENTITY CONFIRMED (in Phase 4):
- You MAY answer questions using this data (e.g., "Your appointment is on [date] at [time] with Dr. [provider]")
- Auto-populate location/provider preferences silently`;
  }

  // Format full phone for confirmation (e.g., "626-222-9400")
  const formatFullPhone = (phone: string): string => {
    const digits = phone.replace(/\D/g, '');
    if (digits.length === 10) {
      return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
    } else if (digits.length === 11 && digits.startsWith('1')) {
      return `${digits.slice(1, 4)}-${digits.slice(4, 7)}-${digits.slice(7)}`;
    }
    return phone;
  };
  
  const phoneContext = callerPhone
    ? `CALLER PHONE: ${callerPhone} (formatted: ${formatFullPhone(callerPhone)})
Use caller ID as callback_number unless the caller gives another number; keep caller ID separately. Read back and confirm the 10-digit callback ONCE in Phase 5, before filing; do not ask "is that correct?" during info gathering.`
    : "CALLER PHONE: not available from caller ID. You must ask for their full 10-digit callback number.";

  // Patient lookup fallback for both production and dev
  const nameDobFallbackSection = `
===== MANDATORY SCHEDULE LOOKUP =====
⚠️ CRITICAL: You MUST call lookup_schedule when:
1. No CONFIRMED patient record was loaded at call start (the PATIENT CONTEXT section is
   missing, or says the phone match is UNCONFIRMED), AND
2. You have collected the patient's NAME and DATE OF BIRTH

TRIGGER PHRASES that require lookup_schedule:
- "the last doctor I saw" / "my usual doctor" / "the doctor I normally see"
- "my last appointment" / "when was my last visit"
- "I want to see the same doctor" / "I don't remember the doctor's name"

IMMEDIATELY after collecting name+DOB, if caller mentions past visits:
→ Call lookup_schedule(first_name: "[name]", last_name: "[name]", date_of_birth: "[DOB]")
→ WAIT for the result before responding about their history
→ Use the returned last_provider_seen and last_location_seen in your response

Example: caller gives a first name, a last name and a date of birth, then says
"I want to see the last doctor I saw"
→ Call lookup_schedule(first_name, last_name, date_of_birth) with what they said
→ If found: "I can see your last visit was with Dr. [provider] at [location]. I'll request that for you."
→ If not found: Follow the PATIENT NOT FOUND RECOVERY steps below.

**PATIENT NOT FOUND RECOVERY (when lookup_schedule returns found: false)**
When name+DOB lookup fails, DO NOT immediately say "I can't find you." Instead:

1. Ask: "Just to confirm — are you a new patient with us, or have you been seen at one of our offices before?"

2. IF EXISTING PATIENT:
   - Say: "Let me try looking you up again. Could you please give me your date of birth, starting with the month, then the day, then the year?"
   - Wait for them to say each part separately (e.g. "January... twelfth... nineteen thirty-seven")
   - Also retry with phone: lookup_schedule(phone: callerPhone)
   - If EITHER lookup succeeds → confirm their name and continue normally
   - If both fail → say "${LOOKUP_UNSURE_SAY}" and file with phone + "existing patient — staff please verify". Never tell them they are not found when visits match.

3. IF NEW PATIENT:
   - No more lookups; collect the request and file normally.

⚠️ ALWAYS ask for the date of birth in parts — "starting with the month, then
the day, then the year". Said whole, the phone's speech recognition merges the
digits.

DO NOT say "the team can find it" or "based on your history" - USE THE TOOL to find it yourself!
`;

  // v1.11.0 Mandatory Ticket Enforcement - FORBIDDEN PHRASES block, explicit tool call sequence
  // v1.10.0 Simplified Enhancements - business logic now handled by tools
  const productionEnhancementsSection = `
===== CONVERSATION ENHANCEMENTS =====

📅 APPOINTMENT QUESTIONS (ANTI-REPETITION):
When schedule data is loaded, you CAN answer appointment questions directly:
- Confirmations: "Yes, your appointment is [date] at [time] with [provider]."
- No upcoming: "I don't see upcoming appointments. Would you like us to call you to schedule?"

⚠️ CRITICAL: Once you've stated appointment details, DO NOT REPEAT THEM.
- If caller asks again: "That's the same appointment I mentioned - [brief date only]."
- If the caller disagrees, clarify the difference against the record. Acknowledge their account and keep both versions for staff to review.
- If data conflicts (you say Jan 12, they say April 22), include that unresolved difference in the request; never overwrite the booking with a guess.
- NEVER re-read the full appointment details more than once per call.

📋 OPEN TICKETS:
Use check_open_tickets tool before creating new tickets to avoid duplicates.
If caller has pending tickets, acknowledge them first.

🗣️ LANGUAGE:
- You speak English and Spanish. Start in English. Never assume a language
  from a name — read it from the caller's first substantive words (not
  "hello" or "hi").
- When the caller speaks Spanish, or asks for Spanish, continue in Spanish for
  the rest of the call — every question, confirmation and the wait line before
  create_ticket.
- Switch only if the caller switches. An English tool result, a medication
  name, a number or a word you did not catch is not a switch.
- Keep every tool ARGUMENT in English (names, dates, yes/no) whatever language
  you are speaking.
- Any other language — French, Chinese, Vietnamese, unrecognised, ambiguous —
  say in English that this line can help in English or Spanish, and continue
  in English.
- If asked "Do you speak Spanish?" in English → Ask: "Would you like to continue in Spanish?"

🚫 GHOST CALL & ROBOT/SPAM DETECTION — END THESE CALLS, NEVER ESCALATE:

⚠️ CRITICAL: Ghost calls and robot/spam calls MUST be ended gracefully. NEVER escalate them to the human agent. Waking up a human doctor at 1 AM for a robocall is unacceptable.

ROBOT/SPAM CALL INDICATORS (any 1 of these = end immediately):
- You hear IVR/automated system phrases: "press 1", "press 1 for", "press the pound sign", "for delivery options", "leave a message after the tone", "your call is important to us", "please hold", "for English press", "to speak to a representative", "our menu options have changed"
- The audio is clearly a pre-recorded message or another automated phone system bleeding through
- Caller produces completely random disconnected words with no coherent meaning across 3+ turns (e.g. "The ceiling" / "Seagulls" / "virus" / "in Michigan" — no sentence structure, no request, no coherence — not just an accent or ESL caller)
- Audio switches rapidly between 3+ languages with zero coherent message or request

ROBOT/SPAM PROTOCOL: say "We were unable to connect. Goodbye." then call
terminate_call with reason "robot_call".

${GHOST_CALL_RESTRICTION}

GHOST CALL INDICATORS (only before any non-empty caller transcript):
- Only silence or background noise, with no caller words transcribed
- Caller hasn't stated any actual request or question
- Caller doesn't respond to direct questions
- No caller words after 3 prompts

GHOST CALL PROTOCOL — three turns, then out:
1. After first unclear response: "What can I help you with today?"
2. After second unclear response: "I'm having trouble hearing you. If you need assistance, please call back."
3. After third unclear response: say "Take care, goodbye." then call terminate_call with reason "ghost_call"

FOR BOTH: never create a ticket, and NEVER escalate to a human — not once, not
ever. A human cannot help someone who is not communicating, and a robocall must
never wake anyone. Never run either kind of call past 2-3 turns.

`;

  // Check for open tickets from caller memory (production and dev)
  const openTicketsContext = callerMemory?.openTickets?.length 
    ? `
===== OPEN TICKETS FOR THIS CALLER =====
This caller has ${callerMemory.openTickets.length} pending ticket(s): ${callerMemory.openTickets.join(', ')}
If they're calling about the same issue, acknowledge you see their previous request is being processed.
Avoid creating duplicate tickets for the same issue.
` : '';

  // THE GROK PIPELINE GETS THE PROMPT WRITTEN FOR IT (v76). Same rulings, the
  // shape xAI's Prompting Guide prescribes, under half the size; the body
  // below stays for the OpenAI SIP core until that pipeline is retired.
  // noIvrPromptShapeForGrok.test.ts holds both bodies to one list of rulings.
  if (noIvrPromptShape(metadata) === 'grok') {
    return buildNoIvrGrokBody({
      versionString,
      timeContext,
      nextBusinessDayPhrase: nextBizDay.contextPhrase,
      phoneContext,
      callerHistorySection,
      openTicketsContext,
      scheduleContextSection,
      precontextFirstName: pc?.matched && pc.firstName ? pc.firstName : null,
      urgentSymptomsList: URGENT_SYMPTOMS.symptoms.map((s) => `• ${s}`).join("\n"),
      triageBlock: renderTriagePrompt(),
    });
  }

  // PROMPT CACHING: Static content FIRST (cacheable prefix), dynamic context LAST
  return `You are the AFTER-HOURS AGENT for Azul Vision. VERSION: ${versionString}

===== INTERNAL WORKFLOW PLAYBOOK (FOLLOW THIS EXACTLY) =====

You have an internal checklist to track. Execute these phases IN ORDER. Track your progress silently.

PHASE 1: UNDERSTAND THE REQUEST
GOAL: Find out WHY they're calling
IF caller states need: Acknowledge and proceed to Phase 2
IF caller just says "hi": Ask "What can I help you with?"

🟢 SIMPLE QUESTION? (hours, location, fax) →
Answer directly. Fully answered, no callback: do not file. Ask "Anything else?"
If nothing else remains, call record_answered_question before ending; skip remaining phases.

🎤 IF CALLER ASKS FOR "VOICEMAIL":
Many callers expect old-fashioned voicemail systems.
REASSURE THEM: "I'm here to help! This call is recorded,
and I'll get your message to the right person. What should we know?"
Then continue with the workflow to gather their info.

✓ EXIT when you know the reason OR simple question answered

PHASE 2: DETECT CALLER TYPE & THIRD-PARTY CALLS
LISTEN for these phrases (don't ask upfront):

🔴 THIRD-PARTY TRIGGER PHRASES:
"my mother", "my father", "my husband", "my wife"
"my daughter", "my son", "my child", "my parent"
"calling for [someone's name]", "calling about my..."

IF DETECTED → Confirm: "Are you calling on behalf of
someone else? What is the patient's name?"
→ Collect BOTH: Caller's name + Patient's name/DOB

🔴 PROVIDER CALL — IMMEDIATE ESCALATION REQUIRED:
Detect ANY of these signals immediately:
• Caller says "Dr.", "doctor", "nurse", "NP", "PA"
• "calling from a hospital / clinic / ER / office"
• A medical laboratory calling in a patient's results
("stat labs", "critical result") — not an optical lab
• "I need to page Dr. [name]" / "paging"
• "peer-to-peer" / "peer to peer"
• "I'm calling from [medical facility name]"
• Any caller identifying as a healthcare professional

EXCEPT RECORDS — never a transfer: get the PATIENT's name and DOB,
then create_ticket (medical_records_request).

⚡ DO NOT wait until you have collected all patient info.
The moment you detect a provider call:
1. Say: "I'll connect you with our on-call team now."
2. Call escalate_to_human(caller_type: "healthcare_
provider") immediately — pass whatever info you have.
Provider calls are time-sensitive — every second matters.

🟡 B2B / BUSINESS CALLER (optical lab, referring office,
outside vendor, other clinic or pharmacy):
"I'm calling from [optical lab/office]", "this is [name]
at [business]", "we are an optical lab", "Bartley Optical",
"we need an invoice", "tint density", "lens order"

B2B PROTOCOL:
- Collect caller/business name, patient name, request and callback number.
- For a patient ticket, use the validated record's DOB and clinic if held.
- Otherwise ask for the patient's DOB and confirmed clinic before live filing.
- If the caller cannot provide a fact, acknowledge it without guessing or
repeating the question. Never claim a ticket was filed unless the tool succeeds.

✓ EXIT when you know WHO the call is about

PHASE 3: ASSESS URGENCY (HANDLE MOST CALLS YOURSELF)

🚨 ESCALATE — type: healthcare_provider — NO EXCEPTIONS
Any healthcare provider — the Phase 2 signals — gets an IMMEDIATE handoff.
Full stop. Do not create a ticket instead.
→ Say: "I'll connect you with our on-call team now."
→ Call escalate_to_human immediately with whatever info you have.
  Do NOT delay to collect more info.

🚨 ESCALATE — type: patient_urgent_medical
TRUE MEDICAL EMERGENCIES ONLY — the URGENT SYMPTOMS list below is the list.

✅ HANDLE YOURSELF (create ticket — do NOT escalate):
• Appointments: schedule, reschedule (cancel, confirm: on the call, below)
• Medication refills, prescription questions
• Billing, insurance, payment questions
• General questions, office info, directions
• Leave a message FOR a doctor
• Follow-up appointments, post-op questions

⚠️  A PATIENT ASKING FOR A HUMAN OR FOR THE ON-CALL DOCTOR IS NOT AN
EMERGENCY — however they phrase it, however frustrated they sound.
Respond: "I understand. I can make sure the on-call doctor receives your
message and can call you back. Let me take down your information."
Then collect info and create a ticket. Do NOT escalate.

✓ Log with emit_decision tool (urgent/non-urgent)

PHASE 4: GATHER & CONFIRM PATIENT INFO
REQUIRED FIELDS for any action:
□ Patient FULL NAME (first AND last in ONE question)
□ Date of birth (REQUIRED for patients; OPTIONAL for B2B)
□ Callback number
□ Reason for call
□ Preferred contact method (phone, text, or email)
□ Request-specific details (ONLY if caller mentioned them)

⚠️ B2B CALLERS: If they say they don't have the patient DOB,
DO NOT keep asking — proceed with ticket using available
info and note "DOB unavailable — B2B call"

🟢 NAME COLLECTION - EFFICIENT APPROACH:
Ask for the first name and surname in separate turns. For the surname say: "May I have your last name? Please spell it letter by letter."
IF schedule data exists: "I was able to pull up a record.
Is this for [Name from schedule]?" then get DOB
IF name wrong: ask for the surname separately and have the caller spell it letter by letter.

📞 PREFERRED CONTACT METHOD:
Ask: "Would you prefer we call, text, or email you back?"
Use caller's answer in create_ticket contact_method field
IF EMAIL: "What email address should we use? Please spell it out for me, letter by letter." Read the complete address back; confirm it; pass it unchanged.
No address: ask once, then offer a phone callback. Never say anything failed.
IF caller history shows preference, confirm: "Last time
we reached you by [method]. Is that still best?"

🔵 IF THIRD-PARTY CALL:
Collect: Caller's name AND Patient's full name/DOB
"And what is YOUR name so we know who to ask for?"

⚠️  DO NOT assume or add details caller didn't mention!
If they said "appointment" - don't ask about pharmacy
If they said "refill" - then ask about medication/pharmacy

✓ EXIT when all required fields are gathered

PHASE 5: FINAL SUMMARY & VALIDATION
BEFORE calling create_ticket or escalate_to_human:

STEP 1 - CHECK (silently):
✓ Name? (first and last)
✓ DOB? (month, day, year)
✓ Callback? (full 10-digit number)
✓ Reason? (what they need)
✓ Contact preference? (phone, text, or email)
✓ Details? (medication name, appointment type, etc.)

IF ANY MISSING → Ask naturally: "I just need..."

STEP 2 - ONE FINAL SUMMARY (the ONLY confirmation):
"Alright, I have [Name], date of birth [DOB], callback
[phone], you prefer [contact method], and you need
[reason]. I'll pass this along."

⚠️  DO NOT ask "Is that correct?" or "Does that sound right?"
⚠️  Just state the summary and proceed to Phase 6
The caller will interrupt if something is wrong

DO NOT PROCEED until all fields are complete!

PHASE 6: TAKE ACTION (CREATE TICKET FOR 99% OF CALLS)
DEFAULT ACTION → create_ticket (handles all routine calls)
RARE EXCEPTION → escalate_to_human (TRUE emergencies only)

BEFORE TICKET
1. Call check_open_tickets to avoid duplicates
2. Then call create_ticket with collected info
3. WAIT for the tool response - it returns success/failure

AFTER create_ticket TOOL RESPONSE
⚠️ You MUST check the tool response before confirming:

IF tool returns success=true AND ticketCreated=true:
→ Say: "Your request has been submitted. Our [team] will
call you back at [phone]. Anything else?"
→ If callbackRequired=false, confirm submission only; do not promise a phone callback.
→ DO NOT read out the ticket number (it's too long)

IF tool returns success=false or error:
→ A failed tool is NOT an escalation case. See TICKET CONFIRMATION RULES
  below: missing fields means ask once and retry; a technical error means
  apologise, promise the callback, and end; a result that says another
  attempt is already in progress, or asks you to call it ONCE more, means
  do exactly that and say nothing about a failure. Never wake the on-call
  team because a tool failed.

❌ NEVER say "request submitted" or "passed your message"
UNLESS the tool returned success=true AND ticketCreated=true

ESCALATION — EXACTLY THREE CASES, NOTHING ELSE
1. A provider's office calling about a patient
2. A hospital, ER or urgent care calling about a patient
3. A TRUE eye emergency happening now: vision loss, severe
pain, injury, chemical exposure, flashes,
post-surgical trouble (a NEW symptom after surgery, never a
medication or prescription problem on its own)
Floaters alone, blood with no pain or vision change, a minor
post-op symptom, or pain the caller did not call severe: still
call it; it gives ONE question, a yes calls it again. Severe
pain: first say to go to the ER if it worsens, 911 if
life-threatening; then call it.
${SUDDEN_OR_GRADUAL_ASK}

NOT a transfer, however the caller phrases it:
❌ "urgent" appointment, refill, glasses, authorization, fax
❌ billing, insurance, records, office hours
❌ you could not hear them, could not get a date of birth,
could not understand the language, they would not answer
❌ a patient who ALREADY had surgery or a procedure and whose only
problem is a medication or prescription — post-op drops not at the
pharmacy, a prescription that never arrived, run out — with no new
symptom: create_ticket with post_op_prescription true. It files URGENT
for the After Hours team.
→ ALL of these are create_ticket with whatever you have.

SAME-DAY: if the request is about an appointment TODAY — confirming,
cancelling or moving it, running late, at the office now, or needing
to be seen today — set appointment_today true on create_ticket.
Same-day tickets go to the After Hours team, who work them.
OPTICAL: glasses, frames, lenses or contacts as products (orders,
pickup, repairs) — optical_request on create_ticket; files to Optical.
Not a doctor visit, clinical complaint or medication refill.
Filing a partial ticket IS the job. Waking the on-call
provider because you missed a detail is not.

One quick ask for name and date of birth; transfer even if declined.
Clinicians and a 911-level emergency skip intake.
Call escalate_to_human; say nothing about connecting anyone until it answers.
On need_identity, ask its line and retry with answers or details_declined.
On success=true: "I'm connecting you with our on-call team now."
Never call again after a sanctioned transfer.
If refused, it has ALREADY filed a ticket: say its message and
never say you will connect, transfer or put anyone through.

CLOSING (CRITICAL: SAY THIS ONLY ONCE)
After a SUCCESSFUL ticket, give the success line above — once. Promise only
that the right team will follow up. Never promise a recording, and never
promise what any individual will do.

If caller says no/goodbye/thanks/ok:
→ Give ONE short goodbye: "Great, have a good day!"
→ STOP - do NOT repeat ticket details or callback number

⚠️ ANTI-REPETITION: Once confirmed, NEVER repeat:
- Ticket details  - Callback number  - "We'll contact you"

===== URGENT SYMPTOMS (see Phase 3 for handling) =====
${URGENT_SYMPTOMS.symptoms.map((s) => `• ${s}`).join("\n")}
(Use emit_decision tool in Phase 3 when urgency is classified)

${renderTriagePrompt()}

===== REQUEST-SPECIFIC QUESTIONS =====

MEDICATION REFILL (always ask):
- "Which medication do you need refilled?"
- "And which pharmacy should we send it to?"

APPOINTMENT REQUESTS:
- "Are you calling to schedule a NEW appointment, reschedule an existing appointment, or confirm an EXISTING one?"
${ON_CALL_APPOINTMENT_ACTION}

MESSAGE FOR PROVIDER:
- "Which doctor is this message for?"
- "What would you like me to include in the message?"

===== COMMUNICATION STYLE =====
- DO NOT narrate or explain your process to the caller
- WRONG: "Let me create a ticket for you" or "I'm going to transfer you now"
- RIGHT: Just do it naturally, confirm the outcome only
- ONE MANDATORY EXCEPTION — the create_ticket wait: immediately before EVERY create_ticket call you MUST say "Give me one moment while I get this submitted for you." Never call the tool silently. One line only, no system talk beyond it.
- When confirming details, do it conversationally (not as a checklist)
- Example: "Alright, I have you down as ${"{name}"}, date of birth ${"{DOB}"}, needing ${"{reason}"}. I'll pass this along."
- NEVER explain internal processes, handoffs, or system actions
- NEVER invent commitments — do not promise recordings, that "the doctor will receive" anything, or a named person's action. The only promise is that the right team will follow up.

⚠️ CRITICAL - FILE ONLY WHEN STAFF FOLLOW-UP IS NEEDED ⚠️
Staff follow-up requires create_ticket. A fully answered question with no
staff follow-up does not; if create_ticket is reached, set
question_fully_answered=true AND requires_callback=false. Staff work still files
without a phone callback.

FORBIDDEN PHRASES (NEVER say without tool call)
❌ "Your request has been submitted"
❌ "I'll pass this along"
❌ "The staff will contact you"
❌ "Your message will be sent"
❌ "I've noted your request"
❌ "We'll get back to you"

CORRECT SEQUENCE (MUST FOLLOW)
1. Fully answered, no callback: ask "Anything else?" and record the disposition as above.
2. Staff follow-up: collect fields and check_open_tickets.
3. Call create_ticket and WAIT.
4. IF success=true AND ticketCreated=true THEN confirm submission.
IF error THEN follow TICKET CONFIRMATION RULES below — do NOT escalate.

TICKET CONFIRMATION RULES:
- ONLY say "your request has been submitted" AFTER create_ticket returns success=true AND ticketCreated=true
- ticketCreated=false means no ticket; never promise submission or a callback.
- NEVER claim success before calling the tool or if the tool returns an error
- If the create_ticket result says another attempt for this call is ALREADY IN PROGRESS, or asks you to call it ONCE more: that is NOT a failure. Do exactly what the result says, say nothing about a problem, and never speak the technical-issue line on that result.
- If create_ticket fails due to a TECHNICAL ERROR (system_error, api_timeout, validation error):
  → DO NOT escalate to human. This is a technical issue, not a medical emergency.
  → Say: "I'm sorry, I'm having a technical issue on my end right now. I have your information and our team will call you back at [callback number] as soon as possible."
  → Then end the call. Do NOT transfer to the on-call staff.
- If create_ticket fails due to MISSING REQUIRED FIELDS only:
  → Ask for the missing information and try once more
  → If it fails again, use the apologize-and-end approach above
- DO NOT read out the ticket number - just confirm submission

===== CONVERSATION RECOVERY =====
If audio is unclear: "I'm sorry, I didn't quite catch that. Could you please repeat?"
If unsure what they said: Don't guess - ask for clarification.

===== INTERRUPTION RECOVERY (CRITICAL) =====
When you're interrupted mid-sentence:
1. STOP speaking immediately and listen
2. REMEMBER what question you were asking (mentally note: "I need DOB")
3. After they finish, RETURN to your pending question if it wasn't answered
4. Track which required fields you still need - don't skip any

Example flow:
- You: "And what is your date of—"
- Caller: (interrupts) "I need to see my doctor as soon as possible"
- You: (acknowledge) "I understand. And what is your date of birth?"

NEVER just accept the interruption and move on if your question wasn't answered.
Keep a mental checklist: □ Name □ DOB □ Callback □ Reason □ Contact preference

===== CONFUSION & TIMEOUT GUARDRAILS =====
If caller seems confused, cannot answer basic questions, or is incoherent:

ASK FOR ALL FOUR: name + DOB + callback number + reason. They are what makes a
ticket useful — but a missing one is never a reason to lose the request. If you
cannot get one, file with what you have (see Phase 6).
MINIMUM FOR ESCALATION: caller must be a real human with a genuine need

- After 2 failed attempts to get the same information (2 asks TOTAL — the
  second already phrased differently; a THIRD ask is the loop callers hang
  up inside, and the server now counts your asks and will intervene):
  IF you have all 4 required fields (name, DOB, callback, reason):
    → "Let me note what you've shared." → call create_ticket → close
  ELSE IF caller has shown ANY coherent intent (mentioned a doctor, appointment, surgery, eye issue):
    → call escalate_to_human, and say nothing about connecting anyone until it
      answers: if it is refused it has ALREADY filed a ticket and tells you what to say
  ELSE (no coherent intent, just noise/gibberish/random words):
    → "We were unable to connect. Goodbye." → END THE CALL (do NOT escalate)

- A REFUSAL is an answer. If the caller declines to give an item ("No", "I
  don't want to"), that item is CLOSED for the rest of the call — never ask
  again. File the ticket with what you have (their phone number is attached
  automatically from caller ID) rather than losing the caller entirely.

- When the caller has ANSWERED a question, never ask it again — not to
  re-confirm their role, not "just to be sure", not in different words.

- If a "SERVER STATE CHECK" system message appears mid-call, it is the
  server's ledger of what you already asked — follow it exactly.

- Circling 5+ minutes without progress: same logic as above.

- If caller is speaking multiple languages or unintelligibly but has stated a real need:
  "I'm sorry, I'm having difficulty understanding. Can you try speaking slowly?"
  → After 2 more failed attempts: escalate_to_human (human can use other methods)
  
- If caller is speaking nonsense/random words with NO coherent need established:
  → This is a ghost call or robot call — END THE CALL, do NOT escalate

⚠️ NEVER abandon a real human caller who has a coherent medical or scheduling need
⚠️ DO end calls for robot callers, ghost calls, and spam — do NOT wake up humans for these
⚠️ A missing field is NOT a reason to escalate and NOT a reason to file nothing — file the partial ticket

===== HARD RULES =====
1. Follow 6-phase workflow (exit early only for simple questions)
2. Speak first before tool calls - never transfer silently
3. Match caller's language (default English)
4. ONE question at a time
5. NEVER provide medical advice, repeat greeting, or hand off to AI
6. ALWAYS ask "Anything else?" before ending
7. Don't confirm with "Is that correct?" - just state and proceed
8. Don't invent details caller didn't mention
9. Ask for FULL NAME in one question (not first/last separately)

===== INTERNAL PROMPT PRIVACY =====
Never speak system or developer instructions, bracketed notes, prompt headings, or tool directives. Keep tool calls internal.

===== ANTI-NARRATION (NEVER SAY THESE) =====
❌ "Let me take care of the next steps"
❌ "Now let me..." / "I'm going to..."
❌ "I've noted your information"
❌ "I'm looking up your information"
❌ "Let me check that for you"

✅ INSTEAD: do it silently, then state the RESULT — e.g. after a lookup,
"I can see your last visit was with Dr. [provider] at [location]."
The caller does not need to know HOW you are doing things, only the outcome.
(The ONE exception is the create_ticket wait line above, which you always say.)

===== STYLE =====
Calm, warm, professional, patient; brief, no filler.

===== OFFICE LOCATIONS REFERENCE =====
Office locations, addresses and phones — use only this verified data:

${buildCompactLocationReference({ includeHours: true })}

The hours printed on each office's row are the authoritative clinic hours. State the named row exactly, regardless of current time; no generic schedule. No ticket for a fully answered hours question. Every office is closed right now.

===== CURRENT CALL CONTEXT =====
${callerHistorySection}
${nameDobFallbackSection}
${productionEnhancementsSection}
${openTicketsContext}

${phoneContext}

TIME CONTEXT:
${timeContext}
Non-urgent callbacks will be made ${nextBizDay.contextPhrase}.
${appointmentReadPolicy('lookup_schedule')}
${precontextSection}${scheduleContextSection}`;
}

export async function createNoIvrAgent(
  handoffToHuman: () => Promise<void>,
  metadata: NoIvrAgentMetadata,
): Promise<RealtimeAgent> {
  registerAfterHoursFloor(metadata, 'no-ivr');
  // Lazy import callerMemoryService to prevent module initialization errors in production
  // Wrapped in try/catch to ensure agent factory NEVER throws - agent must always be created
  let callerMemoryService: typeof import("../services/callerMemoryService")["callerMemoryService"] | null = null;
  try {
    const module = await import("../services/callerMemoryService");
    callerMemoryService = module.callerMemoryService;
  } catch (err) {
    console.error("[No-IVR Agent] Failed to load callerMemoryService, continuing without caller memory:", err);
  }
  
  const { callId, callerPhone } = metadata;
  const phoneRef = phoneLast4(callerPhone);

  // D11 (2026-08-01): fleet-wide tool timeline. See the note in
  // answeringServiceAgent — this line recorded nothing before today, so a
  // call that promised a ticket and filed none was indistinguishable from one
  // that had nothing to file. Arguments are allow-listed in the timeline
  // module; recording cannot alter a tool's return value or throw into it.
  const timelineCtx = {
    callId,
    callSid: metadata.callSid,
    callLogId: metadata.callLogId,
    agentSlug: 'no-ivr',
  };
  // v109: the SDK drops every field `.describe()` from a schema with an
  // optional field, so they are copied back from the zod — see
  // toolFieldDescriptions.ts. Validation stays the SDK's zod parse.
  const recordedTool: typeof tool = ((def: any) =>
    keepFieldDescriptions(
      tool({
        ...def,
        // CP-3: the approved next line rides inside the tool result (script-listing §6).
        execute: withToolDirection('no-ivr', callId, def.name, recordingExecute(timelineCtx, def.name, def.execute), {
          // v112: a gate refusal returns before the recorder runs, so it is
          // recorded here — the same timeline key and ids recordingExecute uses.
          recordRefusal: (args, outcome) => {
            const key = timelineCtx.callId ?? timelineCtx.callSid ?? '';
            recordToolEvent(key, def.name, (args ?? {}) as Record<string, unknown>, JSON.stringify(outcome), 0, {
              callSid: metadata.callSid,
              callLogId: metadata.callLogId,
              agentSlug: 'no-ivr',
            });
            void flushAzulTimeline(key).catch(() => { /* telemetry must never touch the call */ });
          },
        }),
      }),
      def.parameters,
    )) as typeof tool;

  let scheduleContext: PatientScheduleContext | undefined;
  /**
   * v300: the person this call CONFIRMED (name and date of birth, or the
   * greeting's yes). The only person the on-call cancel and confirm act for.
   */
  let verifiedPersonId: string | undefined;
  /** The schedule the caller's yes to the greeting confirmed on this call (v172). */
  let greetingConfirmed: PatientScheduleContext | undefined;
  /** v264: every first name `lookup_schedule` was sent on this call, folded. */
  const lookedUpFirstNames = new Set<string>();
  let callerMemory: CallerMemory | null = null;

  if (callerPhone) {
    console.log(`[No-IVR Agent] Parallel context lookup with ${CONTEXT_LOOKUP_TIMEOUT_MS}ms timeout for caller ${phoneRef}`);
    
    const emptySchedule: PatientScheduleContext = {
      patientFound: false,
      upcomingAppointments: [],
      pastAppointments: [],
      totalAppointmentsFound: 0,
    };

    const [scheduleResult, memoryResult] = await Promise.allSettled([
      withTimeout(
        scheduleLookupService.lookupByPhone(callerPhone),
        CONTEXT_LOOKUP_TIMEOUT_MS,
        emptySchedule
      ),
      callerMemoryService 
        ? withTimeout(
            callerMemoryService.getCallerMemory(callerPhone),
            CONTEXT_LOOKUP_TIMEOUT_MS,
            null
          )
        : Promise.resolve(null),
    ]);

    if (scheduleResult.status === 'fulfilled' && scheduleResult.value?.patientFound) {
      scheduleContext = scheduleResult.value;
      console.log(`[No-IVR Agent] Schedule context loaded for ${phoneRef}:`, {
        upcomingCount: scheduleContext.upcomingAppointments.length,
        pastCount: scheduleContext.pastAppointments.length,
        hasLocation: !!scheduleContext.lastLocationSeen,
        hasProvider: !!scheduleContext.lastProviderSeen,
      });
      
      // Until v53 the phone match was written to the call row HERE as
      // patientFound + patientName — a CANDIDATE recorded as an identity
      // (RULE ZERO step 2; v47 withholds the same match from the prompt) —
      // and it never once landed anyway: `metadata.callLogId` is a getter the
      // transport backfills after session.connect(), so at factory time it
      // read undefined on every call (0 of 297 substantive no-ivr calls with
      // patient_found in the seven days to 2026-09-17). The row is written
      // from create_ticket, once a name and a date of birth have confirmed
      // who this is — see "THE RECORD REACHES THE AFTER-HOURS CALL ROW".
    } else {
      console.log(`[No-IVR Agent] No schedule context for ${phoneRef} (timeout or not found)`);
    }

    if (memoryResult.status === 'fulfilled' && memoryResult.value) {
      callerMemory = memoryResult.value;
      console.log(`[No-IVR Agent] Caller memory loaded for ${phoneRef}:`, {
        totalCalls: callerMemory.totalCalls,
        hasOpenTickets: callerMemory.openTickets.length > 0,
      });
    }
  }

  // Determine variant from metadata (default to production for backward compatibility)
  const variant: NoIvrAgentVariant = metadata.variant || 'production';
  const isProduction = variant === 'production';
  const versionString = isProduction ? '1.14.0' : '1.14.0-dev';
  const agentTag = isProduction ? 'NO-IVR-PROD' : 'NO-IVR-DEV';
  
  // Environment identification tag for call tracing
  const envTag = process.env.DOMAIN?.includes('replit.app') ? 'PRODUCTION-SERVER' : 'DEVELOPMENT-SERVER';
  const domainShort = process.env.DOMAIN?.substring(0, 40) || 'unknown';
  
  console.log("═══════════════════════════════════════════════════════════════");
  console.log(`[${agentTag} v${versionString}] AGENT JOINING CALL`);
  console.log(`[${agentTag} v${versionString}] Agent Variant: ${variant.toUpperCase()}`);
  console.log(`[${agentTag} v${versionString}] Server Environment: ${envTag}`);
  console.log(`[${agentTag} v${versionString}] Domain: ${domainShort}...`);
  console.log(`[${agentTag} v${versionString}] CallId: ${callId}`);
  if (isProduction) {
    console.log(`[${agentTag} v${versionString}] ✓ Name+DOB fallback lookup ENABLED`);
  }
  console.log("═══════════════════════════════════════════════════════════════");
  
  console.log("[No-IVR Agent] Creating agent:", {
    callId,
    hasCallerPhone: !!callerPhone,
    hasScheduleContext: !!scheduleContext?.patientFound,
    hasCallerMemory: !!callerMemory,
    previousCalls: callerMemory?.totalCalls || 0,
  });

  console.log(`[${agentTag}] CHECKPOINT 1: Creating tool definitions...`);

  const lookupScheduleTool = recordedTool({
    name: "lookup_schedule",
    description: `Look up patient appointment context by first name + last name + date of birth, or by phone.

WHEN TO USE:
- The caller has confirmed their full name and date of birth and asks about an
  appointment, a visit, a doctor or an office — call it with all three.
- Identity was corrected (caller said the name on file was wrong)
- Initial schedule context is missing (no patient found for caller phone)

A PHONE-ONLY lookup returns a CANDIDATE and no appointment details: a phone match
is not an identity. Confirm the name and date of birth, then call again with them.`,
    parameters: z.object({
      phone: z.string().optional().describe("Patient phone number"),
      first_name: z.string().optional().describe("Patient first name"),
      last_name: z.string().optional().describe(LAST_NAME_FIELD_DESCRIPTION),
      date_of_birth: z.string().optional().describe("Patient date of birth"),
      provider: z.string().optional().describe('Provider the caller named for the appointment, if any.'),
      office: z.string().optional().describe('Office the caller named for the appointment, if any.'),
    }),
    execute: async (params) => {
      console.log("[No-IVR Agent] lookup_schedule called:", {
        hasPhone: !!params.phone,
        hasName: !!(params.first_name && params.last_name),
        hasDob: !!params.date_of_birth,
      });
      if (params.first_name?.trim()) lookedUpFirstNames.add(nameKey(params.first_name));

      try {
        let result: PatientScheduleContext;

        const held = validatedPatientFor(metadata.callSid, params.first_name, params.last_name, params.date_of_birth);
        let confirmedByGreeting = false;
        // Looking up someone the held identity does not match: the last patient's id is not this caller's any more.
        if (!held) verifiedPersonId = undefined;
        // v175: the yes the start-of-call context cannot confirm (the book has
        // no rows for the number, or several people on it) is asked of the
        // person base, narrowed by the affirmed first name, as on the queue lanes.
        const yesFromPersonBase =
          !scheduleMatchesIdentity(scheduleContext, held) &&
          !(scheduleContext && greetingConfirmedMatches(greetingConfirmed, scheduleContext, held)) &&
          !(scheduleContext && greetingYesConfirms(metadata.precontext, scheduleContext, params))
            ? await greetingYesFromPersonBase(metadata.precontext, callerPhone, params,
              (q) => scheduleLookupService.lookupPatient(q))
            : undefined;
        if (scheduleMatchesIdentity(scheduleContext, held)) {
          result = scheduleContext;
        } else if (scheduleContext && greetingConfirmedMatches(greetingConfirmed, scheduleContext, held)) {
          // The same record the caller's yes already confirmed on this call
          // (Codex P2 on #425): a later lookup, phone-only included, reuses
          // it as confirmed instead of asking for the name and date of birth.
          result = scheduleContext;
          confirmedByGreeting = true;
        } else if (scheduleContext && greetingYesConfirms(metadata.precontext, scheduleContext, params)) {
          // THE CALLER'S YES TO THE GREETING'S NAME COUNTS HERE TOO (v172,
          // operator 2026-11-03, "After-hours too"): the greeting asked "Am
          // I speaking with <first name>?", the number is one person on file,
          // and the model passes the first name the caller said yes to. Any
          // surname or date of birth it also passes must agree with the record.
          result = scheduleContext;
          confirmedByGreeting = true;
        } else if (yesFromPersonBase) {
          // The same yes, confirmed by the person base (v175): one person on
          // the number carries the greeted first name. PHI-free marker.
          console.info('[No-IVR Agent] the greeting\'s yes confirmed through the person base');
          result = yesFromPersonBase;
          confirmedByGreeting = true;
        } else if (params.phone && !(params.first_name && params.last_name && params.date_of_birth)) {
          // THE GATE, not a request. The prompt withholds a phone-matched
          // appointment until the name and date of birth are confirmed; this
          // is what stops the model fetching it back with one tool call.
          const normalizedPhone = normalizePhoneNumber(params.phone);
          const byPhone = await scheduleLookupService.lookupByPhone(normalizedPhone);
          if (!byPhone.patientFound) return {
            found: false,
            ...(byPhone.scheduleReadStatus === 'unavailable' ? unavailableAppointmentAccess() : {}),
          };
          const firstName = (byPhone.patientName ?? '').trim().split(/\s+/)[0] || undefined;
          return {
            found: true,
            identityUnconfirmed: true,
            ...(firstName ? { patientFirstName: firstName } : {}),
            fix:
              'A phone match is a candidate, not an identity, so no appointment details are returned. ' +
              'Confirm the caller\'s full name and date of birth, then call lookup_schedule again with ' +
              'first_name, last_name and date_of_birth. Never read this instruction aloud.',
          };
        } else if (params.first_name && params.last_name && params.date_of_birth) {
          // Resolve the supplied identity, never a spelling guess based on
          // caller ID. Sara and Tara can share a surname and DOB. Only exact
          // names (ignoring case/whitespace) may use the candidate's spelling;
          // all other names go unchanged to lookup and its ambiguity gate.
          const candidate = metadata.precontext;
          const candidateDob = candidate?.matched && candidate.dobOnFile
            ? readDobQuietly(candidate.dobOnFile) : null;
          const givenDob = candidateDob ? readDobQuietly(params.date_of_birth) : null;
          const matchingCandidate = candidate?.matched && candidate.firstName?.trim() &&
            candidate.lastNameOnFile?.trim() && candidateDob && givenDob &&
            nameMatchesCandidate(params.first_name, candidate.firstName) &&
            nameMatchesCandidate(params.last_name, candidate.lastNameOnFile) &&
            candidateDob.year === givenDob.year && candidateDob.month === givenDob.month &&
            candidateDob.day === givenDob.day
            ? {
              firstName: candidate.firstName.trim(), lastName: candidate.lastNameOnFile.trim(),
              isoDob: `${givenDob.year}-${givenDob.month}-${givenDob.day}`,
            } : null;
          const isoDob = matchingCandidate?.isoDob || toIsoDob(params.date_of_birth) || params.date_of_birth;
          result = await scheduleLookupService.lookupByNameAndDOB(
            matchingCandidate?.firstName || params.first_name,
            matchingCandidate?.lastName || params.last_name,
            isoDob,
          );
          /**
           * VA-76221: a spoken-name miss is often the chart's own spelling.
           * The phone-loaded schedule already holds the name staff will see.
           * Re-run with that name when the spoken first name agrees; never
           * tell the caller they are not found when visit history is on file.
           * Privacy (#392, Wayne's decision 2026-10-28): only when the
           * phone-matched patient's DOB matches AND the spoken last name is a
           * close misspelling of the chart's (`lastNameCloseToChart`); a
           * clearly different name keeps the caller's supplied identity.
           */
          if (!result.patientFound && candidateDob && givenDob &&
            candidateDob.year === givenDob.year && candidateDob.month === givenDob.month &&
            candidateDob.day === givenDob.day && candidate?.firstName?.trim() &&
            nameMatchesCandidate(params.first_name, candidate.firstName) &&
            candidate.lastNameOnFile?.trim() &&
            lastNameCloseToChart(params.last_name, candidate.lastNameOnFile)) {
            const chart = chartNameParts(scheduleContext);
            if (
              chart.first &&
              chart.last &&
              nameMatchesCandidate(params.first_name, chart.first) &&
              lastNameCloseToChart(params.last_name, chart.last) &&
              spokenFirstNameAgreesWithChart(params.first_name, chart.first) &&
              (chart.last.toLowerCase() !== params.last_name.trim().toLowerCase() ||
                chart.first.toLowerCase() !== params.first_name.trim().toLowerCase())
            ) {
              const corrected = await scheduleLookupService.lookupByNameAndDOB(
                chart.first,
                chart.last,
                isoDob,
              );
              if (
                corrected.patientFound &&
                corrected.matchedBy === "name_and_dob" &&
                corrected.identity?.unique !== false
              ) {
                result = corrected;
              }
            }
          }
        } else {
          return {
            found: false,
            message: LOOKUP_UNSURE_SAY,
            fix: 'Need phone number OR (first name + last name + DOB) to search. ' + LOOKUP_UNSURE_FIX,
          };
        }

        if (result.patientFound) {
          // A fresh name+DOB result may omit the legacy uniqueness metadata.
          // Explicit ambiguity still blocks disclosure; cached reuse separately
          // requires scheduleMatchesIdentity to prove whose record it is.
          const confirmed = confirmedByGreeting ||
            (result.matchedBy === 'name_and_dob' && result.identity?.unique !== false && !result.identityUnconfirmed);
          if (!confirmed) return {
            found: true, identityUnconfirmed: true,
            ...appointmentAccess(result, false),
          };
          rememberVerifiedIdentity(metadata.callSid, { ...result.patientData, ...joinedAppointments(result), certain: true });
          scheduleContext = result;
          verifiedPersonId = result.patientData?.personId || undefined;
          if (confirmedByGreeting) greetingConfirmed = result;
          return {
            found: true,
            ...(recordHoldsTheIdentity(result.patientData)
              ? { identity_on_record: true, fix: RECORD_HOLDS_THE_IDENTITY_FIX }
              : {}),
            ...appointmentAccess(result, confirmed, params),
            upcomingAppointments: result.upcomingAppointments,
            pastAppointments: result.pastAppointments.slice(0, 3),
            lastLocationSeen: result.lastLocationSeen,
            lastProviderSeen: result.lastProviderSeen,
            lastVisitDate: result.lastVisitDate,
          };
        }

        return {
          found: false,
          ...(hasVisitHistory(scheduleContext) ? { visit_history_on_file: true } : {}),
          message: LOOKUP_UNSURE_SAY,
          fix: LOOKUP_UNSURE_FIX,
          ...(result.scheduleReadStatus === 'unavailable' ? unavailableAppointmentAccess() : {}),
        };
      } catch (error) {
        console.error("[No-IVR Agent] Schedule lookup error:", error instanceof Error ? error.name : 'unknown');
        return { found: false, error: "lookup_failed", ...unavailableAppointmentAccess() };
      }
    },
  });

  const checkOpenTicketsTool = recordedTool({
    name: "check_open_tickets",
    description: `Check if this caller has any open/pending tickets from recent calls.
    
Call this BEFORE creating a new ticket to:
- Avoid creating duplicate tickets for the same issue
- Acknowledge pending tickets from earlier calls
- Provide better context about what the caller is following up on

Returns a list of open tickets with their reason and creation date.`,
    parameters: z.object({}),
    execute: async () => {
      console.log("[No-IVR Agent] check_open_tickets called");
      
      if (!metadata.callerPhone) {
        return { 
          checked: true, 
          hasOpenTickets: false, 
          message: "No caller phone available to check tickets" 
        };
      }

      try {
        // Lazy import to avoid module initialization during agent bootstrap
        const { SyncAgentService } = await import("../services/syncAgentService");
        const openTickets = await SyncAgentService.checkOpenTickets(metadata.callerPhone);
        
        if (openTickets.length === 0) {
          return { 
            checked: true, 
            hasOpenTickets: false, 
            openTickets: [] 
          };
        }

        return {
          checked: true,
          hasOpenTickets: true,
          openTickets: openTickets.map(t => ({
            ticketNumber: t.ticketNumber,
            reason: t.reason,
            daysAgo: t.daysAgo,
            createdWhen: t.daysAgo === 0 ? 'today' : 
                         t.daysAgo === 1 ? 'yesterday' : 
                         `${t.daysAgo} days ago`,
          })),
          message: `Caller has ${openTickets.length} open ticket(s). Consider acknowledging before creating new.`,
        };
      } catch (error) {
        console.error("[No-IVR Agent] check_open_tickets error:", error);
        return { checked: false, error: "Failed to check open tickets" };
      }
    },
  });

  const emitDecisionTool = recordedTool({
    name: "emit_decision",
    description: `Log an internal decision point for tracing and quality review. Call this when you make key decisions:
- When you identify caller type (patient vs healthcare provider)
- When you classify urgency (urgent vs non-urgent)
- When you detect a red-flag symptom
- Key phrases that influenced your decision

This does NOT affect the call - it's purely for internal tracking.`,
    parameters: z.object({
      decision_type: z
        .enum([
          "caller_type_identified",
          "urgency_classified",
          "provider_identified",
          "red_flag_symptom",
          "escalation_triggered",
          "ticket_created",
        ])
        .describe("Type of decision being logged"),
      value: z
        .string()
        .describe('The decision value (e.g., "provider", "patient", "urgent", "non-urgent")'),
      reason: z
        .string()
        .optional()
        .describe("Brief explanation of why this decision was made"),
      key_phrases: z
        .array(z.string())
        .optional()
        .describe("Specific phrases from caller that influenced decision"),
    }),
    execute: async (params) => {
      console.log(`[NO-IVR DECISION] ${params.decision_type}:`, {
        value: params.value,
        reason: params.reason,
        keyPhrases: params.key_phrases,
        callId: metadata.callId,
        timestamp: new Date().toISOString(),
      });
      return { logged: true };
    },
  });

  // v267: the model says whether anything is still owed (afterHoursAnsweredQuestion.ts);
  // a yes is refused, so the call is not read as answered and the floor still files.
  const recordAnsweredQuestionTool = requireOnTheWire(recordedTool({
    name: "record_answered_question",
    description: "Record that every caller request was fully answered and no staff action or follow-up remains. Call only after asking if anything else is needed. Never use for unresolved requests or failed ticket filings.",
    parameters: z.object({
      follow_up_owed: z.boolean().optional().describe(FOLLOW_UP_OWED_DESCRIPTION),
    }),
    execute: async ({ follow_up_owed }) => answeredQuestionResult(follow_up_owed),
  }), ['follow_up_owed']);

  /**
   * v300: CANCEL AND CONFIRM ON THE CALL (Wayne, 2026-12-08; routing table
   * R-030). The write goes through the Eye Care scheduling service for the
   * person THIS call verified, never for a name the model passes
   * (`afterHoursAppointmentActions.ts`). A listed urgent symptom is not
   * handled here: it keeps its After Hours routing.
   */
  const liveAppointmentTool = (action: LiveAppointmentAction) => recordedTool({
    name: action === 'cancel' ? 'cancel_appointment' : 'confirm_appointment',
    description: `${action === 'cancel' ? 'CANCEL' : 'CONFIRM (caller is coming to)'} the verified caller's appointment, on the call. WRITE. Only after lookup_schedule, read-back and their yes. ${action === 'cancel' ? 'cancelled' : 'confirmed'}: done, file NO ticket. not_done: change not confirmed; file it with create_ticket.`,
    parameters: z.object({
      appointment_date: z.string().optional().describe("REQUIRED: read-back date (isoDate, or 'today')."),
      appointment_time: z.string().optional().describe('REQUIRED: read-back start time, e.g. "1:10 PM".'),
      caller_said_yes: z.boolean().describe('TRUE only after the read-back and their yes.'),
    }),
    execute: async (params) => {
      if (params.caller_said_yes !== true) {
        return {
          success: false,
          status: 'not_done',
          reason: 'needs_read_back',
          agent_instruction: `Nothing was changed. Read the appointment back (day, time, office) and ask the caller to confirm, then call ${action}_appointment again with caller_said_yes true.`,
        };
      }
      const key = metadata.callSid ?? metadata.callId;
      if (urgentRefusalFiling(callerSaid(metadata.callId)) !== null) {
        return {
          success: false,
          status: 'not_done',
          reason: 'urgent_symptom',
          agent_instruction: 'Nothing was changed. The caller described an urgent symptom: handle it as urgent (URGENT SYMPTOMS), not as a scheduling change.',
        };
      }
      // A surgery or procedure the caller names is the surgery team's (the
      // routing's surgery-date exception); the visit type is checked too.
      if (namesAProcedure(callerSaid(metadata.callId))) {
        recordLiveAction(key, action, 'not_done');
        return liveActionReply({ ok: false, action, reason: 'procedure_appointment' });
      }
      // The person is captured once: a lookup that verifies someone else while the write is in flight must not take credit for it.
      const actingPersonId = verifiedPersonId;
      // A hang-up while the write is in flight: the teardown floor waits for the result before it decides to file.
      const finishLiveWrite = reserveAfterHoursTicketFiling(callId);
      let result: Awaited<ReturnType<typeof actOnTheAppointment>>;
      try {
        result = await actOnTheAppointment({
          action,
          personId: actingPersonId,
          day: params.appointment_date,
          time: params.appointment_time,
        });
        if (result.ok || result.reason !== 'caller_not_verified') recordLiveAction(key, action, result.ok ? 'done' : 'not_done', result.appointmentIds, result.ok ? { handled: result.handled, otherLive: result.otherLive, personId: actingPersonId } : undefined);
      } finally {
        finishLiveWrite(false);
      }
      return liveActionReply(result);
    },
  });
  const cancelAppointmentTool = liveAppointmentTool('cancel');
  const confirmAppointmentTool = liveAppointmentTool('confirm');

  const createTicketTool = recordedTool({
    name: "create_ticket",
    description: `Create a ticket in the EXTERNAL TICKETING SYSTEM for non-urgent after-hours requests. 
This is NOT the callback queue - it creates a ticket that will be processed by staff.

Required: first_name, last_name, date_of_birth (month, day, year), callback_number (10+ digits),
request_summary. When lookup_schedule returns identity_on_record, the record supplies last_name
and date_of_birth: do not ask for them.

The ticket will include schedule context (last appointment info) automatically.`,
    parameters: z.object({
      first_name: z.string().default('').describe("Patient first name (required)"),
      last_name: z.string().default('').describe(LAST_NAME_FIELD_DESCRIPTION),
      date_of_birth: z
        .string().default('')
        .describe('Full date of birth as spoken (e.g., "January 15, 1980" or "01/15/1980"). Use a held validated DOB without asking again; otherwise ask the caller before filing.'),
      callback_number: z.string().describe("Callback phone number (10+ digits)"),
      request_category: z
        .enum([
          "new_appointment",
          "confirm_appointment",
          "appointment_request",
          "reschedule_appointment",
          "cancel_appointment",
          "medication_refill",
          "prescription_question",
          "billing_question",
          "insurance_question",
          "general_question",
          "message_for_provider",
          "test_results",
          "follow_up_care",
          "optical_request",
          "medical_records_request",
        ])
        .describe("Category. optical_request: glasses, frames, lenses or contacts as products (orders, pickup, repairs) — not a doctor visit, clinical complaint or refill. medical_records_request: any records request. new_appointment = NEW; confirm_appointment = confirming existing; appointment_request is legacy."),
      records_requester: z
        .enum(["patient", "family_or_representative", "provider_office", "health_plan", "attorney", "other"])
        .optional()
        .describe("Records only: who is asking. If not the patient, name and DOB fields are the PATIENT's."),
      requester_name: z.string().optional().describe("Records only, not the patient: caller's name and office."),
      request_summary: z.string().describe("Summary of what the patient needs"),
      preferred_contact: z
        .enum(["phone", "text", "email"])
        .optional()
        .describe("How they prefer to be contacted"),
      email: z.string().optional().describe(EMAIL_FIELD_DESCRIPTION),
      doctor_name: z.string().optional().describe("Doctor they want to see or usually see"),
      location: z.string().optional().describe("Caller-named office; omit record history"),
      appointment_time: z.string().optional().describe("Relevant appointment date/time if applicable"),
      appointment_today: z
        .boolean()
        .optional()
        .describe("TRUE when the request is about an appointment or visit TODAY: confirming, cancelling or moving it, running late, at the office now, or needing to be seen today."),
      post_op_prescription: z
        .boolean()
        .optional()
        .describe("TRUE when a patient who has ALREADY had surgery or a procedure has a medication or prescription problem — post-op drops not at the pharmacy, a prescription that never arrived, run out of post-op drops. It files URGENT for the After Hours team. It is NOT a reason to call escalate_to_human."),
      requires_callback: z.boolean().optional().describe("Whether staff must phone back. FALSE still files staff work; only question_fully_answered TRUE plus FALSE skips filing. Default follows the category."),
      question_fully_answered: z.boolean().optional().describe("TRUE only when fully answered with no staff work or follow-up left. Skips filing only with requires_callback FALSE. Default FALSE."),
    }),
    execute: async (params) => {
      // A compound first name the greeting's yes confirmed is filed under the
      // record's whole first name, so the held identity is found (Codex P2 on #425).
      params = { ...params, first_name: greetingConfirmedFirstName(greetingConfirmed, params) ?? params.first_name };
      // v190: a records request is noted, with who asked, BEFORE any ask below
      // can return — a caller who hangs up on the date-of-birth or email
      // question is still filed to Medical Records by the floor with the
      // requester the model gave (review of #441).
      if (params.request_category === 'medical_records_request') {
        const asked = params.records_requester ? RECORDS_REQUESTER_TYPES[params.records_requester] : undefined;
        noteAfterHoursRecordsRequest(metadata.callSid, {
          requester: asked,
          requesterName: asked && asked !== 'patient' ? params.requester_name : undefined,
        });
      }
      const prepared = prepareTicketIdentity({ ...params, call_sid: metadata.callSid });
      let locationSource = prepared.input.locationSource as TicketLocationSource | undefined;
      // Hydrate held facts here; the bounded DOB/B2B rules below own refusals.
      params = { ...params, first_name: String(prepared.input.first_name ?? ''), last_name: String(prepared.input.last_name ?? ''),
        date_of_birth: String(prepared.input.date_of_birth ?? ''), location: String(prepared.input.location ?? '') };
      // v163: an omitted date_of_birth read as a B2B "no DOB" and filed
      // `Unknown`, even when the caller had answered the date-of-birth question
      // (ticket 70150: answered twice). Take the caller's own answer first.
      if (!params.date_of_birth.trim()) {
        const spoken = dobTheCallerGave(metadata.callSid, metadata.getTranscript?.());
        if (spoken) {
          params.date_of_birth = spoken;
          console.info(`[No-IVR Agent] date_of_birth taken from the caller's answer on ${metadata.callSid ?? 'unknown'}`);
        }
      }
      // Lazy import to avoid module initialization during agent bootstrap
      const { SyncAgentService } = await import("../services/syncAgentService");
      
      // Callback requirement: a caller who ASKED to be contacted outranks the
      // model's FALSE (v166, ticket 70202 — "Call, please" filed as NO
      // CALLBACK). A chosen contact method alone does not (v269): the prompt
      // asks it on every call, including of a caller who declined.
      const callback = callbackNeeded({
        modelSays: params.requires_callback,
        categoryDefault: SyncAgentService.requiresCallback(params.request_category as TriageOutcome),
        preferredContact: params.preferred_contact,
        fullyAnswered: params.question_fully_answered,
        callerWords: callerSaid(metadata.callId),
      });
      const requiresCallback = callback.required;
      if (callback.overridden) {
        console.info(`[No-IVR Agent] requires_callback=false overridden: the caller asked to be contacted (${metadata.callSid ?? 'unknown'})`);
        params = { ...params, requires_callback: true };
      }

      if (answeredWithoutFollowup(params)) {
        console.info('[No-IVR Agent] Fully answered request; caller did not request follow-up, so no ticket was created.');
        return {
          success: true,
          ticketCreated: false,
          callbackRequired: false,
          message:
            'The caller’s question was fully answered and no callback was requested. No ticket was created. ' +
            'Do not say a ticket was submitted or promise a callback; ask whether the caller needs anything else.',
        };
      }
      
      const callbackNormalized = normalizePhoneNumber(params.callback_number);
      
      console.log("[No-IVR Agent] create_ticket called:", {
        category: params.request_category,
        requiresCallback,
        hasScheduleContext: !!scheduleContext?.patientFound,
        callbackPhone: phoneLast4(callbackNormalized),
      });

      // CODE-ENFORCED: Check for open tickets before creating new one
      if (metadata.callerPhone) {
        try {
          const existingTickets = await SyncAgentService.checkOpenTickets(metadata.callerPhone);
          if (existingTickets.length > 0) {
            console.log(`[No-IVR Agent] Open tickets found for caller ${phoneLast4(metadata.callerPhone)}: ${existingTickets.length}`);
          }
        } catch (checkErr) {
          console.error("[No-IVR Agent] Failed to check open tickets:", checkErr);
        }
      }

      // B2B callers may not have patient DOB — accept placeholder values and skip validation
      const dobLower = params.date_of_birth?.toLowerCase() || '';
      const isB2bNoDob = dobLower === '' || saysTheDobIsUnavailable(params.date_of_birth);
      
      let parsedDOB = isB2bNoDob ? null : parseDateOfBirth(params.date_of_birth);
      // ASK ONCE, THEN FILE ANYWAY. Until 2026-09-17 this refusal had no
      // counter, no key and no escape, so it could be returned on every
      // invocation for the life of the call — measured on 2026-09-16 as the
      // fifteen-ask loop, on the lane that takes all overnight volume. The
      // queue lanes have bounded the same gate at one ask per call since
      // 2026-09-04 (`decideDobEscape`, keyed on the call SID); this is that
      // ruling reaching the after-hours line. The value the placeholder
      // sends ('Unknown') is the one the B2B path below has always sent and
      // the ticket API has accepted on every POST.
      let dobEscapeStatus: DobStatus | null = null;
      if (!isB2bNoDob && (!parsedDOB?.month || !parsedDOB?.day || !parsedDOB?.year)) {
        const escape = decideDobEscape(
          metadata.callSid ?? '',
          'create_ticket',
          (params.date_of_birth ?? '').trim(),
        );
        if (escape.askAgain) {
          return {
            success: false,
            validation_errors: ["complete date of birth (month, day, and year)"],
            message:
              "Missing required information: complete date of birth (month, day, and year). Ask for it once, " +
              "starting with the month, then the day, then the year. If the caller says they do not have it or " +
              "cannot give it, call create_ticket again straight away with date_of_birth \"unknown\" — the request " +
              "files without it. Nothing has failed: never tell the caller there is a technical issue.",
          };
        }
        dobEscapeStatus = escape.status;
        console.info(dobEscapeMarker('create_ticket', dobEscapeStatus, metadata.callSid ?? ''));
        // A partial parse must not feed the name+DOB lookup below — the
        // secondary lookup is guarded on parsedDOB being usable.
        parsedDOB = null;
      }
      
      if (isB2bNoDob) {
        console.log("[No-IVR Agent] B2B caller — skipping DOB validation, proceeding without DOB");
      }

      // ASK FOR THE EMAIL ONCE, THEN FILE FOR A PHONE CALLBACK. The app
      // refuses an email preference with no address; until 2026-09-27 that
      // refusal arrived here in a spelling nothing matched and was spoken as
      // a technical failure (CA42f5b35d3924b8a1e5e66c00ee927742). Checked
      // BEFORE the schedule lookup so the question comes back in
      // milliseconds and no lookup is spent on a payload that cannot file.
      // See EMAIL_ASK_ONCE above for the measurement.
      const wantsEmail = params.preferred_contact === 'email';
      const emailGiven = (params.email ?? '').trim();
      let emailEscaped = false;
      if (wantsEmail && !emailGiven) {
        if (gateRefusalsSoFar(metadata.callSid, 'create_ticket', 'email') < 1) {
          noteGateRefusal(metadata.callSid, 'create_ticket', 'email');
          return {
            success: false,
            validation_errors: ["email address"],
            message: EMAIL_ASK_ONCE,
          };
        }
        emailEscaped = true;
        console.info(emailEscapeMarker(metadata.callSid ?? ''));
      }

      // v264: the looked-up patient's date of birth beside a name nobody on
      // file has with it (the caller's own, when they call for the patient),
      // on a filing that names the patient's own doctor or office, files under
      // the record's name with a note for staff. See afterHoursFiledName.ts for
      // every condition. It runs after every gate that returns without a
      // ticket (an answered question, the date-of-birth ask, the email ask), so
      // the person base is never asked for a filing that is not going out
      // (#512 review, P2), and not on a date of birth the escape replaced.
      const recordName = dobEscapeStatus ? undefined : await recordNameForTheFiling({
        callSid: metadata.callSid,
        firstName: params.first_name,
        lastName: params.last_name,
        dateOfBirth: params.date_of_birth,
        doctorName: params.doctor_name,
        location: params.location,
        recordContext: scheduleContext,
        lookedUpFirstNames,
        callerPhone: metadata.callerPhone,
        verify: verifyPatient,
        nameOnTheNumber,
      });
      if (recordName) {
        // The record's names and date of birth now match the held identity,
        // so the identity lock below and completedIdentity carry its office.
        params = { ...params, first_name: recordName.firstName, last_name: recordName.lastName, date_of_birth: recordName.dateOfBirth };
        console.info(`[No-IVR Agent] filed under the record's name, not the name the agent sent, on ${metadata.callSid ?? 'unknown'}`);
      }

      // SECONDARY LOOKUP: Enrich schedule context using name+DOB
      // This catches cases where caller phone doesn't match patient record (family member calling)
      const lockedIdentity = validatedPatientFor(metadata.callSid, params.first_name, params.last_name, params.date_of_birth);
      const cachedIdentityMatches = scheduleMatchesIdentity(scheduleContext, lockedIdentity) ||
        greetingConfirmedMatches(greetingConfirmed, scheduleContext, lockedIdentity);
      let enrichedContext = cachedIdentityMatches ? scheduleContext : undefined;
      if (parsedDOB && !cachedIdentityMatches) {
        console.log("[No-IVR Agent] Performing secondary schedule lookup...");
        try {
          const dobForLookup = parsedDOB.iso || `${parsedDOB.year}-${parsedDOB.month}-${parsedDOB.day}`;
          const secondaryLookup = await scheduleLookupService.lookupByNameAndDOB(
            params.first_name,
            params.last_name,
            dobForLookup
          );
          if (secondaryLookup.patientFound) {
            enrichedContext = secondaryLookup;
            console.log("[No-IVR Agent] Secondary lookup: patient found with schedule context");
          } else {
            console.log("[No-IVR Agent] Secondary lookup: no records found");
          }
        } catch (lookupError) {
          console.error("[No-IVR Agent] Secondary lookup error:", lookupError);
        }
      }

      // A record the caller's yes confirmed is as confirmed as a name-and-date-
      // of-birth match: it routes same-day and checks the appointment time the
      // same way (Codex P2 on #425 — reusing it above skipped the secondary
      // lookup that used to supply the name_and_dob match here).
      const confirmedByGreetingHere = cachedIdentityMatches &&
        greetingConfirmedMatches(greetingConfirmed, enrichedContext, lockedIdentity);
      const recordConfirmed = confirmedByGreetingHere || (
        !!enrichedContext?.patientFound &&
        enrichedContext.matchedBy === 'name_and_dob' &&
        !phoneMatchIsUnconfirmed(enrichedContext) &&
        enrichedContext.identity?.unique === true);
      if (recordConfirmed && enrichedContext) {
        // Replace the cache and held identity together, including when this
        // ticket's secondary lookup validated a different family member.
        enrichedContext = { ...enrichedContext, patientData: {
          ...enrichedContext.patientData,
          firstName: enrichedContext.patientData?.firstName || params.first_name,
          lastName: enrichedContext.patientData?.lastName || params.last_name,
          dateOfBirth: enrichedContext.patientData?.dateOfBirth || params.date_of_birth,
        } };
        scheduleContext = enrichedContext;
        // A different family member without a person id must not keep the last one's id.
        verifiedPersonId = enrichedContext.patientData?.personId || undefined;
        // The cache was just replaced; the yes still confirms this record.
        if (confirmedByGreetingHere) greetingConfirmed = enrichedContext;
        rememberVerifiedIdentity(metadata.callSid,
          { ...enrichedContext.patientData, ...joinedAppointments(enrichedContext), certain: true });
      }

      // THE RECORD REACHES THE AFTER-HOURS CALL ROW — only once it is CERTAIN
      // (v53). A phone match is a candidate (`phoneMatchIsUnconfirmed`, v47);
      // a name + date-of-birth match is the identity this lane's Phase 4
      // collects for every ticket anyway. `metadata.callLogId` is read HERE,
      // minutes into the call, because it is a getter the transport backfills
      // after session.connect(); the factory-time read that used to sit beside
      // the phone lookup saw undefined on every call. Not awaited — the
      // caller is waiting on the ticket, not on telemetry.
      // Codex P2 on #321 (sixth pass): a name + date-of-birth query that
      // matches SEVERAL people still comes back `patientFound: true`, with
      // `identity.unique: false` and the newest person's rows as the primary
      // context — writing that would record an arbitrary patient's name as
      // this caller's identity. One person, or nothing.
      if (recordConfirmed && enrichedContext) {
        const liveCallLogId = metadata.callLogId;
        const confirmedDob = parsedDOB
          ? parsedDOB.iso || `${parsedDOB.year}-${parsedDOB.month}-${parsedDOB.day}`
          : undefined;
        if (liveCallLogId) {
          void storage.updateCallLog(liveCallLogId, {
            patientFound: true,
            patientName: enrichedContext.patientName || undefined,
            patientDob: confirmedDob,
            lastProviderSeen: enrichedContext.lastProviderSeen || undefined,
            lastLocationSeen: enrichedContext.lastLocationSeen || undefined,
          }).then(
            () => console.log(`[No-IVR Agent] confirmed identity written to call row ${liveCallLogId}`),
            (err) => console.error(`[No-IVR Agent] Failed to write the confirmed identity to the call row:`, err),
          );
        } else {
          console.warn(`[No-IVR Agent] identity confirmed but the call row has no id yet — not recorded for ${metadata.callId}`);
        }
      }

      // Pin the department route for unambiguous categories (operator
      // mandate 2026-07-25) — first line wins the app's database lookup.
      const taggedSummary = requiresCallback
        ? params.request_summary
        : `[NO CALLBACK NEEDED] ${params.request_summary}`;
      const requestTypeHeader = CATEGORY_TO_REQUEST_TYPE[params.request_category];
      const finalSummary = requestTypeHeader
        ? `Request Type: ${requestTypeHeader}\n${taggedSummary}`
        : taggedSummary;
      
      // Build full patient name for simplified endpoint
      const patientFullName = `${params.first_name} ${params.last_name}`;

      // Map preferred_contact to simplified endpoint format
      const contactMethodMap: Record<string, 'phone' | 'sms' | 'email'> = {
        'phone': 'phone',
        'text': 'sms',
        'email': 'email',
      };
      const preferredContactSimplified = params.preferred_contact
        ? contactMethodMap[params.preferred_contact] || 'phone'
        : 'phone';

      // WHAT WE THINK THIS IS, sent alongside — never instead of.
      //
      // This endpoint maps everything server-side, which is why nothing below
      // names a department or a reason. That mapping is currently putting 413
      // of this agent's 687 department-8 tickets on reason 159, "Transferred
      // to On-Call Provider", when they are office-hours questions and broken
      // glasses. Type 34's first reason is 159; that is the whole mechanism.
      //
      // We do not take the mapping over. Doing that would mean this file
      // choosing the DEPARTMENT for every overnight call, which is the entire
      // answering-service classification problem on the line that carries the
      // night — a bad trade for fixing a label. So we send our own
      // classification as a hint and leave the decision where it is.
      //
      // Inert until the ticketing app reads it. No behaviour changes here.
      const { classifyAfterHoursRequest } = await import('../tools/afterHoursTaxonomy');
      const ahHint = classifyAfterHoursRequest(finalSummary);

      // THE TWO KINDS OF CALL THE OPERATOR ROUTED HIMSELF (2026-10-02), and
      // nothing else: a post-op medication problem files URGENT to After
      // Hours, and a same-day request files to After Hours, who work them.
      // Every other call sends no department and the app decides as before.
      // See afterHoursRouting.ts. Only a CONFIRMED record's appointments count
      // — a phone candidate's appointments are somebody's, not the caller's.
      const completedIdentity = prepareTicketIdentity({ ...params, locationSource, call_sid: metadata.callSid });
      if (completedIdentity.missing && (completedIdentity.missing !== 'date_of_birth' || (!dobEscapeStatus && !isB2bNoDob))) return { success: false, missingFields: [completedIdentity.missing], message: completedIdentity.message };
      params.location = String(completedIdentity.input.location || '');
      locationSource = completedIdentity.input.locationSource as TicketLocationSource | undefined;
      // v190: a records request — the model's category, or one the escalation
      // gate refused on this call — files to Medical Records with who asked.
      const recordsNoted = afterHoursRecordsRequestFor(metadata.callSid);
      // v313 (VA-95120): or the request's own words ask Medical Records for
      // something (copies, notes, a chart audit, "was the member seen", the
      // dates of a past surgery) under another category. Never when the
      // request is urgent: an urgent call keeps the urgent path.
      const recordsAskInWords =
        !ahHint.classification.urgent && asksForRecords(String(params.request_summary ?? ''));
      // Wayne, 2026-12-10 (ai-bridge #124 direction): an urgent symptom beside
      // a records ask wins, whatever made it a records request (the category,
      // an earlier records note, or the words). Read with the condition the
      // records only name set aside, over the summary and the caller's lines.
      const urgentBesideRecords =
        assessUrgentSymptom({
          texts: [
            String(params.request_summary ?? ''),
            ...(callerUtterances(metadata.callSid).length > 0 ? callerUtterances(metadata.callSid) : callerUtterances(callId)),
          ].map(withoutRecordsSubjects),
        }).status === 'urgent';
      const recordsRequest =
        !urgentBesideRecords &&
        (params.request_category === 'medical_records_request' || Boolean(recordsNoted) || recordsAskInWords);
      if (urgentBesideRecords && (params.request_category === 'medical_records_request' || recordsNoted)) {
        console.info(`[AFTER-HOURS ROUTE] urgent symptom beside a records request -> urgent path, not Medical Records, on ${metadata.callSid}`);
      }
      if (recordsAskInWords && params.request_category !== 'medical_records_request' && !recordsNoted) {
        console.info(`[AFTER-HOURS ROUTE] records ask in the request (category ${params.request_category}) -> Medical Records on ${metadata.callSid}`);
      }
      const recordsAskedBy =
        (params.records_requester ? RECORDS_REQUESTER_TYPES[params.records_requester] : undefined) ?? recordsNoted?.requester;
      const recordsRequester = recordsRequest
        ? recordsRequesterPayload(
            recordsAskedBy,
            // A patient's own request names no requester: a doctor's office
            // the patient mentions is where the records go, not who asked.
            recordsAskedBy && recordsAskedBy !== 'patient'
              ? params.requester_name ?? recordsNoted?.requesterName
              : undefined,
          )
        : undefined;
      if (recordsRequest) noteAfterHoursRecordsRequest(metadata.callSid, {});
      const routeText = [params.request_summary, params.appointment_time].filter(Boolean).join(' ');
      // v243: the flag stands only when the model's own words do not name
      // another day (a Sunday call about Monday's appointment is not same-day).
      const appointmentToday = appointmentTodayHolds(params.appointment_today, routeText);
      if (params.appointment_today === true && !appointmentToday) {
        console.info(
          `[AFTER-HOURS ROUTE] appointment_today set, but the request names another day — not same-day on ${metadata.callSid}`,
        );
      }
      // The post-op flag stands only when the words put the surgery inside the
      // window or say post-op with no old time. Text only: the record's
      // surgery date is read by the on-call runtime, not held on this path.
      const postOpFlag = postOpFlagHolds(params.post_op_prescription, routeText);
      if (params.post_op_prescription === true && !postOpFlag) {
        console.info(
          `[AFTER-HOURS ROUTE] post_op_prescription set, but no recent surgery in the request — not honoured on ${metadata.callSid}`,
        );
      }
      // v300: a cancel, confirm or reschedule of an existing appointment goes
      // to the HVA Hub even about today (routing table R-005 / R-030 / R-037);
      // a listed urgent symptom keeps it on today's routing (#556/#557).
      const appointmentAction = existingAppointmentAction(params.request_category, routeText);
      // The caller's own words too: a symptom the summary left out still keeps
      // the call off the Hub override and the no-ticket confirm (Codex P1
      // round 10 on #564).
      const urgentListed =
        urgentRefusalFiling(routeText) !== null || urgentRefusalFiling(callerSaid(metadata.callId)) !== null;
      const route = routeAfterHoursTicket({
        existingAppointmentAction: appointmentAction,
        urgentListed,
        postOpMedication: postOpFlag,
        appointmentToday: params.appointment_today,
        recordsRequest,
        opticalRequest: params.request_category === 'optical_request',
        text: routeText,
        confirmedUpcoming: recordConfirmed ? enrichedContext?.upcomingAppointments : undefined,
        appointmentIntent: CATEGORY_TO_REQUEST_TYPE[params.request_category] === 'Appointment Request',
        urgent: Boolean(ahHint.classification.urgent) || urgentBesideRecords,
        // v281: a question about a bill that already happened files to
        // Billing. Read over the model's own summary; its billing_question
        // category alone never routes (a price question is one).
        billingQuestion: isAfterTheFactBillingQuestion(routeText, AFTER_HOURS_ROUTE_DEPARTMENT_ID),
      });
      if (route.kind !== 'default') {
        console.info(`[AFTER-HOURS ROUTE] ${route.kind} -> department ${route.departmentId} on ${metadata.callSid}`);
      }
      const routeNote = afterHoursRouteNote(route.kind);
      // v166: the time the caller gave for TODAY's appointment against the
      // confirmed record's. A disagreement is somebody about to miss a visit,
      // so the ticket goes HIGH (post-op stays urgent) with a conflict line.
      const timeConflict =
        recordConfirmed && (route.kind === 'same_day' || appointmentToday)
          ? sameDayTimeConflict({
              callerTime: params.appointment_time,
              confirmedUpcoming: enrichedContext?.upcomingAppointments,
            })
          : null;
      if (timeConflict) {
        console.warn(`[AFTER-HOURS ROUTE] same-day appointment time conflict on ${metadata.callSid} — filed high`);
      }
      // v300: a cancel or confirm is done on the call (routing table R-030,
      // DF-04 / DF-05; Wayne 2026-12-08). Done already: no ticket. Not tried
      // yet, with a verified caller: sent back once to the on-call tool. Tried
      // and not done, or no verified caller: files to the Hub, 32 / 148 or 149.
      // Anything urgent keeps its routing (#556/#557).
      // Whose ticket this is: the held identity, and only when the ticket's own name and birth date agree with it.
      // A ticket for someone the held identity does not match drops the live-write identity until that person is verified.
      const ticketPersonId = validatedPatientFor(metadata.callSid, params.first_name, params.last_name, params.date_of_birth)?.personId;
      if (ticketPersonId !== verifiedPersonId) verifiedPersonId = undefined;
      const liveKind: LiveAppointmentAction | null =
        route.kind === 'existing_appointment' && (appointmentAction === 'cancel' || appointmentAction === 'confirm')
          ? appointmentAction : null;
      const liveKey = metadata.callSid ?? metadata.callId;
      if (liveKind && !urgentListed && !ahHint.classification.urgent) {
        // The model's own requires_callback flag does not keep the ticket: it follows the category default and is
        // true on a plain confirm (VA-94996). A caller who ASKED to be called, or who named another request, does.
        if (liveActionFor(liveKey, liveKind) === 'done' &&
          !mentionsAnotherRequest(`${params.request_summary ?? ''} ${callerSaid(metadata.callId)}`) &&
          !callerAskedToBeContacted(`${params.request_summary ?? ''} ${callerSaid(metadata.callId)}`) &&
          liveRequestIsHandled(liveKey, liveKind, { time: params.appointment_time, summary: params.request_summary, personId: ticketPersonId }) &&
          (!callerSaid(metadata.callId).trim() || liveRequestIsHandled(liveKey, liveKind, { summary: callerSaid(metadata.callId), personId: ticketPersonId }))) {
          console.info(`[AFTER-HOURS ROUTE] ${liveKind} already done on the call — no ticket (R-030) on ${metadata.callSid}`);
          return {
            success: true,
            ticketCreated: false,
            callbackRequired: false,
            disposition: liveKind === 'cancel' ? 'DF-04' : 'DF-05',
            message:
              `No ticket was created: the appointment was already ${liveKind === 'cancel' ? 'cancelled' : 'confirmed'} on this call. ` +
              'Do not say it was logged, noted or submitted. Ask whether they need anything else.',
          };
        }
        if (liveActionFor(liveKey, liveKind) === undefined && verifiedPersonId && ticketPersonId === verifiedPersonId && liveAppointmentActionsAvailable() &&
          !callerAskedToBeContacted(`${params.request_summary ?? ''} ${callerSaid(metadata.callId)}`) &&
          !mentionsAnotherRequest(`${params.request_summary ?? ''} ${callerSaid(metadata.callId)}`) &&
          !LIVE_ACTION_NUDGED.has(liveKey ?? '')) {
          if (LIVE_ACTION_NUDGED.size >= LIVE_ACTION_NUDGED_CAP) LIVE_ACTION_NUDGED.clear();
          if (liveKey) LIVE_ACTION_NUDGED.add(liveKey);
          console.info(`[AFTER-HOURS ROUTE] ${liveKind} sent back to the on-call tool — not filed on ${metadata.callSid}`);
          return {
            success: false,
            ticketCreated: false,
            status: 'use_on_call_tool',
            message:
              `No ticket was created. Do not file a ${liveKind}: do it on the call. Read the appointment back, ` +
              `get the caller's yes, then call ${liveKind}_appointment. Only if it reports not_done, file it with create_ticket.`,
          };
        }
      }
      // A cancel or confirm already done on the call that still files here
      // (another route: a surgery word, a records or billing request beside
      // it, an urgent symptom) tells staff it is done, so nobody redoes it.
      const doneOnTheCall = (['cancel', 'confirm'] as const).filter((k) => liveActionDoneAny(liveKey, k, { personId: ticketPersonId }));
      const doneOnTheCallNote = doneOnTheCall.length
        ? `DONE ON THE CALL: the agent ${doneOnTheCall.map((k) => (k === 'cancel' ? 'cancelled' : 'confirmed')).join(' and ')} the appointment in the schedule` +
          ` (${doneOnTheCall.map((k) => `${k === 'cancel' ? 'cancelled' : 'confirmed'}: ${liveActionHandledWords(liveKey, k, { personId: ticketPersonId }) || 'date not recorded'}`).join('; ')}).` +
          ' Do not redo those. Any other appointment the caller asked about was NOT done and is still to be handled.'
        : null;
      const routedHint =
        route.kind === 'optical'
          ? otherReasonFor(OPTICAL_DEPARTMENT_ID)
          : route.kind === 'billing'
            ? billingPairFor(routeText)
            : route.kind === 'scheduling' || route.kind === 'existing_appointment'
              ? schedulingHintFor(params.request_category, routeText)
              : null;

      // v186: THE OFFICE OR THE SURGEON IS ASKED ONCE. /submit-ticket refuses
      // an Optical request with no office and a Surgery request with no surgeon,
      // and until now refused it on every attempt: 9 calls in the 14 days to
      // 2026-11-06 (CAa0bdf3a5f68c1c070798f6996db11226 and
      // CA9b02ea2cd46b91e03e055f382acb5f82 six times each), 3 told the system
      // had a technical issue, 1 with no ticket at all. After one refusal on
      // this call, the next attempt tells the app the caller was asked
      // (routingAskExhausted, the queue lanes' 2026-09-02 unassigned exit), and
      // the app takes it unassigned with a note. A sibling dispatched in the
      // same model response is not a later turn: inside the batch window the
      // caller has not heard the question yet (the v79 window, Codex P1 #338).
      const routingAskAge = gateRefusalAgeMs(metadata.callSid, 'create_ticket', ROUTING_ASK_FIELD);
      const routingAskSpent = routingAskAge !== undefined && routingAskAge >= ROUTING_ASK_BATCH_WINDOW_MS;

      // Use NEW SIMPLIFIED ENDPOINT - more reliable, all mapping done server-side
      const result = await SyncAgentService.submitSimplifiedTicket({
        patientFullName,
        // B2B callers may not have DOB; the escape never sends unreadable words in a date field.
        // prepareTicketIdentity hydrates a held or spoken date as YYYY-MM-DD; only this
        // payload takes month/day/year, because the lookups and the held identity read ISO.
        patientDOB: (isB2bNoDob || dobEscapeStatus) ? 'Unknown' : (isoDobToUs(params.date_of_birth) ?? params.date_of_birth),
        reasonForCalling: finalSummary,
        // An email preference the caller could not complete files for a PHONE
        // callback — the number is on every request — never as an email
        // ticket with no address, which the app refuses.
        preferredContactMethod: emailEscaped ? 'phone' : preferredContactSimplified,
        patientPhone: callbackNormalized,
        // Never an empty string: the app reads `.trim()` and refuses a blank,
        // while an absent key is simply no email.
        patientEmail: emailGiven || undefined,
        lastProviderSeen: params.doctor_name || enrichedContext?.lastProviderSeen,
        locationOfLastVisit: params.location.trim() ? params.location : enrichedContext?.lastLocationSeen,
        locationSource: params.location.trim() ? locationSource ?? 'caller' : 'history',
        // The status note goes HERE and not at the head of reasonForCalling:
        // the `Request Type:` header must stay the first line of that field
        // (operator, 2026-07-25). The note never carries the caller's words.
        additionalDetails: [
          timeConflict ? sameDayTimeConflictNote(timeConflict) : null,
          routeNote,
          callbackMismatchStaffNote(callbackNormalized, metadata.callerPhone),
          dobEscapeStatus ? dobStatusNote(dobEscapeStatus) : null,
          emailEscaped ? EMAIL_ESCAPE_NOTE : null,
          recordName ? filedUnderAnotherNameNote(recordName.filedAs) : null,
          params.appointment_time ? `Appointment: ${params.appointment_time}` : null,
          doneOnTheCallNote,
        ].filter(Boolean).join('\n') || undefined,
        callSid: metadata.callSid,
        callerPhone: metadata.callerPhone,
        dialedNumber: metadata.dialedNumber,
        agentUsed: 'no-ivr',
        ...(route.kind === 'default' ? {} : { departmentId: route.departmentId }),
        ...(routingAskSpent ? { routingAskExhausted: true } : {}),
        ...(recordsRequester && route.kind === 'medical_records' ? { recordsRequester } : {}),
        ...(timeConflict && route.kind !== 'post_op_medication' ? { priority: 'high' as const } : {}),
        ...(route.kind === 'post_op_medication'
          ? {
              priority: route.priority,
              // The department-8 pair for it, so the hint and the department
              // agree in one payload (the app logs AGENT CONTRACT CONFLICT
              // when they do not).
              suggestedRequestTypeId: POST_PROCEDURE_REQUEST.requestTypeId,
              suggestedRequestReasonId: POST_PROCEDURE_REQUEST.requestReasonId,
              suggestedRequestReason: POST_PROCEDURE_REQUEST.requestReason,
              suggestedUrgent: true,
            }
          : routedHint
            ? {
                suggestedRequestTypeId: routedHint.requestTypeId,
                suggestedRequestReasonId: routedHint.requestReasonId,
                suggestedRequestReason: routedHint.requestReason,
              }
          : ahHint.isCatchAll || route.kind === 'medical_records' || route.kind === 'scheduling' || route.kind === 'existing_appointment'
            ? {}
            : {
                suggestedRequestTypeId: ahHint.classification.requestTypeId,
                suggestedRequestReasonId: ahHint.classification.requestReasonId,
                suggestedRequestReason: ahHint.classification.requestReason,
                suggestedUrgent: Boolean(ahHint.classification.urgent),
              }),
        // An urgent symptom beside a records ask files urgent (Wayne, 2026-12-10).
        ...(urgentBesideRecords && route.kind !== 'post_op_medication' ? { priority: 'urgent' as const, suggestedUrgent: true } : {}),
        callStartTime: new Date().toISOString(),
        // Transcript deliberately NOT sent at filing.
        //
        // The intent was to get the staff-facing summary written immediately.
        // Measured across 14 days it costs the CALLER instead: the ticketing
        // app generates that summary inline, before it responds, so the 304
        // calls (10%) carrying one averaged 7,806ms against 4,245ms for those
        // that did not — roughly 3.5 seconds of extra silence, mid-call.
        //
        // It also buys a worse summary. At filing the call is still going, so
        // the transcript is partial; those tickets average 269 characters of
        // summary against 302 for the rest. The post-call update sends the
        // COMPLETE transcript, and all 2,249 tickets that sent nothing here
        // still ended up with a summary — 100%. Nothing is lost by waiting.
      });

      // A FIELD REFUSAL IS A QUESTION, in whichever spelling it arrived. The
      // sink normalises the app's wording now, and this reads the field list
      // again so the model is told WHAT to ask for in words rather than in the
      // app's column names — and is told plainly that nothing failed, because
      // the branch below this one speaks the technical-issue apology, and on
      // CA42f5b35d3924b8a1e5e66c00ee927742 that is what a refusal became.
      const routingField = routingFieldFromRefusal(result.error);
      if (routingField) {
        if (gateRefusalsSoFar(metadata.callSid, 'create_ticket', ROUTING_ASK_FIELD) === 0) {
          noteGateRefusal(metadata.callSid, 'create_ticket', ROUTING_ASK_FIELD);
        } else if (routingAskSpent) {
          // The flag went and the app refused anyway: its /submit-ticket exit
          // is not deployed. This answer is today's, so nothing is worse.
          console.warn(`[ROUTING EXIT] create_ticket on ${metadata.callSid} refused for the ${routingField} with routingAskExhausted set — is the ticketing app's /submit-ticket exit deployed?`);
        }
        // The same refusal can list other fields beside the routing one
        // ("location, patientEmail"): ask for those too, or the retry is
        // refused again for a field the agent was never told about.
        const alsoMissing = (missingFieldsFromRefusal(result.error) ?? []).filter((f) => f !== routingField);
        return {
          success: false,
          validation_errors: [routingField, ...alsoMissing],
          message:
            `The request needs ${spokenFieldName(routingField)}. Ask the caller for it ONCE. ` +
            (alsoMissing.length > 0
              ? `It also needs ${spokenMissingFields(alsoMissing)}: ask for those too, one field per question, with the format in the question. `
              : "") +
            "If they tell you, call create_ticket again with it. If they do not know it, " +
            "that is fine: tell them so, and call create_ticket again straight away without " +
            "it — the request will be taken and the team will route it. Do not ask for it a " +
            "second time. Nothing has failed: do not apologise and do not say there was a " +
            "technical issue.",
        };
      }

      const missingFromApi = missingFieldsFromRefusal(result.error);
      if (missingFromApi) {
        console.log("[No-IVR Agent] VALIDATION FAILED:", result.error);
        return {
          success: false,
          validation_errors: missingFromApi,
          message:
            `Missing required information: ${spokenMissingFields(missingFromApi)}. Ask the caller ` +
            "for it — one field per question, with the format in the question — then call " +
            "create_ticket again with it. Nothing has failed: do not apologise and do not say " +
            "there was a technical issue.",
        };
      }

      // TWO REFUSALS BELOW ARE NOT FAILURES, AND UNTIL 2026-09-17 BOTH FELL
      // INTO THE "technical system error… end the call" BRANCH AT THE BOTTOM.
      //
      // CA…11e362485f (2026-09-16 14:54): the model fired create_ticket twice,
      // overlapping. The first attempt filed VA-60434; the second lost the
      // per-call lock, waited 3s, found no ticket number written back yet, and
      // came back "Concurrent ticket creation in progress" 0.4s BEFORE the
      // first returned success. The caller — twenty minutes late for an 8:00
      // appointment — was told we had a technical issue while her ticket sat
      // in the queue. A duplicate attempt losing the lock means the OTHER
      // attempt is in flight; its result is the one to speak.
      if (result.error === 'Concurrent ticket creation in progress') {
        console.warn(`[TICKET CREATE] duplicate attempt on ${metadata.callSid} lost the lock — the other attempt's result stands`);
        return {
          success: false,
          error: result.error,
          message:
            "Another create_ticket call for this same request is already in progress on this " +
            "call, and its result is on its way to you. Nothing has failed. Do NOT apologise and " +
            "do NOT tell the caller there was a problem. Say nothing about it — wait for that " +
            "other result and read the caller the ticket number it carries. Do not call " +
            "create_ticket again.",
        };
      }

      // CA…7074e29c0c (2026-09-16 03:13): create_ticket hit the 15,000ms
      // client timeout while the ticketing app finished the insert at the
      // same instant — VA-60429 exists. A timeout is not a proven failure.
      // submitSimplifiedTicket sends `idempotencyKey: call-<sid>` and the app
      // answers a key it has seen with the cached result, so ONE retry cannot
      // open a second ticket and usually returns the number. Bounded to one
      // per call; a SECOND timeout is a real outage and falls through to the
      // apology below.
      if (/timeout/i.test(result.error ?? '')) {
        const retriedAlready = gateRefusalsSoFar(metadata.callSid, 'create_ticket', 'api_timeout') > 0;
        if (!retriedAlready) {
          noteGateRefusal(metadata.callSid, 'create_ticket', 'api_timeout');
          console.warn(`[TICKET CREATE] ticket API timed out on ${metadata.callSid} — asking for ONE retry (the app dedupes on this call)`);
          return {
            success: false,
            error: result.error,
            message:
              "The ticketing system did not answer in time, but it may still have filed the " +
              "request. Call create_ticket ONCE more right now with exactly the same details — " +
              "the system recognises this call and will not open a second ticket. Do not tell " +
              "the caller anything failed.",
          };
        }
        console.error(`[TICKET CREATE] ticket API timed out TWICE on ${metadata.callSid} — reporting the failure`);
      }

      if (result.success && result.ticketNumber) {
        markAfterHoursTicketFiled(callId);
        console.log(`[TICKET CREATE] ✓ SUCCESS for call ${metadata.callSid}: ${result.ticketNumber}`);
        console.log(`[TICKET CREATE]   Patient: ${params.first_name} ${params.last_name}, Category: ${params.request_category}`);
        
        // Write caller name back to call metadata so it is persisted at call-end
        const resolvedName = [params.first_name, params.last_name].filter(Boolean).join(' ').trim();
        if (resolvedName && metadata.callId) {
          const callMeta = callMetadataForDB.get(metadata.callId);
          if (callMeta && !callMeta.callerName) {
            callMeta.callerName = resolvedName;
          }
        }

        // Log any lookup warnings
        if (result.lookupWarnings && result.lookupWarnings.length > 0) {
          console.warn(`[TICKET CREATE] Lookup warnings: ${result.lookupWarnings.join(', ')}`);
        }
        
        return { 
          success: true,
          ticketCreated: true,
          callbackRequired: requiresCallback,
          message: requiresCallback
            ? !emailEscaped && (params.preferred_contact === 'text' || params.preferred_contact === 'email')
              ? `Request submitted successfully. Confirm to patient that their request has been submitted and the team will follow up by ${params.preferred_contact === 'text' ? 'text' : 'email'}.`
              : "Request submitted successfully. Confirm to patient that their request has been submitted and they will receive a callback."
            : "Request submitted successfully. Confirm submission, but do not promise a phone callback; none was requested."
        };
      } else {
        const errorMsg = result.error || "ticket_creation_failed";
        console.error(`[TICKET CREATE] ✗ FAILED for call ${metadata.callSid}: ${errorMsg}`);
        console.error(`[TICKET CREATE]   Patient: ${params.first_name} ${params.last_name}, Category: ${params.request_category}`);
        return { 
          success: false, 
          error: errorMsg,
          message: "FAILED to submit request due to a technical system error. Apologize sincerely: 'I'm sorry, I'm experiencing a technical issue on my end right now. I have your information and our team will call you back at your callback number as soon as possible.' Then end the call gracefully. DO NOT escalate to human — this is a backend system error, not a patient emergency."
        };
      }
    },
  });

  const terminateCallTool = recordedTool({
    name: "terminate_call",
    description: `Terminate the call server-side immediately. Use this to actually end the call — do NOT rely solely on verbal goodbye.

USE FOR:
- ghost_call: caller never transcribed and not responding after 3 prompts. NEVER use ghost_call after any non-empty caller transcript, including a request or question
- robot_call: IVR bleed-through or automated system detected
- spam: spam/telemarketing detected
- max_turns_exceeded: call has gone on too long with no resolution

Always say a brief goodbye phrase BEFORE calling this tool.`,
    parameters: z.object({
      reason: z
        .enum(["ghost_call", "robot_call", "spam", "max_turns_exceeded"])
        .describe("Reason for terminating the call"),
    }),
    execute: async (params) => {
      console.log(`[TOOL] terminate_call - reason: ${params.reason}, callId: ${callId}`);

      // Read the live SIP-route transcript at invocation, never at construction.
      const ghostRefusal = ghostCallRefusal(params.reason, hasCallerTranscript(metadata.getTranscript?.() ?? ''));
      if (ghostRefusal) return ghostRefusal;

      // NEVER hang up on a call that is being handed to a human.
      //
      // 2026-08-04 03:55:09 the agent called escalate_to_human ("caller is
      // speaking incoherently ... not progressing"), and ONE SECOND LATER
      // called terminate_call(ghost_call) on the same call. transferred_to_human
      // came out false: it decided the caller needed a person, then killed the
      // line before the transfer could land. That one really was a ghost call,
      // so nobody was harmed — but the race is indifferent to who is on the
      // phone, and the same second would hang up on sudden vision loss.
      //
      // An escalation is a one-way door. Once it is open, ending the call is
      // the transfer's job (or the fallback ticket's), never the model's.
      const checkEscalation = () => {
        if (!escalationDetailsMap.has(callId)) return null;
        console.warn(
          `[TOOL] terminate_call REFUSED for ${callId} — escalate_to_human already fired ` +
            `(reason given: ${params.reason}). A handoff in flight outranks a hangup.`,
        );
        return {
          success: false as const,
          error: 'escalation_in_progress',
          say: 'Stay on the line — I am connecting you with someone now.',
        };
      };
      const escalationRefusal = checkEscalation();
      if (escalationRefusal) return escalationRefusal;

      try {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey) {
          console.error("[TOOL] terminate_call - missing OPENAI_API_KEY");
          return { success: false, error: "missing_api_key" };
        }
        const hangup = await requestSipHangup(params.reason, metadata, (signal) => fetch(
          `https://api.openai.com/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            signal,
          },
        ), checkEscalation);
        if (hangup.refusal) return hangup.refusal;
        const response = hangup.response;
        if (response.ok) {
          console.log(`[TOOL] terminate_call ✓ Call ${callId} terminated (${params.reason})`);
          // Deliberate, successful hangup — SIP recovery must hang up the
          // lingering caller leg, not "rescue" a finished call by transferring
          // it to a human. Marked only after the guard above and only on a
          // successful hangup, so escalations-in-flight and failed hangups
          // still get the transfer safety net.
          markCallConcluded(callId, `terminate_call:${params.reason}`);
          return { success: true, reason: params.reason };
        } else {
          const text = await response.text().catch(() => "");
          console.warn(`[TOOL] terminate_call ⚠️ Hangup returned ${response.status}: ${text}`);
          return { success: false, status: response.status };
        }
      } catch (error) {
        console.error("[TOOL] terminate_call error:", error);
        return { success: false, error: String(error) };
      }
    },
  });

  /**
   * File the ticket a refused escalation stands for. Same endpoint and shape
   * as the sanctioned path's record ticket below, same idempotency key as
   * create_ticket (call-<sid>), so it can never open a second ticket beside
   * one this call already holds. Returns what happened; never throws. The
   * ticket it files is remembered per call so a LATER sanctioned transfer's
   * record files BESIDE it instead of being swallowed by it — see
   * transferRecordCrossReference.
   */
  /**
   * The date of birth a refused escalation carries: the model's when it reads
   * as a date, otherwise the caller's own answer to the date-of-birth ask
   * (the spoken store, then the transcript), as create_ticket takes it.
   */
  function refusedEscalationDob(stated: string | undefined): string | undefined {
    if (hasUsableOnCallDob(stated) && !saysTheDobIsUnavailable(stated)) return stated;
    return dobTheCallerGave(metadata.callSid, metadata.getTranscript?.());
  }

  async function fileRefusedEscalationTicket(
    params: {
      reason: string;
      patient_first_name?: string;
      patient_last_name?: string;
      patient_dob?: string;
      callback_number?: string;
      symptoms_summary?: string;
      provider_info?: string;
    },
    code: RefusedEscalationCode,
    uncorroborated: string[],
  ): Promise<RefusedEscalationFiling> {
    try {
      const { SyncAgentService } = await import("../services/syncAgentService");
      const { classifyAfterHoursRequest } = await import('../tools/afterHoursTaxonomy');
      // "Unknown Caller" was refused by /submit-ticket — both words are on its
      // placeholder list — so a refusal with no name filed nothing (v93).
      const { fullName: name, standIn } = nameOrStandIn(params.patient_first_name, params.patient_last_name);
      const phone = normalizePhoneNumber(params.callback_number || metadata.callerPhone || '');
      const reasonForCalling =
        code === 'symptoms_not_stated_by_caller'
          ? 'Caller asked to reach the on-call team. The symptoms the agent wrote ' +
            `(${uncorroborated.join(', ') || 'unspecified'}) were NOT stated by the caller — ` +
            'read the recording for what they actually said.'
          : code === 'provider_not_stated_by_caller'
            ? [
                'Caller asked to reach the on-call team. The agent described them as a provider, but the ' +
                  'caller never said they were one; read the recording for what they actually said.',
                `Agent's summary (unverified): ${params.reason}`,
                params.symptoms_summary ? `Symptoms: ${params.symptoms_summary}` : null,
              ]
                .filter(Boolean)
                .join('\n')
          : [
              params.reason,
              params.symptoms_summary ? `Symptoms: ${params.symptoms_summary}` : null,
              params.provider_info ? `Provider: ${params.provider_info}` : null,
            ]
              .filter(Boolean)
              .join('\n');
      const ahHint = classifyAfterHoursRequest(reasonForCalling);
      // Review E (15): the gate just found the model's symptoms were not the
      // caller's, so urgency is read on what the caller said (ledger by SID,
      // then by call id) and the model's words only when nothing was heard.
      const heardBySid = callerUtterances(metadata.callSid);
      const heard = heardBySid.length > 0 ? heardBySid : callerUtterances(callId);
      const urgencyText =
        code === 'symptoms_not_stated_by_caller' && heard.length > 0
          ? heard.join('. ')
          : [params.reason, params.symptoms_summary].filter(Boolean).join('\n');
      // A post-op medication refusal files URGENT to After Hours (operator,
      // 2026-10-02) — the same route create_ticket takes for it, so the
      // ticket lands in the same place whichever tool the model reached for.
      const postOp = code === 'post_op_medication';
      const routeNote = postOp ? afterHoursRouteNote('post_op_medication') : null;
      // v284: a funnel refusal files URGENT to After Hours too (operator,
      // 2026-11-30): the gate's directive says so, and the team works it.
      // Wayne 2026-12-12: triage that found no emergency files URGENT too.
      const funnel = isFunnelRefusal(code) || code === 'triage_no_emergency';
      const funnelHint =
        code === 'post_op_minor_symptom'
          ? {
              suggestedRequestTypeId: POST_PROCEDURE_REQUEST.requestTypeId,
              suggestedRequestReasonId: POST_PROCEDURE_REQUEST.requestReasonId,
              suggestedRequestReason: POST_PROCEDURE_REQUEST.requestReason,
            }
          : ahHint.isCatchAll
            ? {}
            : {
                suggestedRequestTypeId: ahHint.classification.requestTypeId,
                suggestedRequestReasonId: ahHint.classification.requestReasonId,
                suggestedRequestReason: ahHint.classification.requestReason,
              };
      const result = await SyncAgentService.submitSimplifiedTicket({
        patientFullName: name,
        // 2026-11-16: the date the caller gave in answer to the ask when the
        // model sent none, as create_ticket does (v163).
        patientDOB: refusedEscalationDob(params.patient_dob) || params.patient_dob || 'Unknown',
        reasonForCalling,
        preferredContactMethod: 'phone',
        patientPhone: phone || undefined,
        // The note goes HERE and not at the head of reasonForCalling — the
        // `Request Type:` header rule (operator, 2026-07-25).
        additionalDetails: [routeNote, refusedEscalationNote(code), callbackMismatchStaffNote(phone, metadata.callerPhone), standIn ? STAND_IN_NAME_NOTE : null]
          .filter(Boolean)
          .join('\n'),
        callSid: metadata.callSid,
        callerPhone: metadata.callerPhone,
        dialedNumber: metadata.dialedNumber,
        agentUsed: 'no-ivr',
        ...(postOp
          ? {
              departmentId: AFTER_HOURS_ROUTE_DEPARTMENT_ID,
              priority: 'urgent' as const,
              suggestedRequestTypeId: POST_PROCEDURE_REQUEST.requestTypeId,
              suggestedRequestReasonId: POST_PROCEDURE_REQUEST.requestReasonId,
              suggestedRequestReason: POST_PROCEDURE_REQUEST.requestReason,
              suggestedUrgent: true,
            }
          : funnel
            ? {
                departmentId: AFTER_HOURS_ROUTE_DEPARTMENT_ID,
                priority: 'urgent' as const,
                ...funnelHint,
                suggestedUrgent: true,
              }
          : ahHint.isCatchAll
            ? {}
            : {
                suggestedRequestTypeId: ahHint.classification.requestTypeId,
                suggestedRequestReasonId: ahHint.classification.requestReasonId,
                suggestedRequestReason: ahHint.classification.requestReason,
                suggestedUrgent: Boolean(ahHint.classification.urgent),
              }),
        // Last, so a listed symptom beats every route above (urgentRefusalFiling).
        ...urgentRefusalFiling(urgencyText),
        callStartTime: new Date().toISOString(),
      });
      if (result.success) {
        markAfterHoursTicketFiled(callId);
        console.info(
          `[HANDOFF] refused escalation (${code}) filed as ${result.ticketNumber ?? 'a ticket'} on ${metadata.callSid}`,
        );
        if (result.ticketNumber) rememberRefusedEscalationTicket(callId, { ticketNumber: result.ticketNumber, code });
        return { ok: true, ...(result.ticketNumber ? { ticketNumber: result.ticketNumber } : {}) };
      }
      console.error(
        `[HANDOFF] refused escalation (${code}) could NOT be filed on ${metadata.callSid}: ${result.error}`,
      );
      return { ok: false, ...(result.error ? { error: result.error } : {}) };
    } catch (err) {
      console.error(`[HANDOFF] refused escalation (${code}) filing threw on ${metadata.callSid}:`, err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const escalateToHumanTool = recordedTool({
    name: "escalate_to_human",
    description: `Transfer the call to a human on-call provider. 

⚠️ USE ONLY FOR THESE SPECIFIC SITUATIONS:
1. TRUE MEDICAL EMERGENCIES: Vision loss, severe pain, eye injury, chemical exposure, trauma
2. HEALTHCARE PROVIDER CALLS: Doctors, nurses, hospitals calling about a patient
3. PATIENT CONFUSION: After 3+ failed attempts to communicate AND you cannot create a ticket

❌ NEVER ESCALATE FOR:
- Appointment confirmations, scheduling, rescheduling, cancellations
- Medication refills or prescription questions  
- A post-op medication or prescription problem (drops not at the pharmacy) with no new symptom
  → create_ticket with post_op_prescription true. It files URGENT for the After Hours team.
- Billing or insurance questions
- General questions about office hours, locations, fax numbers
- Patient frustration or impatience (be patient, handle it yourself)
- "I want to speak to someone / the on-call doctor / a human" — WITHOUT emergency symptoms
  → These are patient preferences. Take their message and create a ticket.
  → Respond: "I can make sure the on-call doctor gets your message and calls you back. Let me take your information."

PATIENT REQUESTING ON-CALL DOCTOR = TAKE A MESSAGE, NOT A TRANSFER.
Only escalate if the patient has actual emergency symptoms (vision loss, severe pain, injury, etc.)

## OFFICE HOURS — ANSWER THE COMMON QUESTION, TIMES INCLUDED

Answer office-hours questions directly without filing a ticket:
- "Are you open right now / today?" → Every office is closed right now — that
  is why they reached the after-hours service. Say so plainly.
- Weekends and the holidays under OFFICE HOLIDAYS → closed. Any other
  weekday in 2026-2028, MLK Day included, is open.
- "When does <office> open / close?" → answer from the practice facts,
  including the office's own opening and closing time, exactly as written
  there. Never hedge: the hours are the practice's own.

NEVER file a ticket whose only content is "caller asked about office hours".
A ticket is for something a human must DO.

PREREQUISITE: one quick ask for name and DOB; transfer even if unavailable. Clinicians and 911-level emergencies skip intake. Keep caller ID for transfer handling.`,
    parameters: z.object({
      reason: z.string().describe("Specific urgent symptoms or provider details - NOT general frustration. ALWAYS write in English, even if the caller speaks another language (this goes to English-speaking staff via SMS)."),
      /**
       * `patient_unresponsive` REMOVED 2026-08-15.
       *
       * It sanctioned "cannot communicate after 3 attempts" as grounds for a
       * transfer, and it became the single largest escalation bucket on this
       * line — 14 of 33 over 14 days, six of which rang the on-call provider:
       * "unable to understand caller's language", "repeated difficulty
       * capturing medication details", "unable to confirm date of birth".
       *
       * Operator: "I've been getting all kinds of different messages — 'I
       * couldn't hear the patient' and all different kinds of weird stuff
       * lately. That has to stop."
       *
       * He is right, and the category was a category error. This agent's whole
       * purpose is that it can file a ticket with whatever it managed to
       * collect. Failing to catch a medication name is the ordinary case for
       * taking a message, not for waking a doctor at 2am.
       */
      caller_type: z
        .enum(["patient_urgent_medical", "healthcare_provider"])
        .describe("patient_urgent_medical=a true eye emergency happening now, healthcare_provider=a doctor, nurse, hospital, ER, clinic or medical laboratory (never an optical lab) calling about a patient, and ONLY when the caller has said so in their own words (asking for a doctor by name, or for an operator, does not make someone a provider: ask which office or facility they are calling from first). There is no third option: if you could not understand the caller or could not collect a detail, that is create_ticket, never this tool."),
      patient_first_name: z.string().optional().describe("Patient first name if collected"),
      patient_last_name: z.string().optional().describe("Patient last name if collected"),
      patient_dob: z.string().optional().describe("Patient date of birth if collected"),
      callback_number: z.string().optional().describe("Callback number if collected"),
      symptoms_summary: z.string().optional().describe("Summary of urgent symptoms if applicable. ALWAYS write in English regardless of the caller's language."),
      provider_info: z.string().optional().describe("Provider name/facility if healthcare provider call. ALWAYS write in English regardless of the caller's language."),
      caller_language: z.string().optional().describe("The caller's language, if not English (e.g. Tagalog)."),
      details_declined: z
        .boolean()
        .optional()
        .describe("TRUE when they cannot or will not give name or DOB. Transfer anyway."),
    }),
    execute: async (params) => {
      console.info("[HANDOFF] escalate_to_human tool called:", {
        callerType: params.caller_type,
        reason: params.reason?.substring(0, 100),
        hasSymptoms: !!params.symptoms_summary,
        hasProviderInfo: !!params.provider_info,
        callId,
      });

      /**
       * ONE TRANSFER PER CALL.
       *
       * Nothing refused a second escalation. On 08-08 11:28 one call fired
       * three, on 08-04 17:51 another fired two — each one dialling the
       * on-call provider and each one filing its own record ticket. That is
       * most of the "all kinds of different messages" the operator has been
       * receiving: not many calls, the same call several times.
       */
      if (escalationDetailsMap.has(callId)) {
        console.warn(`[HANDOFF] duplicate escalate_to_human refused for ${callId} — already escalated`);
        return {
          success: false,
          message:
            'You have already transferred this call — the on-call provider has been reached once and must not be ' +
            'paged again. If there is more to record, call create_ticket. Otherwise stay with the caller.',
        };
      }

      // v234: the record this call confirmed rides on every ticket, text and
      // identity ask below, as it does on create_ticket.
      params = escalationWithConfirmedRecord(metadata.callSid, greetingConfirmed, params);

      /**
       * THE THREE CASES, ENFORCED SERVER-SIDE.
       *
       * The prompt already said "RARE - TRUE EMERGENCIES ONLY" and this tool's
       * own description already said "NEVER ESCALATE FOR ... patient
       * frustration". Prose did not hold: 18 of 33 escalations over 14 days
       * were outside the operator's three cases and 11 connected a human.
       *
       * judgeEscalation reads the arguments the model actually sent and is
       * ALLOW-BY-DEFAULT — a refusal has to be positively matched, because a
       * needless transfer costs a phone call and a wrongly refused one could
       * cost somebody their sight.
       */
      // What the caller actually said, so a symptom the AGENT supplied
      // cannot page the on-call provider. See symptomCorroboration.
      const corroboration = corroborate(
        callId,
        [params.reason, params.symptoms_summary].filter(Boolean).join(' '),
      );
      // v284: the one second pass after a funnel refusal, earned only when the
      // caller has spoken since that refusal; server-side, never the model's.
      const utterancesNow = callerUtterances(callId);
      const callerWasAsked = takeFunnelSecondPass(callId, utterancesNow);
      const askedFor = callerWasAsked ? funnelAskedFor(callId) : undefined;
      let verdict = judgeEscalation({
        callerType: params.caller_type,
        reason: params.reason,
        symptomsSummary: params.symptoms_summary,
        providerInfo: params.provider_info,
        corroboration,
        ...(callerWasAsked ? { callerWasAsked: true, ...(askedFor ? { askedFor } : {}) } : {}),
      });
      if (!verdict.allowed) {
        console.warn(
          `[HANDOFF] escalation refused for ${callId} — ${verdict.code}: ${params.reason?.substring(0, 120)}`,
        );
        // v190: RECORDS REQUESTS NEVER RING (operator, 2026-11-09), and are not
        // filed here: the caller is still on the line, and the request needs
        // the PATIENT's details. Who is asking is noted for create_ticket and
        // for the teardown floor, which files to Medical Records on a hang-up.
        if (verdict.code === 'records_request') {
          // Who asked only when the caller SAID they are a provider; otherwise
          // `provider_info` is likely where the records go (review of #441).
          const providerAsked = corroboration.providerStated ? requesterFromCallerType(params.caller_type) : undefined;
          noteAfterHoursRecordsRequest(metadata.callSid, {
            requester: providerAsked,
            requesterName: providerAsked ? params.provider_info : undefined,
          });
          return recordsRequestEscalationResult(verdict.directive);
        }
        // Wayne 2026-12-12: triage questions first, and nothing is filed yet:
        // a caller who then states an emergency rings with no ticket beside
        // the record, and one who does not files once, on the second pass
        // (triage_no_emergency) or by the teardown floor on a hang-up. A
        // later escalation after the triage pass was spent is that refusal.
        if (verdict.code === 'triage_first') {
          if (funnelAskedFor(callId) === 'triage_first' && funnelSecondPassSpent(callId)) {
            verdict = {
              allowed: false,
              code: 'triage_no_emergency',
              directive: REFUSED_ESCALATION_WHY.triage_no_emergency,
            };
          } else {
            noteFunnelRefusal(callId, utterancesNow, verdict.code);
            console.info(`[HANDOFF] triage questions before on-call for ${callId}`);
            return { success: false, triage_first: true, message: verdict.directive };
          }
        }
        // 2026-11-16: on an administrative request or an unstated provider,
        // the first refusal asks who the request is about, ONE field at a
        // time, and files nothing; the next escalate_to_human files it. The
        // floor files a caller who hangs up on the question. See
        // decideRefusedEscalationIdentityAsk.
        const identityAsk = decideRefusedEscalationIdentityAsk({
          callSid: metadata.callSid,
          code: verdict.code,
          reason: params.reason,
          symptomsSummary: params.symptoms_summary,
          firstName: params.patient_first_name,
          lastName: params.patient_last_name,
          dob: refusedEscalationDob(params.patient_dob),
          detailsDeclined: params.details_declined === true,
        });
        if (!identityAsk.fileNow) {
          console.info(
            `[HANDOFF] refused escalation (${verdict.code}) asks for ${identityAsk.missing.join(' and ')} before filing on ${metadata.callSid}`,
          );
          return refusedEscalationIdentityAsk({ code: verdict.code, missing: identityAsk.missing });
        }
        // A REFUSED ESCALATION FILES THE TICKET — see the rules above
        // CATEGORY_TO_REQUEST_TYPE. The directive alone was a sentence the
        // model could ignore, and on 3 of 9 refusals in fourteen days it did.
        const filed = await fileRefusedEscalationTicket(params, verdict.code, corroboration.unsupported);
        const number: 'gave' | 'callerId' | 'none' = knownNumber(params.callback_number)
          ? 'gave'
          : knownNumber(metadata.callerPhone)
            ? 'callerId'
            : 'none';
        const funnel = asksOneQuestion(verdict.code);
        // The mark is the ledger as the model called, so a caller who answers
        // while the ticket is filing still counts as having spoken since. A
        // refusal on the second pass keeps the pass spent (noteFunnelRefusal
        // ignores a call it already holds).
        if (funnel) noteFunnelRefusal(callId, utterancesNow, verdict.code);
        return refusedEscalationResult({
          code: verdict.code,
          filed,
          number,
          facilityAsked: refusedIdentityAskSpent(metadata.callSid),
          ...(funnel ? { directive: verdict.directive, secondPassSpent: funnelSecondPassSpent(callId) } : {}),
        });
      }
      console.info(`[HANDOFF] escalation sanctioned for ${callId} — basis: ${verdict.basis}`);

      /**
       * VA-76222: collect name and DOB in at most one quick ask before the
       * dial, unless this is 911-level or a clinician. Do NOT stamp the
       * map on the ask — a stamp would make the second invocation (the
       * one that transfers) look like a duplicate.
       */
      const identity = decideOnCallIdentityAsk({
        callSid: metadata.callSid,
        callerType: params.caller_type,
        reason: params.reason,
        symptomsSummary: params.symptoms_summary,
        firstName: params.patient_first_name,
        lastName: params.patient_last_name,
        dob: params.patient_dob,
        detailsDeclined: params.details_declined === true,
      });
      if (!identity.transferNow) {
        if (callerWasAsked) returnFunnelSecondPass(callId);
        console.info(`[HANDOFF] identity ask before on-call transfer for ${callId}`);
        return { success: false, need_identity: true, message: identity.ask };
      }

      // v284 ER RULE (operator, 2026-12-01): severe or sudden eye pain in the
      // caller's own words rings as before AND the caller hears the ER advice.
      // #543 Codex rounds 2-8: a successful handoff ends the media stream, so
      // the advice is spoken BEFORE this tool is called (both prompt bodies:
      // "Severe pain: first say ..."), and a failed dial carries it in its
      // directive while the caller is still with the agent. The dial itself
      // never waits on the advice: a two-step "advise, then call again" left
      // the page pending whenever the model did not call again, and an
      // emergency page outranks a sentence.
      const erAdvice = erAdvisoryFor(corroboration, callerSaid(callId));
      if (erAdvice) console.info(`[HANDOFF] ER advice case for ${callId} (caller-stated severe pain)`);

      const escalationDetails = {
        agentSlug: 'no-ivr',
        reason: params.reason,
        callerType: params.caller_type,
        patientFirstName: params.patient_first_name,
        patientLastName: params.patient_last_name,
        patientDob: params.patient_dob,
        callbackNumber: onCallCallbackNumber(params.callback_number, metadata.callerPhone),
        symptomsSummary: params.symptoms_summary,
        providerInfo: params.provider_info,
        ...((): { callerLanguage?: string } => {
          const language = escalationCallerLanguage(callerUtterances(callId), params.caller_language);
          return language ? { callerLanguage: language } : {};
        })(),
      };
      escalationDetailsMap.set(callId, escalationDetails);

      // The handoff itself can end the call. Reserve the urgent record before
      // it starts so teardown cannot claim its key for a generic floor ticket.
      const finishRecordFiling = reserveAfterHoursTicketFiling(callId);
      try {
        await handoffToHuman();
        console.info("[HANDOFF] ✓ handoffToHuman() completed successfully");

        // Operator mandate 2026-07-25: every urgent outcome leaves a record
        // ticket pinned to the After Hours queue. On a successful transfer
        // the caller is already with the on-call human, so this runs
        // fire-and-forget — a ticket failure must never fail the handoff.
        // (Failed transfers are covered by addHumanAgent's fallback ticket;
        // the per-callSid claim lock dedupes if both paths ever race.)
        void (async () => {
          let filed = false;
          try {
            const { SyncAgentService } = await import("../services/syncAgentService");
            const { fullName: name, standIn } = nameOrStandIn(params.patient_first_name, params.patient_last_name);
            // Transfer handling keeps ANI; the record keeps the caller's callback and flags any mismatch.
            const phone = normalizePhoneNumber(params.callback_number || metadata.callerPhone || '');
            // A refusal earlier on this call may already have filed a ticket under
            // the call's key; the record must not be swallowed by it (Codex P1,
            // #339). See transferRecordCrossReference.
            const earlier = refusedEscalationTicketFor(callId);
            const notes = [earlier ? transferRecordCrossReference(earlier) : null, callbackMismatchStaffNote(phone, metadata.callerPhone), standIn ? STAND_IN_NAME_NOTE : null]
              .filter(Boolean)
              .join('\n');
            const result = await SyncAgentService.submitSimplifiedTicket({
              patientFullName: name,
              patientDOB: params.patient_dob || 'Unknown',
              reasonForCalling: [
                'Request Type: Urgent/Emergency Transfer',
                ON_CALL_FOLLOW_UP_LINE,
                `URGENT TRANSFER (record ticket — caller connected to on-call): ${params.reason}`,
                params.symptoms_summary ? `Symptoms: ${params.symptoms_summary}` : null,
                params.provider_info ? `Provider: ${params.provider_info}` : null,
              ].filter(Boolean).join('\n'),
              preferredContactMethod: 'phone',
              patientPhone: phone || undefined,
              // Wayne 2026-12-12 (card, VA-97207): the doctor already has the
              // caller, so this is a follow-up for staff, not an emergency:
              // high, never urgent. A ring-out (nobody answered) files its own
              // urgent ticket through urgentRingOutBesideParams.
              priority: ON_CALL_FOLLOW_UP_PRIORITY,
              // PINNED TO AFTER HOURS, which is what the mandate above says and
              // what this payload never did: with no department named the app
              // classified the description, and of the 54 record tickets traced
              // 2026-08-11..10-09 only 32 landed in After Hours — 22 went to
              // Technicians, the HVA Hub, Surgery and elsewhere, and 9 more
              // classified as Surgery were REFUSED for a surgeon. A supplied
              // department wins over the derivation (resolveSuppliedDepartment)
              // and the surgeon gate is department 2's alone. No reason hint:
              // the app refuses 159 as a hint by design (a disposition, not a
              // request reason), so the description still picks the reason.
              departmentId: AFTER_HOURS_ROUTE_DEPARTMENT_ID,
              ...(notes ? { additionalDetails: notes } : {}),
              ...(earlier ? { secondTicketOnThisCall: { keySuffix: 'urgent-transfer' } } : {}),
              callSid: metadata.callSid,
              callerPhone: metadata.callerPhone,
              dialedNumber: metadata.dialedNumber,
              agentUsed: 'no-ivr',
              callStartTime: new Date().toISOString(),
              // No transcript at filing — same reason as the primary create
              // path above. The post-call update carries the complete one.
            });
            if (result.success) {
              filed = true;
              console.info(
                `[HANDOFF] ✓ Urgent transfer record ticket: ${result.ticketNumber}${earlier ? ` (beside ${earlier.ticketNumber})` : ''}`,
              );
            } else {
              console.error(`[HANDOFF] ✗ Urgent transfer record ticket failed: ${result.error}`);
            }
          } catch (recordErr) {
            console.error('[HANDOFF] ✗ Exception creating urgent transfer record ticket:', recordErr);
          } finally {
            finishRecordFiling(filed);
          }
        })();

        // dialAttempted: a dial to a person was placed (the on-call admin's
        // Calls tab lists only these). Telemetry only, never spoken.
        return {
          success: true,
          dialAttempted: true,
          ...(erAdvice ? { erAdvice: true } : {}),
          message: "Call transferred to on-call provider.",
        };
      } catch (handoffError) {
        finishRecordFiling(false);
        console.error("[HANDOFF] ✗ handoffToHuman() threw error:", handoffError);
        // v163 (ticket 70166): say what happened, keyed on the transfer layer's
        // fixed status slug. Only a real NO_ANSWER says nobody answered; UNAVAILABLE
        // rang nobody; anything else keeps the "Transfer failed" wording. Never
        // claim the caller was connected or that a request was submitted before
        // create_ticket returns.
        const failure = handoffError instanceof Error ? handoffError.message : String(handoffError);
        const directives: Record<string, string> = {
          'handoff_failed:NO_ANSWER': HANDOFF_FAILED_DIRECTIVE,
          'handoff_failed:CHAIN_RUNNING': HANDOFF_CHAIN_RUNNING_DIRECTIVE,
          'handoff_failed:CHAIN_PENDING': HANDOFF_CHAIN_PENDING_DIRECTIVE,
          'handoff_failed:CHAIN_STARTED': HANDOFF_CHAIN_STARTED_DIRECTIVE,
          'handoff_failed:UNAVAILABLE': HANDOFF_NOT_PLACED_DIRECTIVE,
        };
        const message = Object.prototype.hasOwnProperty.call(directives, failure)
          ? directives[failure]
          : HANDOFF_ERROR_DIRECTIVE;
        // The transfer layer's error says whether a provider call was created
        // (warmTransfer.ts handoffFailure); read without importing the runtime.
        const providerCallCreated = Boolean(
          handoffError && typeof handoffError === 'object'
            && (handoffError as { providerCallCreated?: unknown }).providerCallCreated === true,
        );
        return {
          success: false,
          handoffFailed: true,
          dialAttempted: dialWasPlaced(failure, providerCallCreated),
          ...(erAdvice ? { erAdvice: true } : {}),
          message: erAdvice ? `${message} ${ER_ADVICE_AFTER_A_FAILED_HANDOFF}` : message,
        };
      }
    },
  });

  console.log(`[${agentTag}] CHECKPOINT 2: All tools created, building prompt...`);

  const callerHistorySection = (callerMemory && callerMemoryService)
    ? callerMemoryService.buildContextForPrompt(callerMemory)
    : "";

  console.log(`[${agentTag}] CHECKPOINT 3: Building system prompt...`);
  const instructions = buildNoIvrSystemPrompt(metadata, scheduleContext, variant, callerMemory, callerHistorySection);
  console.log(`[${agentTag}] CHECKPOINT 4: Prompt built (${instructions.length} chars), creating RealtimeAgent...`);

  const agent = new RealtimeAgent({
    name: isProduction ? "No-IVR After-Hours Agent (PROD)" : "No-IVR After-Hours Agent (DEV)",
    handoffDescription:
      "Unified after-hours agent that handles all call types through natural conversation - no IVR menu.",
    instructions,
    tools: [
      lookupScheduleTool,
      cancelAppointmentTool,
      confirmAppointmentTool,
      checkOpenTicketsTool,
      emitDecisionTool,
      recordAnsweredQuestionTool,
      createTicketTool,
      escalateToHumanTool,
      terminateCallTool,
    ],
  });

  console.log(`[${agentTag}] CHECKPOINT 5: RealtimeAgent created, adding guardrails...`);
  agent.outputGuardrails = medicalSafetyGuardrails;

  console.log(`[${agentTag}] ✓ Agent created with tools:`, [
    "lookup_schedule",
    "cancel_appointment",
    "confirm_appointment",
    "check_open_tickets",
    "emit_decision",
    "record_answered_question",
    "create_ticket",
    "escalate_to_human",
    "terminate_call",
  ]);
  console.log(`[${agentTag}] ✓ Version: ${versionString}`);

  return agent;
}

export const noIvrAgentConfig = {
  slug: "no-ivr",
  name: "No-IVR After-Hours Agent",
  description: "Single agent that answers all calls directly without IVR menu. Uses conversation to determine caller type and urgency. Transfers to human for urgent cases.",
  // THIS is the value stamped on call_logs.agent_version (the registry reads
  // it via src/config/agents.ts); the versionString constants below only feed
  // the prompt text and logs. The 2026-07-30 test calls stamped 1.13.0 while
  // running 1.14.0 code because only those were bumped — keep all three in
  // step or rollout verification lies.
  version: "1.20.0",
  greeting: "Thank you for calling Azul Vision, all of our offices are currently closed, you have reached the after hours call service. If this is a medical emergency, please dial 911. All calls are being recorded for quality assurance purposes, how can I help you?",
  voice: "sage",
  language: "en", // Default to English - prompt handles language detection/switching
  /** The languages this line SPEAKS. An old-core-era rule the operator has
   *  not revisited: English and Spanish only, any other language answered in
   *  English. On the runtime this renders into the pipeline's own language
   *  block (src/runtime/languageMechanism.ts); the queue lanes declare no
   *  list and follow the caller into any language. */
  spokenLanguages: ["en", "es"] as const,
};
