/**
 * v336 — A BOOKING SENT TO THE HVA HUB FROM ANOTHER LINE ASKS FOR THE OFFICE, ONCE.
 *
 * The HVA Hub books at an office. Wayne, 2026-12-07 (Rule 1 of the no-surgeon
 * ruling): "the consult is booked at an office"; `file_surgery_ticket` already
 * asks "Which of our offices would be easiest for you to come to?" when it
 * re-files a no-surgeon request to the Hub. The optical line asks every caller
 * for their office before filing (ruling 2026-09-01: ask once, then file).
 *
 * The cross-line redirect never asked. A new patient who rings the surgery or
 * the medication line for a first consult or exam is routed to the Hub by
 * `detectCrossQueue` (v240), has no record to carry an office from, and the
 * ticket filed with none. Support Center, 14 days to 2026-12-16: 42 HVA Hub
 * tickets redirected from the surgery and tech lines filed with no office, 33
 * of them new patients (optical's own redirects: 6 of 50 new patients).
 *
 * So the redirect asks exactly once, and only when nothing holds an office: the
 * caller named none and the verified record for this patient holds none (RULE
 * ZERO: a field the record holds is never asked). The second attempt files
 * whatever it has, so a caller who cannot name an office never loses the
 * request. The count is keyed on the real CallSid (gateAttempts), never on a
 * model argument.
 */
import { gateRefusalsSoFar, noteGateRefusal } from './gateAttempts';
import { missing, type MissingFields } from './registry';
import { validatedPatientFor } from './ticketIdentity';
import { usualOfficeFor } from './verifiedIdentity';

export const HVA_HUB_DEPARTMENT_ID = 9;
export const HUB_OFFICE_ASK = 'Which of our offices would be easiest for you to come to?';
/**
 * The Hub reasons that book a new visit (hubTaxonomy.ts): 146 New Appointment
 * Request, 151 Same-Day, 152 Specialist Referral Appointment. A cancellation,
 * confirmation, reschedule or eligibility question is not asked for an office
 * (Codex P2 on #616).
 */
export const HUB_BOOKING_REASON_IDS: ReadonlySet<number> = new Set([146, 151, 152]);
/** Its own counter: the optical-destination `location` count means something else. */
export const HUB_OFFICE_FIELD = 'hub_office';

export interface HubOfficeInput {
  callSid: string | undefined;
  tool: string;
  /** Where this ticket is about to file. */
  filedDepartmentId: number;
  /** True only when `detectCrossQueue` sent it there (not an urgent filing). */
  redirected: boolean;
  /** The Hub reason the redirect chose. */
  reasonId: number | undefined;
  /** The office the caller named, sanitised. */
  namedOffice: string | undefined;
  first: string;
  last: string;
  dob: string;
}

/** The office the verified record holds for this patient, if any. */
export function recordOfficeFor(callSid: string | undefined, first: string, last: string, dob: string): string | undefined {
  const validated = validatedPatientFor(callSid, first, last, dob);
  return validated?.nextAppointment?.location
    || validated?.lastVisit?.location
    || validated?.confirmedClinic
    || usualOfficeFor(callSid, first, last, dob)
    || undefined;
}

/** The one-time office ask, or null to file. */
export function hubBookingOfficeAsk(input: HubOfficeInput): MissingFields | null {
  if (!input.redirected || input.filedDepartmentId !== HVA_HUB_DEPARTMENT_ID) return null;
  if (input.reasonId === undefined || !HUB_BOOKING_REASON_IDS.has(input.reasonId)) return null;
  if (input.namedOffice) return null;
  if (recordOfficeFor(input.callSid, input.first, input.last, input.dob)) return null;
  if (gateRefusalsSoFar(input.callSid, input.tool, HUB_OFFICE_FIELD) > 0) return null;
  // A sentinel or test CallSid counts nothing, so it is never asked: an ask
  // that cannot be spent would loop.
  if (noteGateRefusal(input.callSid, input.tool, HUB_OFFICE_FIELD) === 0) return null;
  console.info(`[${input.tool}] Hub booking with no office on the call or the record — asking once (v336)`);
  return missing(['location'], HUB_OFFICE_ASK);
}
