/**
 * v310 — AN OFFICE'S REQUEST IS READ FOR "ABOUT ONE PATIENT?" BEFORE IT FILES.
 *
 * v235 asks a professional the patient's name and date of birth before filing
 * when the request concerns a patient, and on a purpose whose policy row asks
 * no patient (`service_inquiry` above all) that depends on the model's
 * `requestIsAboutAPatient`. v291 covered pharmacies. Offices, clinics and
 * plans were left to the model, and it did not set the flag: the intake ran
 * purpose, then name, said "nothing more to ask", and the model filed.
 *
 * MEASURED, the Daybooks of Tue 2026-12-08 and Wed 2026-12-09: 7 PCP tickets
 * from an office with no patient on them, the patient never asked (PCP-95155,
 * PCP-95273, VA-95486, PCP-95770, PCP-95878, PCP-95922, PCP-95937). On every
 * one `requestIsAboutAPatient` was never sent, and on 5 the model's own
 * narrative said what it was about: a medication clarification, a pre-op
 * order, a pre-op clearance "for a specific patient", a prescription, a report.
 *
 * THE CHANGE. Classification stays the model's job (standing rule: extraction
 * is the LLM's, not a regex's). What changes is the reply at the dead end:
 * when the intake has nothing left to ask and the read is still missing, the
 * done-intake reply asks for it first (`ABOUT_A_PATIENT_STEP` in refusals.ts)
 * instead of only "connect, answer or file". A true read then runs the v235
 * questions as before. No filing is refused: a model that files anyway files
 * exactly as on main. An explicit false, a patient on the phone, a purpose
 * that already asks for the patient, a pharmacy (v291), or a patient already
 * named are all unchanged, and nothing here decides who gets a ticket.
 *
 * ONLY `service_inquiry` (review of #575). The 24-day replay (2026-11-16..12-09)
 * put 465 calls under the read, 314 of the 404 nameless office filings on
 * `service_inquiry`; the rest were `provider_information`, `plan_participation`,
 * `pharmaceutical_representative` and the surveys, which are about the practice,
 * not a patient. Those file as on main, without the read.
 *
 * A CALLER WHO ASKED FOR A PERSON skips the read while a transfer is open
 * (`ABOUT_A_PATIENT_STEP`): it would otherwise hold the dial on v235's name and
 * date of birth.
 */
import { requestConcernsAPatient, type PcpConversationState } from './director';

/** True when the model has not said whether this professional's request is about one patient. */
export function aboutAPatientUnread(state: PcpConversationState): boolean {
  if (state.callPurpose === 'patient_caller' || state.callerIsThePatient) return false;
  if (!state.callPurpose) return false;
  // Only the general inquiry slug; the other no-patient purposes are about the practice.
  if (state.callPurpose !== 'service_inquiry') return false;
  // Only a caller who named an organisation or facility (Codex P2 on #575):
  // a person asking a general question is not an office request.
  if (!state.callerOrganization?.trim() && !state.callerFacilityType) return false;
  if (state.requestIsAboutAPatient !== undefined) return false;
  return !requestConcernsAPatient(state);
}
