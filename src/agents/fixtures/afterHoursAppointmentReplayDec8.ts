/**
 * REDACTED REPLAY FIXTURES — the after-hours (/voice/no-ivr) tickets of the
 * morning of 2026-12-08 that filed a cancel, a confirm or a reschedule of an
 * appointment TODAY to After Hours (department 8), as the Support Desk audit
 * of that day found (VA-94996, VA-94999, VA-95010 and the rest of the run).
 *
 * Every one carried the route note "SAME-DAY: this request is about an
 * appointment today. Routed to After Hours" and was created in department 8,
 * type 68, with no HVA type-32 pair (read from each ticket's timeline).
 *
 * Only routing-relevant words are kept. No names, dates of birth, phone
 * numbers, provider or office names, visit types or health details (each
 * was replayed privately from the filed words too; same outcome). The call's Pacific clock time is kept
 * because the route reads it; the date is synthetic (a Tuesday), and the
 * record's appointment is placed on that synthetic day. The model's
 * `request_category`, `requires_callback` and `preferred_contact` are the
 * call's own, read from the Operations Hub `tool_call_payloads` row of its
 * create_ticket (v300 rework, 2026-12-08).
 */
export interface AppointmentReplayFixture {
  ticket: string;
  /** Pacific clock time the ticket was filed, HH:MM. */
  pacificTime: string;
  category: 'cancel_appointment' | 'confirm_appointment' | 'reschedule_appointment';
  summary: string;
  appointmentToday: boolean;
  /** The confirmed record's appointment today, as the schedule lookup returns it. */
  recordStartTime: string;
  /** `appointment_time` as filed (the ticket's "Appointment:" line), time only. */
  appointmentTime?: string;
  /** The model's `requires_callback`, as sent (absent when it sent none). */
  requiresCallback?: boolean;
  /** The model's `preferred_contact`, as sent (absent when it sent none). */
  preferredContact?: 'phone' | 'text';
}

/** The synthetic "today": Tuesday 2026-10-06, Pacific. */
export const REPLAY_DAY = '2026-10-06';

export const DEC8_AFTER_HOURS_APPOINTMENT_CALLS: readonly AppointmentReplayFixture[] = [
  { ticket: 'VA-94991', requiresCallback: true, pacificTime: '06:21', category: 'cancel_appointment', appointmentToday: true, recordStartTime: '9:30 AM',
    summary: "Patient requests cancellation of today's appointment at 9:30 AM with an optometrist at the Example office, for an eye exam." },
  { ticket: 'VA-94992', requiresCallback: true, preferredContact: 'phone', pacificTime: '06:31', category: 'reschedule_appointment', appointmentToday: true, recordStartTime: '8:40 AM',
    summary: 'Patient is sick today and cannot attend her appointment scheduled today at 8:40 AM with an optometrist at the Example office. She is requesting to reschedule.' },
  { ticket: 'VA-94995', requiresCallback: true, preferredContact: 'phone', pacificTime: '07:12', category: 'cancel_appointment', appointmentToday: true, recordStartTime: '8:20 AM',
    summary: 'Patient states he has called twice to cancel his appointment today at 8:20 AM but keeps receiving text reminders that it is still active. He wants the appointment cancelled and rescheduled for another time.' },
  { ticket: 'VA-94996', requiresCallback: true, preferredContact: 'phone', pacificTime: '07:14', category: 'confirm_appointment', appointmentToday: true, recordStartTime: '1:10 PM', appointmentTime: 'today at 1:10 PM',
    summary: 'Patient confirms her appointment today at 1:10 PM with an optometrist at the Example office. She is frustrated about receiving repeated confirmation texts.' },
  { ticket: 'VA-94997', preferredContact: 'phone', pacificTime: '07:14', category: 'cancel_appointment', appointmentToday: true, recordStartTime: '9:20 AM',
    summary: 'Patient requests cancellation of her appointment today at 9:20 AM with an optometrist at the Example office.' },
  { ticket: 'VA-94999', requiresCallback: true, preferredContact: 'phone', pacificTime: '07:19', category: 'cancel_appointment', appointmentToday: true, recordStartTime: '8:25 AM',
    summary: 'Patient needs to cancel her follow-up appointment today at 8:25 AM with an optometrist at the Example office. She cannot attend. No eye symptoms reported.' },
  { ticket: 'VA-95000', pacificTime: '07:20', category: 'cancel_appointment', appointmentToday: true, recordStartTime: '8:10 AM',
    summary: 'Patient requests cancellation of her follow-up appointment today at 8:10 AM with an optometrist at the Example office.' },
  { ticket: 'VA-95005', requiresCallback: true, preferredContact: 'phone', pacificTime: '07:34', category: 'reschedule_appointment', appointmentToday: true, recordStartTime: '9:05 AM',
    summary: "Patient requests rescheduling today's 9:05 AM appointment with a doctor at the Example office to 10:00 AM. Caller declined an afternoon slot." },
  { ticket: 'VA-95007', requiresCallback: true, pacificTime: '07:37', category: 'cancel_appointment', appointmentToday: true, recordStartTime: '1:30 PM',
    summary: "Patient called yesterday to cancel today's 1:30 PM appointment; nobody called back. Patient now requests cancellation of today's appointment until further notice." },
  { ticket: 'VA-95010', requiresCallback: true, preferredContact: 'text', pacificTime: '07:53', category: 'reschedule_appointment', appointmentToday: true, recordStartTime: '8:40 AM',
    summary: "A family member is calling to reschedule his appointment today at 8:40 AM. He is unwell and cannot come in. She requests the appointment be moved to a later date." },
];
