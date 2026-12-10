/**
 * v311: WHAT THE CALLER NEEDS, NOT WHERE IT GOES.
 *
 * Wayne, 2026-12-10: "shouldn't routing be part of the master router rather
 * than code for a specific department ... so this would all be handled once
 * without errors". The ticketing app's master routing table (ticketing-app
 * lib/routing/crosswalk.ts) picks the department, the request type, the
 * reason and the assignee from a `request_type` (P28). This file is the one
 * place the voice agent's classifiers become that `request_type`.
 *
 * The line classifiers (`classify_*_request`, `detectCrossQueue`,
 * `opticalLineVisitAskPair`) still READ the caller's words: their output is a
 * (request type id, reason id) pair from the Support Center taxonomy, which
 * names an intent ("Eye Drop Refill", "Reschedule Existing Appointment").
 * Only that intent is used. The department the pair belongs to is discarded;
 * nothing on the structured path picks one.
 *
 * Ids are the Support Center's own `request_types` / `request_reasons`, read
 * from the ticketing database on 2026-12-10.
 */
import type { EntryLine, RequestType, SurgeryStatus } from './tableContract';

/** Reason id -> request_type. Reasons win over their type. */
const BY_REASON: Readonly<Record<number, RequestType>> = {
  // Optical (dept 1): frames, lenses, pickup, contacts.
  1: 'glasses_order', 2: 'glasses_order', 3: 'glasses_order', 4: 'glasses_order', 5: 'glasses_order',
  6: 'glasses_order', 7: 'rx_copy_or_help', 8: 'glasses_order', 9: 'glasses_order', 10: 'glasses_order',
  11: 'contact_lens', 12: 'contact_lens', 13: 'contact_lens', 14: 'contact_lens', 15: 'contact_lens',
  20: 'glasses_order', 21: 'contact_lens', 22: 'glasses_order',
  // Surgery (dept 2). Every procedure reason is a surgery request (R-004);
  // 529 is drops before surgery (R-023).
  529: 'surgery_medication_pre',
  // Billing (dept 4); 74 is a records copy.
  74: 'records',
  // After Hours (dept 8), as the after-hours line reads them.
  166: 'info_only', 167: 'insurance_coverage', 168: 'billing', 169: 'test_results', 170: 'info_only',
  171: 'test_results', 172: 'other', 173: 'return_call', 174: 'return_call', 175: 'test_results',
  176: 'test_results', 177: 'consult',
  // HVA Hub (dept 9).
  146: 'appointment_new', 147: 'reschedule', 148: 'cancel', 149: 'confirm', 150: 'appointment_new',
  151: 'appointment_new', 152: 'appointment_new',
  178: 'insurance_coverage', 179: 'insurance_coverage', 180: 'insurance_coverage', 181: 'insurance_coverage',
  182: 'surgery', 183: 'surgery', 184: 'surgery', 185: 'surgery',
  189: 'appointment_new', 190: 'reschedule', 191: 'cancel', 192: 'confirm',
  193: 'billing', 194: 'billing', 195: 'billing', 196: 'billing',
  293: 'interpreter_spanish_outreach', 294: 'interpreter_spanish_outreach',
  // Technicians (dept 3).
  153: 'medication', 154: 'medication', 155: 'medication', 156: 'medication', 157: 'contact_lens', // 157 Contact Lens Prescription Renewal (R-002)
  158: 'medication', 207: 'medication', 208: 'medication', 209: 'medication', 210: 'medication',
  211: 'medication', 212: 'medication', 213: 'medication', 214: 'medication',
  216: 'records',
  // 218 (referral coordination) stays 'medication' on purpose: the table has no
  // referral_patient rule, so that type would fall to R-039 After Hours, while
  // staff kept 6 of 7 of these in Technicians. Codez ask: a rule for it.
  // OCS Hub (dept 15).
  295: 'interpreter_spanish_outreach', 296: 'interpreter_spanish_outreach', 297: 'medication',
  298: 'surgery', 299: 'appointment_new', 300: 'insurance_coverage', 552: 'appointment_new',
  553: 'appointment_new', 554: 'reschedule', 555: 'surgery', 556: 'surgery',
  // Medical Records (dept 16).
  500: 'records', 501: 'records', 502: 'records', 503: 'records', 504: 'records', 547: 'records',
  // Each department's "Other - See Description". A reader that lands here
  // has read the subject ("an optical matter", "a medication matter") but
  // not the reason, so the subject is the need. 539 is the HVA Hub's, whose
  // work is scheduling (#562's no-surgeon appointment request); 538 After
  // Hours' and 545 OCS Hub's carry no subject and stay 'other'.
  536: 'glasses_order', 542: 'medication', 535: 'surgery', 539: 'appointment_new', 548: 'billing',
  538: 'other', 545: 'other', 550: 'other',
};

/** Request type id -> request_type, when the reason is not listed. */
const BY_TYPE: Readonly<Record<number, RequestType>> = {
  1: 'glasses_order', 2: 'glasses_order', 3: 'contact_lens', 5: 'glasses_order',
  10: 'surgery', 11: 'surgery', 12: 'surgery', 13: 'surgery', 65: 'surgery',
  15: 'billing', 16: 'billing', 17: 'billing', 18: 'billing', 41: 'billing',
  34: 'urgent_symptom',
  6: 'medication', 7: 'medication', 33: 'medication', 56: 'medication',
  32: 'appointment_new', 40: 'appointment_new', 84: 'appointment_new', 57: 'appointment_new',
  37: 'insurance_coverage', 38: 'surgery', 85: 'surgery',
  54: 'interpreter_spanish_outreach', 55: 'interpreter_spanish_outreach',
  58: 'records',
  66: 'glasses_order', 72: 'medication', 69: 'appointment_new', 77: 'records', 78: 'billing',
};

/**
 * A line's own catch-all ("Other - See Description", a callback, a form, a
 * referral the line's team handles) is the line's base need. The table's
 * catch-all R-039 is After Hours, which is not where a tech-line callback
 * belongs (Codez ask: a line-default rule, AUDIT.md §4).
 */
const LINE_BASE: Readonly<Partial<Record<EntryLine, RequestType>>> = {
  tech: 'medication',
  optical: 'glasses_order',
  surgery: 'surgery',
  records: 'records',
};

export function requestTypeFromPair(
  pair: { requestTypeId?: number | null; requestReasonId?: number | null },
  line: EntryLine,
): RequestType {
  const byReason = pair.requestReasonId != null ? BY_REASON[pair.requestReasonId] : undefined;
  if (byReason) return byReason;
  const byType = pair.requestTypeId != null ? BY_TYPE[pair.requestTypeId] : undefined;
  if (byType) return byType;
  return LINE_BASE[line] ?? 'other';
}

/**
 * P33 from the caller's own words. Before or after a surgery decides whether
 * a medication need is Surgery's (R-023) or Technicians' (R-003): C-022, "any
 * medication post surgery goes to technicians and pre surgery goes to
 * surgery" (Wayne's ruling of 2026-12-10 for the tech line). Both or neither
 * named: no status, and the table routes by request_type alone.
 */
const SURGERY_NOUN = String.raw`(?:(?:cataract|eye|lasik|prk|retina|retinal|glaucoma|yag|laser|eyelid|second[- ]eye|first[- ]eye)\s+)?(?:surgery|surgeries|procedure|operation|cirug[ií]a|operaci[oó]n)`;
const OWNER = String.raw`(?:(?:my|the|her|his|their|your|our|patient'?s|upcoming|scheduled|next|planned|recent|first|second)\s+){0,3}`;
const BEFORE_SURGERY = new RegExp(
  String.raw`\bpre[- ]?op(?:erative)?\b|\bpre[- ]?surg(?:ery|ical)\b|\bbefore\s+${OWNER}${SURGERY_NOUN}|\bprior\s+to\s+${OWNER}${SURGERY_NOUN}` +
  String.raw`|\b(?:upcoming|scheduled|planned|future)\s+${SURGERY_NOUN}|\b${SURGERY_NOUN}\s+(?:is\s+)?(?:scheduled|coming\s+up|next|tomorrow|this\s+week)` +
  String.raw`|\bantes\s+de\s+(?:la|su|mi)\s+(?:cirug[ií]a|operaci[oó]n)`,
  'i',
);
/**
 * A dated surgery ("surgery on December 15", "surgery on Monday") with no
 * past-tense cue reads as ahead (30-day replay: 5 staff moves to Surgery, 0
 * kept in Technicians). It is the weaker cue: any AFTER cue beats it, so
 * "drops following surgery on Monday" is post-op (Codex P2 on #576).
 */
const DATED_SURGERY = new RegExp(
  String.raw`\b${SURGERY_NOUN}\s+(?:is\s+)?(?:on|for)\s+(?:(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(?:the\s+)?\d{1,2}\b)`,
  'i',
);
/** A past qualifier anywhere in the words ("surgery on Monday last week") keeps the dated fallback from reading ahead (Codex P2 on #576). */
const PAST_QUALIFIER = /\b(?:last\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:days?|weeks?|months?)\s+ago|ago|yesterday|earlier|already|recently)\b/i;
const AFTER_SURGERY = new RegExp(
  String.raw`\bpost[- ]?op(?:erative)?\b|\bpost[- ]?surg(?:ery|ical)\b|\bafter\s+${OWNER}${SURGERY_NOUN}|\bhad\s+${OWNER}${SURGERY_NOUN}` +
  String.raw`|\b(?:since|following|from)\s+${OWNER}${SURGERY_NOUN}|\b${SURGERY_NOUN}\s+was\s+on\b|\b${SURGERY_NOUN}\s+(?:was\s+)?(?:yesterday|last\s+week|done)|\bdespu[eé]s\s+de\s+(?:la|su|mi)\s+(?:cirug[ií]a|operaci[oó]n)`,
  'i',
);

export function surgeryStatusFrom(text: string): SurgeryStatus | undefined {
  const before = BEFORE_SURGERY.test(text);
  const after = AFTER_SURGERY.test(text);
  if (before && !after) return 'before';
  if (after && !before) return 'after';
  if (!before && !after && DATED_SURGERY.test(text) && !PAST_QUALIFIER.test(text)) return 'before';
  return undefined;
}

/** Surgery-line reasons that are a visit ask when no surgeon is known (#562: an appointment request). */
const SURGERY_VISIT_REASONS: ReadonlySet<number> = new Set([42, 43, 47, 48, 49, 50, 52, 54, 57, 59]);

export interface Intake {
  request_type: RequestType;
  secondary_request_type?: RequestType;
  surgery_status?: SurgeryStatus;
}

/**
 * The classifier's pair and the caller's words -> the table's intake fields.
 * `urgent` is the urgent-symptom filing (R-035): it never changes here.
 */
/** The catch-all pair only, and the words must make contact lenses the ask ("wearing contacts until my glasses are ready" is not). */
const CONTACT_LENS_ASK = /(?:question|about|order|renew\w*|refill|prescription|rx|trial|supply|reorder|need|want)\b[^.?!]{0,40}\bcontact(?:s|\s+lens(?:es)?)\b|\bcontact(?:s|\s+lens(?:es)?)\s+(?:order|renewal|prescription|rx|question|trial|supply)|\bcontactos\b|\blentes\s+de\s+contacto/i;

export function intakeFor(input: {
  line: EntryLine;
  pair: { requestTypeId?: number | null; requestReasonId?: number | null };
  text: string;
  urgent?: boolean;
}): Intake {
  if (input.urgent) return { request_type: 'urgent_symptom' };
  let requestType = requestTypeFromPair(input.pair, input.line);
  // The optical catch-all pair (66/536) is also what the tech contact-lens
  // fallback files (Codex P2 on #576): the words keep the lens intent.
  if (requestType === 'glasses_order' && input.line === 'tech' && input.pair.requestReasonId === 536 && CONTACT_LENS_ASK.test(input.text)) {
    requestType = 'contact_lens';
  }
  const status = surgeryStatusFrom(input.text);
  // Tech reason 156 is "Post-Surgery Medication Refill": after, unless the
  // caller said before.
  const surgeryStatus = status ?? (input.pair.requestReasonId === 156 ? 'after' : undefined);
  if (requestType === 'medication' && surgeryStatus === 'before') requestType = 'surgery_medication_pre';
  const intake: Intake = { request_type: requestType };
  // A pre-op drops reading (529) is not demoted by an "after" cue: a second-eye
  // caller names both surgeries. The table's G9 would demote it, so no
  // conflicting status is sent with it.
  const conflicting = requestType === 'surgery_medication_pre' && surgeryStatus === 'after';
  if (surgeryStatus && !conflicting && (requestType === 'medication' || requestType === 'surgery_medication_pre' || requestType === 'surgery')) {
    intake.surgery_status = surgeryStatus;
  }
  // G6 with a secondary (R-031): a surgery visit ask with no surgeon files as
  // a consult (R-038, HVA Hub in English, OCS Hub in Spanish), as #562 did.
  // Any other surgery need with no surgeon is the table's DF-06.
  if (requestType === 'surgery' && input.pair.requestReasonId != null && SURGERY_VISIT_REASONS.has(input.pair.requestReasonId)) {
    intake.secondary_request_type = 'consult';
  }
  return intake;
}
