import type { PatientScheduleContext } from './scheduleLookupService';
import { minutesOf, toIsoDate } from './nextAppointment';
import { SURGERY_TIME_INSTRUCTION, SURGERY_TIME_NOTE } from './surgeryTime';

export interface AppointmentClaim {
  provider?: string;
  office?: string;
}

/** Shared failure contract, including failures before an identity was found. */
export function unavailableAppointmentAccess() {
  return {
    appointment_access: 'unavailable', read_only: true,
    has_upcoming_appointments: null,
    scheduling_action: 'request_schedule_review',
    appointment_instruction: 'The schedule could not be read now. This does not mean there are no bookings. Take a request to check the schedule; do not promise a new booking.',
  };
}

function label(value: string | undefined, kind: keyof AppointmentClaim): string {
  let text = (value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  text = text.replace(/[.,]/g, '');
  text = kind === 'provider'
    ? text.replace(/^dr\s+/, '').replace(/\s+(md|do|od)$/, '')
    : text.replace(/^(azul vision|atlantis eyecare)\s+/, '');
  return text.replace(/\s+/g, ' ').trim();
}

/** Read-only view of the joined record. No demographics, persistence or routing. */
export function appointmentAccess(
  context: PatientScheduleContext,
  certain: boolean,
  claim: AppointmentClaim = {},
) {
  if (!certain) return {
    appointment_access: 'identity_required', read_only: true,
    scheduling_action: 'establish_identity',
    appointment_instruction: 'Confirm the patient before reading appointment details. Do not guess between records.',
  };
  if (context.scheduleReadStatus === 'unavailable' ||
      (!context.scheduleReadStatus && !context.patientFound)) return unavailableAppointmentAccess();
  /**
   * v308 — AN EMPTY CHART IS NOT "NO APPOINTMENTS" (VA-95820). The patient was
   * identified, the read worked, and the chart holds no visit at all, past or
   * future. That is almost always a second chart (another surname spelling,
   * a merge NextGen has not done), not a patient with nothing booked: the
   * VA-95820 caller had a consult the next day on her other chart and was told
   * she had none. So the agent says it cannot SEE one, never that there is none,
   * and takes the request for the team to check.
   */
  if (context.patientFound && !context.scheduleTruncated &&
      !(context.upcomingAppointments?.length) && !(context.pastAppointments?.length) &&
      !context.totalAppointmentsFound) return {
    appointment_access: 'empty_chart', read_only: true,
    upcoming_appointments: [], next_appointment: null,
    has_upcoming_appointments: null,
    scheduling_action: 'request_schedule_review',
    appointment_instruction: 'This record shows no visits at all, past or future, which usually means their appointments are kept on another chart. ' +
      'Do NOT tell the caller they have no appointment. Say: "I can\'t see an appointment under that name on my end." ' +
      'If they mention one, take the details and file the request so the team can check their chart and confirm it. Never say it was cancelled or does not exist.',
  };
  /**
   * VA-95061: date order is guaranteed HERE, not trusted from upstream, and
   * the earliest is named `next_appointment` so the model never has to pick
   * "next" itself. It picked the visit that fit the caller's request instead,
   * and the ticket said so. Same day: earlier start time first (Codex P2 on #560); no time sorts last.
   */
  const ordered = (context.upcomingAppointments ?? [])
    .map((a, i) => ({ a, i, d: toIsoDate(a.isoDate) ?? String(a.isoDate ?? ''), t: minutesOf(a.startTime) }))
    .sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : x.t - y.t || x.i - y.i))
    .map(({ a, d }) => ({ ...a, isoDate: d }));
  const appointments = ordered.map((a) => ({
    date: a.isoDate, time: a.surgery ? null : a.startTime || a.timeOfDay || null,
    ...(a.surgery ? { surgery: true, time_note: SURGERY_TIME_NOTE } : {}),
    time_zone: 'America/Los_Angeles', provider: a.provider, office: a.location,
  }));
  const next_appointment = appointments[0] ?? null;
  const known = (value: string | undefined) => Boolean(value && value !== 'Unknown');
  const matches = (a: typeof appointments[number], key: keyof AppointmentClaim) =>
    known(a[key]) && label(a[key], key) === label(claim[key], key);
  const checks = (key: keyof AppointmentClaim) => !claim[key]?.trim() ? 'not_requested'
    : appointments.some((a) => matches(a, key)) ? 'matched'
    : context.scheduleTruncated || appointments.some((a) => !known(a[key])) ? 'unknown' : 'not_matched';
  const provider_check = checks('provider');
  const office_check = checks('office');
  const claimed = Boolean(claim.provider?.trim() || claim.office?.trim());
  const booking_details_match = claimed ? appointments.some((a) =>
    (!claim.provider?.trim() || matches(a, 'provider')) &&
    (!claim.office?.trim() || matches(a, 'office'))) : null;
  return {
    appointment_access: context.scheduleTruncated ? 'partial' : 'available',
    read_only: true,
    upcoming_appointments: appointments,
    next_appointment,
    has_upcoming_appointments: appointments.length > 0 ? true : context.scheduleTruncated ? null : false,
    provider_check, office_check, booking_details_match,
    scheduling_action: claimed && !booking_details_match ? 'clarify_record_difference'
      : appointments.length ? 'review_existing_booking'
      : context.scheduleTruncated ? 'request_schedule_review' : 'take_scheduling_request',
    appointment_instruction: 'You can read these appointments. They are in date order and next_appointment is the earliest: whenever you say or write "next appointment", it is that one, never a later one that fits the request better. ' +
      'Before requesting a new one, review existing bookings with the caller to avoid a duplicate. Compare the provider and office on the SAME appointment. If details differ or are unknown, explain what the record shows and clarify the intended request; never replace the record with a guess. Include the existing booking and any unresolved difference in the request. This is read-only: do not promise that anything was booked, changed or cancelled.' +
      (context.scheduleTruncated ? ' This is a partial schedule; absence is not proof there is no booking.' : '') +
      (appointments.some((a) => 'surgery' in a) ? ` ${SURGERY_TIME_INSTRUCTION}` : ''),
  };
}
