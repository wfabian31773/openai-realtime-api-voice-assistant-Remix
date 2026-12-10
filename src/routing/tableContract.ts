/**
 * The ticketing app's master routing table contract, Remix side.
 *
 * Source of truth: `CrosswalkPayloadSchema` in wfabian31773/ticketing-app
 * `lib/routing/crosswalk-payload.ts` (resolver `decideCrosswalk`,
 * `lib/routing/crosswalk.ts`), as read at ticketing main 357d2ebb on
 * 2026-12-10. Code beats docs (/workspace/routing/voice-table-contract.md).
 * Only the enums and the fields this agent sends are copied here; a
 * contract test pins them to the values the ticketing app accepts.
 *
 * Never put a department (`department`, `departmentId`, `requestTypeId`,
 * `requestReasonId`, `queue`) in a table payload: the table picks the
 * department, type, reason, assignee and priority.
 */

/** P28 / P29. 26 values, 1:1 with the table's needs. */
export const REQUEST_TYPES = [
  'urgent_symptom', 'appointment_new', 'reschedule', 'cancel', 'confirm', 'consult',
  'surgery', 'surgery_medication_pre', 'medication', 'test_results', 'records',
  'rx_copy_or_help', 'glasses_order', 'contact_lens', 'lab_job', 'billing',
  'insurance_coverage', 'referral_professional', 'referral_patient', 'return_call',
  'info_only', 'interpreter_spanish_outreach', 'complaint', 'staff_internal',
  'no_request', 'other',
] as const;
export type RequestType = typeof REQUEST_TYPES[number];

/** P02. Billing, Research, SI and scheduling lines have no value yet (Codez ask). */
export const ENTRY_LINES = ['tech', 'pcp', 'surgery', 'optical', 'records', 'after_hours_no_ivr', 'npx_outreach', 'other'] as const;
export type EntryLine = typeof ENTRY_LINES[number];

/** P07 */
export const CALLER_TYPES = ['patient', 'family_caregiver', 'outside_office', 'pharmacy_pbm', 'lab_vendor', 'health_plan', 'other_business', 'staff'] as const;
export type CallerType = typeof CALLER_TYPES[number];

/** P33 */
export const SURGERY_STATUSES = ['before', 'after', 'no_surgery', 'unknown_after_asking'] as const;
export type SurgeryStatus = typeof SURGERY_STATUSES[number];

/** Section 3b. */
export const DONT_FILE_CODES = ['DF-01', 'DF-02', 'DF-03', 'DF-04', 'DF-05', 'DF-06', 'DF-07', 'DF-08', 'DF-09', 'DF-10', 'DF-11'] as const;
export type DontFileCode = typeof DONT_FILE_CODES[number];

/**
 * The structured fields this agent sends (a subset of P01-P52). Every field
 * is optional on the wire; the table's gate decides what is required.
 * `entry_line`, `caller_language` and `request_type` always travel together
 * (a payload with the first two and no request_type is DF-01, no ticket).
 */
export interface TablePayload {
  call_sid?: string;
  entry_line: EntryLine;
  caller_language: 'en' | 'es' | `other:${string}`;
  request_type: RequestType;
  secondary_request_type?: RequestType;
  request_text: string;
  summary_en?: string;
  caller_type?: CallerType;
  patient_match_status?: 'matched' | 'multiple_candidates' | 'not_found' | 'not_attempted';
  patient_first_name?: string;
  patient_last_name?: string;
  /** YYYY-MM-DD only. */
  patient_dob?: string;
  dob_source?: 'record' | 'spoken';
  callback_number?: string;
  callback_belongs_to?: 'caller' | 'patient' | 'office';
  /** Ticketing-app `locations.id` (from /api/voice-agent/lookup), never a NextGen id. */
  home_location_id?: number;
  location_source?: 'record_confirmed_clinic' | 'record_next_appt' | 'record_last_visit' | 'asked' | 'none';
  /** Ticketing-app `providers.id` (from /api/voice-agent/lookup), never a NextGen id. */
  surgeon_provider_id?: number;
  surgeon_source?: 'record_surgery_booking' | 'record_next_appt' | 'record_last_visit' | 'asked' | 'none';
  urgent_symptom?: boolean;
  surgery_status?: SurgeryStatus;
}

/** Keys that must never reach the table path (contract §0.2, G15). */
export const DEPARTMENT_KEYS = ['department', 'departmentId', 'requestTypeId', 'requestReasonId', 'queue'] as const;
