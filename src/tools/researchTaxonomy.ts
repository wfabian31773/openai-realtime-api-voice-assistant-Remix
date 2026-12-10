/**
 * The Research line's categories (v305): department 11, "Research".
 *
 * Read from the ticketing database (vsmcxhxeirkoobmjcrbn) on 2026-12-09, all
 * active (Support Desk reactivated department 11 that morning, conf 2120):
 *
 *   type 44 Clinical Trial Inquiry   219 Retina Research, 220 Glaucoma Research,
 *                                    221 General Trial Information, 222 Eligibility Check
 *   type 45 Study Participation      223 Schedule Study Visit, 224 Study Compensation,
 *                                    225 Side Effects Report, 226 Study Documents
 *   type 46 Research Coordination    227 Protocol Question, 228 Data Request,
 *                                    229 Sponsor Communication, 230 IRB Inquiry
 *   type 71 General / Other          541 Other - See Description
 *
 * The voice side's old ids for these (300–311, answeringServiceTicketing.ts)
 * were never rows in the ticketing app; they are renumbered there by this PR.
 *
 * ORDER MATTERS. A side effect is checked first because it is the one safety
 * case (it files urgent); then the business callers' words (IRB, data,
 * protocol, sponsor), which are specific; then a participant's logistics; then
 * the inquiry reasons, most specific first.
 */
import { fold } from './queueRouting';

export const RESEARCH_DEPARTMENT_ID = 11;
export const SIDE_EFFECTS_REASON_ID = 225;

export interface ResearchReason {
  requestTypeId: number;
  requestType: string;
  requestReasonId: number;
  requestReason: string;
}

interface Rule extends ResearchReason {
  cues: RegExp;
}

const INQUIRY = { requestTypeId: 44, requestType: 'Clinical Trial Inquiry' };
const PARTICIPATION = { requestTypeId: 45, requestType: 'Study Participation' };
const COORDINATION = { requestTypeId: 46, requestType: 'Research Coordination' };

const RULES: Rule[] = [
  { ...PARTICIPATION, requestReasonId: 225, requestReason: 'Side Effects Report',
    cues: /\b(?:side[- ]effects?|adverse\s+(?:event|reaction|effect)s?|reaction\s+(?:to|after|from)|reacting\s+to|(?:had|having|got|get)\s+(?:a|an)\s+(?:bad\s+)?reaction|after\s+(?:the|my)\s+(?:study\s+)?(?:injection|shot|study\s+drug|dose)|since\s+(?:the|my|her|his)\s+(?:study\s+)?(?:injection|shot|study\s+drug|drops|treatment|dose)|efectos?\s+secundarios?|reaccion)\b/ },
  { ...COORDINATION, requestReasonId: 230, requestReason: 'IRB Inquiry', cues: /\b(?:irb|institutional\s+review|ethics\s+(?:board|committee)|review\s+board)\b/ },
  { ...COORDINATION, requestReasonId: 228, requestReason: 'Data Request',
    cues: /\b(?:data\s+(?:request|query|queries)|queries\s+on|source\s+documents?|case\s+report\s+forms?|crfs?|edc)\b/ },
  { ...COORDINATION, requestReasonId: 227, requestReason: 'Protocol Question', cues: /\b(?:protocol|amendment|deviation|inclusion\s+criteria|exclusion\s+criteria)\b/ },
  { ...COORDINATION, requestReasonId: 229, requestReason: 'Sponsor Communication',
    cues: /\b(?:sponsor|monitor|monitoring\s+visit|cra|cro|site\s+visit|site\s+initiation|close[- ]out\s+visit)\b/ },
  { ...PARTICIPATION, requestReasonId: 224, requestReason: 'Study Compensation',
    cues: /\b(?:compensation|compensated|stipend|reimburse\w*|paid\s+for\s+(?:the|my)\s+(?:visit|study)|study\s+payment|payment\s+for\s+(?:the|my)\s+(?:visit|study)|mileage|parking|pago\s+del\s+estudio)\b/ },
  { ...PARTICIPATION, requestReasonId: 226, requestReason: 'Study Documents', cues: /\b(?:consent|documents?|paperwork|forms?|letter|copy\s+of)\b/ },
  { ...PARTICIPATION, requestReasonId: 223, requestReason: 'Schedule Study Visit',
    cues: /\b(?:study\s+visit|next\s+visit|visit\s+window|schedule|reschedule|appointment|cita)\b/ },
  { ...INQUIRY, requestReasonId: 222, requestReason: 'Eligibility Check',
    cues: /\b(?:eligib\w*|qualif\w*|join|enroll\w*|sign\s+up|participat\w*|be\s+in\s+(?:a|the|your)\s+(?:study|trial)|volunteer|referr\w*|participar|inscribir)\b/ },
  { ...INQUIRY, requestReasonId: 219, requestReason: 'Retina Research',
    cues: /\b(?:retina\w*|macular|amd|wet\s+amd|dry\s+amd|geographic\s+atrophy|diabetic\s+(?:retinopathy|macular)|dme|vein\s+occlusion|degeneracion\s+macular)\b/ },
  { ...INQUIRY, requestReasonId: 220, requestReason: 'Glaucoma Research', cues: /\b(?:glaucoma|eye\s+pressure|iop)\b/ },
  { ...INQUIRY, requestReasonId: 221, requestReason: 'General Trial Information',
    cues: /\b(?:trials?|stud(?:y|ies)|research|estudio|investigacion)\b/ },
];

export const RESEARCH_OTHER: ResearchReason = {
  requestTypeId: 71, requestType: 'General / Other', requestReasonId: 541, requestReason: 'Other - See Description',
};

export const RESEARCH_REASONS: ReadonlyArray<ResearchReason> = [
  ...RULES.map(({ cues: _c, ...r }) => r),
  RESEARCH_OTHER,
];

export function researchReasonById(id: number): ResearchReason | null {
  return RESEARCH_REASONS.find((r) => r.requestReasonId === id) ?? null;
}

export function classifyResearchRequest(text: string): { classification: ResearchReason; isCatchAll: boolean } {
  const t = fold(text);
  for (const r of RULES) {
    if (r.cues.test(t)) {
      const { cues: _c, ...reason } = r;
      return { classification: reason, isCatchAll: false };
    }
  }
  return { classification: RESEARCH_OTHER, isCatchAll: true };
}

/** A side-effect report, by the words or by the reason. */
export function isSideEffectReport(text: string, reasonId?: number): boolean {
  if (reasonId === SIDE_EFFECTS_REASON_ID) return true;
  return classifyResearchRequest(text).classification.requestReasonId === SIDE_EFFECTS_REASON_ID;
}

/** The caller roles the line asks for (Wayne's Dec 5 plan). */
export const RESEARCH_CALLER_ROLES = ['patient', 'participant', 'sponsor_monitor', 'other_office', 'other'] as const;
export type ResearchCallerRole = (typeof RESEARCH_CALLER_ROLES)[number];
export const RESEARCH_ROLE_TEXT: Record<ResearchCallerRole, string> = {
  patient: 'Patient',
  participant: 'Study participant',
  sponsor_monitor: 'Sponsor / monitor',
  other_office: 'Another office',
  other: 'Other',
};
/** The roles that are a patient: their name and date of birth go on the ticket. */
export function roleIsAPatient(role: ResearchCallerRole): boolean {
  return role === 'patient' || role === 'participant';
}

/**
 * The standard emergency advice, as the after-hours line gives it: the ER if it
 * is severe or getting worse, 911 if it is life-threatening.
 */
export const RESEARCH_EMERGENCY_ADVICE =
  'If it is severe or getting worse, please go to the nearest emergency room, or call 911 if it is life-threatening.';

/** The per-call value the research tool notes and the teardown sweep reads (v305). */
export const RESEARCH_ROLE_VALUE = 'research_caller_role';

/**
 * v312: a side-effect report also files in After Hours (staffed), under this key
 * suffix. It is a `-pN` key so the durable outbox takes it on the first attempt
 * (it accepts only `call-<sid>` and `call-<sid>-p<n>`); Research uses no other
 * `-pN`, so 90 cannot collide.
 */
export const RESEARCH_ALERT_KEY_SUFFIX = '-p90';
export const RESEARCH_ALERT_LINE =
  'RESEARCH SIDE-EFFECT REPORT — urgent. Filed here because the Research queue is not staffed; the Research ticket holds the same report.';

/** A side-effect report filed with no number at all: none given, caller ID withheld (v312). */
export const CALLBACK_UNAVAILABLE_LINE =
  'CALLBACK NUMBER UNAVAILABLE — none was given and caller ID was withheld. Find the caller from the call record.';
