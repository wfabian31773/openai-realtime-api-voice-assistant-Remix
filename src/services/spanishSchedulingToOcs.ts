/**
 * v297: A SPANISH-SPEAKING CALLER'S APPOINTMENT OR CONSULT FILES TO THE OCS HUB.
 *
 * THE BUG. Support Desk's audit of 117 voice-filed tickets on 2026-12-08 found
 * 11 Spanish appointment and consult callers filed to the HVA Hub, Optical,
 * Surgery or After Hours instead of OCS Hub (VA-95039, VA-95268, VA-95347,
 * VA-95177, VA-95009, VA-95279, VA-95253, VA-95141 among them).
 *
 * THE ROOT CAUSE. No filing path read the language the call was spoken in.
 * The bridge knows it (`mediaStreamBridge.ts` writes `callLanguage` on every
 * successful `set_spoken_language`), but only the NPX booking text read it
 * (v261). Every line picks its department from the request alone:
 * `detectCrossQueue` / `schedulingRedirectForStatedIntent` send scheduling to
 * the HVA Hub (9) from every queue, the after-hours route sends appointments
 * to the Hub, and a surgery request with no surgeon stays in Surgery (2). So a
 * Spanish caller's appointment landed exactly where an English caller's did.
 *
 * THE RULE, from the ticketing app's master routing table (ticketing-app #478,
 * merged 5a346b6, lib/routing/crosswalk.ts; /workspace/routing/voice-table-contract.md):
 *
 *   R-028  appointment_new / reschedule with caller_language 'es' -> ocs_hub, type 57
 *          (ROUTE_ORDER puts it before R-005, the English HVA rule: "language decides")
 *   R-038  consult -> by_language: spanish ocs_hub (type 57), otherwise hva_hub (type 32)
 *
 * What does NOT move, and why:
 *   - Urgent. An urgent filing (priority 'urgent', or After Hours type 34 —
 *     `URGENT_NON_TRANSFER_FILING`, #556/#557) is the R-035 follow-up and stays
 *     in After Hours whatever the language. Urgent wins over language.
 *   - (v315: cancel 148 and confirm 149 now move too, under R-030, when they
 *     file; the live cancel/confirm gate that decides whether they file is
 *     not touched. See R030_REASONS.)
 *   - Records (R-008 comes first in ROUTE_ORDER), optical, tech, billing and
 *     every other request type: only R-028 and R-038 are in scope.
 *   - A surgery request WITH a surgeon (R-004, surgeon coordination), and the
 *     first attempt before the agent has asked for one (R-020 asks once). Only
 *     after the ask is spent (`routingAskExhausted`, no `providerId`) is it
 *     G6's "file by the secondary request type" — a consult — and so R-038.
 *     Pre-surgery drops (type 65, R-023) stay in Surgery.
 *   - The PCP line: outside callers stay in PCP Support (R-022, R-009 before
 *     R-028), and pcp-ticket is not part of the table contract. Not wired.
 *
 * THE IDS. Department 15 and type 57 are the table's (crosswalk.ts:42, :209,
 * :246). The legacy create-ticket path the agent still uses needs the whole
 * triple, and the table names no reason, so the reason is the ticketing app's
 * own department-15 taxonomy, read 2026-12-08: type 57 "Spanish Outreach
 * Request", reason 299 "Appointment/Scheduling Related".
 *
 * Not the description: on create-ticket it becomes the caller's SMS body, so
 * no staff note is added there. The log line below is the deploy marker.
 */
import { filingLanguageFor } from './callLanguage';
import { describesASymptom, namesAClinicalNeed, namesOpticalWork } from '../tools/symptomRead';

/** `CROSSWALK_DEPARTMENTS.ocs_hub` (ticketing-app #478, crosswalk.ts:42). */
export const OCS_HUB_DEPARTMENT_ID = 15;
/** R-028 / R-038 taxonomy `ocs_hub: { requestTypeId: 57 }` (crosswalk.ts:209, :246). */
export const SPANISH_OUTREACH_REQUEST_TYPE_ID = 57;
/** Type 57's "Appointment/Scheduling Related" (ticketing app's dept-15 taxonomy, 2026-12-08). */
export const SPANISH_OUTREACH_SCHEDULING_REASON_ID = 299;
export const SPANISH_OUTREACH_SCHEDULING_REASON = 'Appointment/Scheduling Related';

const SURGERY_DEPARTMENT_ID = 2;
const AFTER_HOURS_DEPARTMENT_ID = 8;
const HVA_HUB_DEPARTMENT_ID = 9;
const APPOINTMENT_REQUEST_TYPE_ID = 32;
const AFTER_HOURS_URGENT_TYPE_ID = 34;
/** R-023: drops or medicines before a scheduled surgery stay with Surgery. */
const SURGERY_MEDICATION_PRE_TYPE_ID = 65;

/** Type-32 reasons that are a new appointment or a reschedule (R-028). */
const R028_REASONS: ReadonlySet<number> = new Set([
  146, // New Appointment Request
  147, // Reschedule Existing Appointment
  150, // Appointment Availability Inquiry
  151, // Same-Day Appointment Request
]);
/** Type-32 reasons that are a consult (R-038). */
/**
 * v315 (provisional): type-32 cancel and confirm (R-030). The table files a
 * Spanish caller's cancel or confirm to the OCS Hub whenever it files one
 * (`voice-table-contract.md` §3, R-030 "es -> OCS Hub (type 57)"); the live
 * cancel/confirm gate decides whether it files at all, and that gate is not
 * touched here. On the legacy path these stayed in the HVA Hub: VA-96114
 * (Support Desk moved it to OCS, 2026-12-10) and VA-95702, VA-95898.
 */
const R030_REASONS: ReadonlySet<number> = new Set([
  148, // Cancel Appointment
  149, // Appointment Confirmation Call
]);
const R038_REASONS: ReadonlySet<number> = new Set([
  152, // Specialist Referral Appointment
]);

export type OcsRule = 'R-028' | 'R-030' | 'R-038' | 'OTHER';

/** 'es', 'es-MX', 'spanish'. Anything else, or nothing, is not Spanish. */
export function isSpanishLanguage(tag: string | undefined | null): boolean {
  if (typeof tag !== 'string') return false;
  const t = tag.trim().toLowerCase();
  return t === 'es' || t.startsWith('es-') || t === 'spanish';
}

/**
 * v315 (Wayne, 2026-12-10): A SPANISH CALLER'S UNCLASSIFIED "OTHER" TICKET GOES
 * TO THE OCS HUB, on any line. Measured, 1,414 voice tickets on Spanish calls
 * in 31 days: staff moved 109 Optical Other, 25 Surgery Other, 17 Tech Other and
 * 11 HVA Other tickets to OCS (the HVA sweep of 2026-12-10 moved more).
 *
 * The pairs are the four departments' own catch-alls (`otherReason.ts`).
 * CLASSIFIED WORK STAYS: only these pairs move, so a refill, a pre-op reason
 * or an eligibility request keeps its department. A ticket whose own words
 * name results or medication (Technicians has no results reason, so those
 * file as its Other) or a symptom stays too, as does a surgeon-coordination
 * Other with a surgeon on it. Real optical work (glasses, contacts, an order,
 * a pickup, a prescription) filed as the catch-all stays in Optical. The destination is the OCS Hub's own catch-all,
 * 15 / type 75 / reason 545, not the scheduling reason.
 */
const OTHER_CATCH_ALLS: ReadonlyArray<{ dept: number; type: number; reason: number }> = [
  { dept: 1, type: 66, reason: 536 }, // Optical
  { dept: 2, type: 65, reason: 535 }, // Surgery
  { dept: 3, type: 72, reason: 542 }, // Technicians
  { dept: 9, type: 69, reason: 539 }, // HVA Hub
];
export const OCS_OTHER_REQUEST_TYPE_ID = 75;
export const OCS_OTHER_REASON_ID = 545;
export const OCS_OTHER_REASON = 'Other - See Description';

export interface SchedulingFiling {
  description?: string;
  departmentId?: number;
  requestTypeId?: number;
  requestReasonId?: number;
  priority?: string;
  routingAskExhausted?: boolean;
  providerId?: number;
}

/** Which table rule sends this filing to the OCS Hub, or null to file it as it is. */
export function spanishSchedulingRule(filing: SchedulingFiling, language: string | undefined): OcsRule | null {
  if (!isSpanishLanguage(language)) return null;
  // Urgent wins over language (R-035; #556, #557).
  if (filing.priority === 'urgent') return null;
  if (filing.departmentId === AFTER_HOURS_DEPARTMENT_ID && filing.requestTypeId === AFTER_HOURS_URGENT_TYPE_ID) return null;

  if (
    OTHER_CATCH_ALLS.some(
      (c) =>
        c.dept === filing.departmentId &&
        c.reason === filing.requestReasonId &&
        (filing.requestTypeId === undefined || filing.requestTypeId === c.type),
    ) &&
    !filing.providerId &&
    // Surgery asks for the surgeon once (R-020): the first attempt is the ask,
    // so only an Other whose ask is spent moves, as for R-038 below.
    (filing.departmentId !== SURGERY_DEPARTMENT_ID || filing.routingAskExhausted === true) &&
    !(typeof filing.description === 'string' && (describesASymptom(filing.description) || namesAClinicalNeed(filing.description) || namesOpticalWork(filing.description, filing.departmentId !== 1)))
  ) {
    return 'OTHER';
  }

  if (filing.departmentId === HVA_HUB_DEPARTMENT_ID) {
    if (filing.requestTypeId !== undefined && filing.requestTypeId !== APPOINTMENT_REQUEST_TYPE_ID) return null;
    if (filing.requestReasonId === undefined) return 'R-028';
    if (R028_REASONS.has(filing.requestReasonId)) return 'R-028';
    if (R038_REASONS.has(filing.requestReasonId)) return 'R-038';
    if (R030_REASONS.has(filing.requestReasonId)) return 'R-030';
    return null;
  }

  if (
    filing.departmentId === SURGERY_DEPARTMENT_ID &&
    filing.routingAskExhausted === true &&
    !filing.providerId &&
    filing.requestTypeId !== SURGERY_MEDICATION_PRE_TYPE_ID &&
    // A Surgery "Other" is not scheduling: it moves only through the OTHER
    // rule above, after its text guard (post-op drops stay in Surgery).
    filing.requestReasonId !== 535
  ) {
    return 'R-038';
  }
  return null;
}

function logMove(rule: OcsRule, from: number | undefined, callSid: string | undefined): void {
  console.info(
    `[SPANISH→OCS] ${rule}: Spanish-speaking caller's scheduling request filed to OCS Hub ` +
      `(dept ${from ?? 'none'} -> ${OCS_HUB_DEPARTMENT_ID}) on ${callSid ?? 'unknown call'}`,
  );
}

/**
 * The create-ticket triple. `language` defaults to what the bridge recorded
 * for the call; pass it to replay a call. Returns the same object when
 * nothing moves.
 */
export function routeSpanishSchedulingToOcs<
  T extends SchedulingFiling & { callData?: { callSid?: string }; lastProviderSeen?: string },
>(params: T, language?: string): { params: T; rule: OcsRule | null } {
  const callSid = params.callData?.callSid;
  // A filing another path already sent to the OCS Hub as type 57 with NO
  // reason (PR #562's no-surgeon Spanish branch, if it lands first) would be
  // refused by /create-ticket, whose schema requires a reason id. It gets
  // the same reason this rule files: one triple, whoever chose the Hub.
  if (
    params.departmentId === OCS_HUB_DEPARTMENT_ID &&
    params.requestTypeId === SPANISH_OUTREACH_REQUEST_TYPE_ID &&
    params.requestReasonId == null
  ) {
    return { params: { ...params, requestReasonId: SPANISH_OUTREACH_SCHEDULING_REASON_ID }, rule: null };
  }
  const lang = language ?? (callSid ? filingLanguageFor(callSid) : undefined);
  const rule = spanishSchedulingRule(params, lang);
  if (!rule) return { params, rule: null };
  const moved: T = {
    ...params,
    departmentId: OCS_HUB_DEPARTMENT_ID,
    requestTypeId: rule === 'OTHER' ? OCS_OTHER_REQUEST_TYPE_ID : SPANISH_OUTREACH_REQUEST_TYPE_ID,
    requestReasonId: rule === 'OTHER' ? OCS_OTHER_REASON_ID : SPANISH_OUTREACH_SCHEDULING_REASON_ID,
  };
  // Surgery-only fields: the unassigned-surgeon exit and the surgeon's name.
  delete moved.routingAskExhausted;
  delete moved.providerId;
  delete moved.lastProviderSeen;
  logMove(rule, params.departmentId, callSid);
  return { params: moved, rule };
}

export interface SubmitScheduling {
  callSid?: string;
  departmentId?: number;
  priority?: string;
  routingAskExhausted?: boolean;
  suggestedRequestTypeId?: number;
  suggestedRequestReasonId?: number;
  suggestedRequestReason?: string;
  suggestedUrgent?: boolean;
  /** The request text, so the Other rule's symptom/clinical/optical guard reads it. */
  reasonForCalling?: string;
  additionalDetails?: string;
}

/**
 * The /submit-ticket shape (the after-hours line): an explicit department and
 * a classification hint. No department means the app decides; left alone.
 */
export function spanishSubmitRoute<T extends SubmitScheduling>(params: T, language?: string): { params: T; rule: OcsRule | null } {
  if (params.departmentId === undefined) return { params, rule: null };
  if (params.suggestedUrgent === true) return { params, rule: null };
  const lang = language ?? (params.callSid ? filingLanguageFor(params.callSid) : undefined);
  const rule = spanishSchedulingRule(
    {
      departmentId: params.departmentId,
      requestTypeId: params.suggestedRequestTypeId,
      requestReasonId: params.suggestedRequestReasonId,
      priority: params.priority,
      routingAskExhausted: params.routingAskExhausted,
      description: [params.reasonForCalling, params.additionalDetails].filter(Boolean).join(' ') || undefined,
    },
    lang,
  );
  if (!rule) return { params, rule: null };
  const other = rule === 'OTHER';
  const moved: T = {
    ...params,
    departmentId: OCS_HUB_DEPARTMENT_ID,
    suggestedRequestTypeId: other ? OCS_OTHER_REQUEST_TYPE_ID : SPANISH_OUTREACH_REQUEST_TYPE_ID,
    suggestedRequestReasonId: other ? OCS_OTHER_REASON_ID : SPANISH_OUTREACH_SCHEDULING_REASON_ID,
    suggestedRequestReason: other ? OCS_OTHER_REASON : SPANISH_OUTREACH_SCHEDULING_REASON,
  };
  delete moved.routingAskExhausted;
  logMove(rule, params.departmentId, params.callSid);
  return { params: moved, rule };
}
