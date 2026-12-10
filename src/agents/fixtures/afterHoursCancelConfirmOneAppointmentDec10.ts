/**
 * SYNTHETIC, REDACTED CASE FIXTURES for #564 review round 17 (Codex P1 x3,
 * 2026-12-10): the on-call cancel / confirm acts on ONE appointment, a time
 * that cannot be read is never "no time", and what the call did is tracked per
 * appointment. Each case is the shape of a call, not a real call: no names,
 * dates of birth, phones, offices or visit types. Appointments are numbered
 * 1, 2, ... in the order listed; `day: 2` puts one on the next day.
 *
 * `expect` is what the FIXED code must do. The same cases run on the previous
 * head (d3c484a6) for the before/after table in the PR.
 */
export interface OneAppointmentCase {
  id: string;
  title: string;
  appointments: Array<{ time: string; day?: 1 | 2 }>;
  steps: Array<{
    tool: 'cancel_appointment' | 'confirm_appointment';
    day?: 1 | 2;
    /** The words passed as appointment_date, instead of the day's ISO date. */
    dayWords?: string;
    time?: string;
    /** Pass no start time (the tool must refuse and read the visit back). */
    noTime?: boolean;
    /** This appointment's write is refused by the scheduling service. */
    failAppointment?: number;
  }>;
  /** After the steps, the model files the same kind of request with create_ticket. */
  fileAfter?: 'cancel_appointment' | 'confirm_appointment';
  /** The words the model files it with (default: no time named). */
  fileSummary?: string;
  /** The appointment_time the model files it with. */
  fileTime?: string;
  /** NextGen has moved this appointment (its number) to another time today; the Console mirror still shows the old one. */
  movedTo?: Record<number, string>;
  expect: {
    /** Writes made, as `cancel:N` / `confirm:N`, N the appointment's number. */
    writes: string[];
    /** Tickets that reach the ticketing app (the Hub fallback, 9 / 32 / 148 or 149). */
    tickets: number;
  };
}

export const ONE_APPOINTMENT_CASES: OneAppointmentCase[] = [
  { id: 'C1', title: 'confirm the 9 AM visit; a separate 3 PM visit the same day', appointments: [{ time: '9:00 AM' }, { time: '3:00 PM' }],
    steps: [{ tool: 'confirm_appointment', time: '9:00 AM' }], expect: { writes: ['confirm:1'], tickets: 0 } },
  { id: 'C2', title: 'cancel the 3 PM visit; a separate 9 AM visit the same day', appointments: [{ time: '9:00 AM' }, { time: '3:00 PM' }],
    steps: [{ tool: 'cancel_appointment', time: '3:00 PM' }], expect: { writes: ['cancel:2'], tickets: 0 } },
  { id: 'C3', title: '"noon" against a lone 3 PM visit, confirm', appointments: [{ time: '3:00 PM' }],
    steps: [{ tool: 'confirm_appointment', time: 'noon' }], fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C4', title: '"noon" against a lone 3 PM visit, cancel', appointments: [{ time: '3:00 PM' }],
    steps: [{ tool: 'cancel_appointment', time: 'noon' }], fileAfter: 'cancel_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C5', title: '"noon" with a 9 AM and a 3 PM visit, confirm', appointments: [{ time: '9:00 AM' }, { time: '3:00 PM' }],
    steps: [{ tool: 'confirm_appointment', time: 'noon' }], fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C6', title: 'no time stated, 9 AM and 3 PM visits, confirm', appointments: [{ time: '9:00 AM' }, { time: '3:00 PM' }],
    steps: [{ tool: 'confirm_appointment', noTime: true }], fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C7', title: 'two visits at the stated 9:00 AM, confirm', appointments: [{ time: '9:00 AM' }, { time: '9:00 AM' }],
    steps: [{ tool: 'confirm_appointment', time: '9:00 AM' }], fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C8', title: 'one visit, its time stated, confirm (no change)', appointments: [{ time: '1:10 PM' }],
    steps: [{ tool: 'confirm_appointment', time: '1:10 PM' }], expect: { writes: ['confirm:1'], tickets: 0 } },
  { id: 'C9', title: 'one visit, no time stated, cancel: refused with the visit read back; the model files (no write on a guess)', appointments: [{ time: '8:25 AM' }],
    steps: [{ tool: 'cancel_appointment', noTime: true }], fileAfter: 'cancel_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C29', title: 'one visit, no time stated; the visit is read back and the caller says yes: it is cancelled', appointments: [{ time: '8:25 AM' }],
    steps: [{ tool: 'cancel_appointment', noTime: true }, { tool: 'cancel_appointment', time: '8:25 AM' }], expect: { writes: ['cancel:1'], tickets: 0 } },
  { id: 'C10', title: '"noon" against a lone 3 PM visit, then the caller says yes to 3:00 PM', appointments: [{ time: '3:00 PM' }],
    steps: [{ tool: 'cancel_appointment', time: 'noon' }, { tool: 'cancel_appointment', time: '3:00 PM' }], expect: { writes: ['cancel:1'], tickets: 0 } },
  { id: 'C11', title: 'two cancels on two days; the second is refused by the service, then the model files it',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }],
    steps: [{ tool: 'cancel_appointment', day: 1 }, { tool: 'cancel_appointment', day: 2, failAppointment: 2 }],
    fileAfter: 'cancel_appointment', expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C12', title: 'two confirms on two days; the second is refused by the service, then the model files it',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }],
    steps: [{ tool: 'confirm_appointment', day: 1 }, { tool: 'confirm_appointment', day: 2, failAppointment: 2 }],
    fileAfter: 'confirm_appointment', expect: { writes: ['confirm:1'], tickets: 1 } },
  { id: 'C13', title: 'two cancels on two days, both work: the strict rule (one done visit) still files one ticket', appointments: [{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }],
    steps: [{ tool: 'cancel_appointment', day: 1 }, { tool: 'cancel_appointment', day: 2 }],
    fileAfter: 'cancel_appointment', expect: { writes: ['cancel:1', 'cancel:2'], tickets: 1 } },
  { id: 'C14', title: 'two times named for two visits (the replay found 4 cancels like this), cancel', appointments: [{ time: '11:00 AM' }, { time: '11:10 AM' }],
    steps: [{ tool: 'cancel_appointment', time: '11:00 AM and 11:10 AM' }], fileAfter: 'cancel_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C15', title: 'two times named for two visits, confirm', appointments: [{ time: '9:00 AM' }, { time: '3:00 PM' }],
    steps: [{ tool: 'confirm_appointment', time: '9:00 AM and 3:00 PM' }], fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C16', title: '"9:00 AM and noon" named for two visits, confirm', appointments: [{ time: '9:00 AM' }, { time: '12:00 PM' }],
    steps: [{ tool: 'confirm_appointment', time: '9:00 AM and noon' }], fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C17', title: 'a cancel worked; the caller then wants another visit cancelled that nobody tried (no time named): it files',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }],
    steps: [{ tool: 'cancel_appointment', day: 1 }], fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel the other appointment too.',
    expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C18', title: 'a cancel worked; a ticket for that same visit (its own time) files nothing',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }],
    steps: [{ tool: 'cancel_appointment', day: 1 }], fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel the 9:00 AM appointment.',
    expect: { writes: ['cancel:1'], tickets: 0 } },
  { id: 'C19', title: 'a cancel worked; a ticket naming the OTHER visit\'s time files',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }],
    steps: [{ tool: 'cancel_appointment', day: 1 }], fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel the 3:00 PM appointment.',
    expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C20', title: 'the mirror shows a 9 AM visit that NextGen has moved to 2 PM: nothing is written, the ticket files',
    appointments: [{ time: '9:00 AM' }], movedTo: { 1: '2:00 PM' },
    steps: [{ tool: 'confirm_appointment', time: '9:00 AM' }], fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C21', title: '"today and tomorrow" for a visit on each day, cancel: refused, never today\'s only',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }],
    steps: [{ tool: 'cancel_appointment', dayWords: 'today and tomorrow' }], fileAfter: 'cancel_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C22', title: 'a 9 AM cancel worked; another 9 AM visit is on another day; a ticket naming only "9 AM" files',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '9:00 AM', day: 2 }],
    steps: [{ tool: 'cancel_appointment', day: 1, time: '9:00 AM' }], fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel the 9 AM appointment.',
    expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C23', title: 'a 9 AM cancel worked; a ticket asking for "9 AM and noon" files (noon was not done)',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '12:00 PM', day: 1 }],
    steps: [{ tool: 'cancel_appointment', day: 1, time: '9:00 AM' }], fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel the 9 AM and noon appointments today.',
    expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C24', title: 'a cancel worked; a ticket for "my Friday appointment" (a day the reader cannot resolve) files',
    appointments: [{ time: '9:00 AM', day: 1 }], steps: [{ tool: 'cancel_appointment', day: 1 }],
    fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel my Friday appointment.', expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C25', title: 'a 9 AM cancel worked; a ticket whose appointment_time is "1430" (2:30 PM) files',
    appointments: [{ time: '9:00 AM', day: 1 }], steps: [{ tool: 'cancel_appointment', day: 1 }],
    fileAfter: 'cancel_appointment', fileTime: '1430', fileSummary: 'Wants to cancel the appointment.', expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C26', title: 'a 9 AM cancel worked; the only visit left has no start time in the mirror; a ticket for "9 AM" files',
    appointments: [{ time: '9:00 AM', day: 1 }, { time: '', day: 2 }], steps: [{ tool: 'cancel_appointment', day: 1, time: '9:00 AM' }],
    fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel the 9 AM appointment.', expect: { writes: ['cancel:1'], tickets: 1 } },
  { id: 'C27', title: '"today and Friday" with a visit today only, confirm: refused, never today\'s only',
    appointments: [{ time: '9:00 AM', day: 1 }], steps: [{ tool: 'confirm_appointment', dayWords: 'today and Friday' }],
    fileAfter: 'confirm_appointment', expect: { writes: [], tickets: 1 } },
  { id: 'C28', title: 'a 9 AM cancel worked; a ticket for "this afternoon" files',
    appointments: [{ time: '9:00 AM', day: 1 }], steps: [{ tool: 'cancel_appointment', day: 1 }],
    fileAfter: 'cancel_appointment', fileSummary: 'Wants to cancel this afternoon.', expect: { writes: ['cancel:1'], tickets: 1 } },
];
