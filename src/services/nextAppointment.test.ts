import { describe, expect, it } from 'vitest';
import fixture from './__fixtures__/va-95061-next-appointment.json';
import { earliestUpcoming, nextClaimDates, reconcileNextAppointmentClaims, toIsoDate } from './nextAppointment';
import { appointmentAccess } from './appointmentAccess';

const TODAY = '2026-12-08';

/** The date a description calls "next", or null — how staff read the ticket. */
function claimedNext(text: string): string | null {
  const m = /\b(?:next|soonest|earliest)\s+(?:appointment|visit)\s+(?:is|on)\s+([A-Za-z]+ \d{1,2}(?:, \d{4})?)/i.exec(text);
  return m ? toIsoDate(m[1], TODAY) : null;
}

describe('toIsoDate', () => {
  it.each([
    ['2027-01-04', '2027-01-04'],
    ['2027-01-04T10:50:00Z', '2027-01-04'],
    ['20270104', '2027-01-04'],
    ['01/04/2027', '2027-01-04'],
    ['1/4/27', '2027-01-04'],
    ['January 4, 2027', '2027-01-04'],
    ['Monday, January 4th, 2027', '2027-01-04'],
    ['Jan. 4', '2027-01-04'],
    ['March 2', '2027-03-02'],
    ['4 de enero de 2027', '2027-01-04'],
    ['el 2 de marzo', '2027-03-02'],
  ])('%s -> %s', (raw, want) => expect(toIsoDate(raw, TODAY)).toBe(want));

  it('reads MM/DD, never DD/MM: 03/02 is March 2, not February 3', () => {
    expect(toIsoDate('03/02/2027', TODAY)).toBe('2027-03-02');
  });

  it('a month/day already past this year is next year', () => {
    expect(toIsoDate('Jan 4', TODAY)).toBe('2027-01-04');
    expect(toIsoDate('Dec 20', TODAY)).toBe('2026-12-20');
  });

  it.each(['', 'soon', '2027-02-30', '13/01/2027', null, undefined])('rejects %s', (raw) => {
    expect(toIsoDate(raw, TODAY)).toBeNull();
  });
});

describe('earliestUpcoming', () => {
  it('VA-95061 (real, redacted): the rows as returned (newest first) give Jan 4, not Mar 2', () => {
    const next = earliestUpcoming(fixture.scheduleRowsAsReturned.map((r) => ({
      date: r.appointmentDate, time: r.appointmentStart, status: r.appointmentStatus, kept: r.appointmentKept,
    })), fixture.callDate);
    expect(next?.isoDate).toBe(fixture.expected.next);
    expect(next?.isoDate).not.toBe(fixture.expected.wronglyNamedNext);
  });

  it('unsorted, mixed formats: picks the earliest by date, not by string', () => {
    const next = earliestUpcoming([
      { date: '03/02/2027', time: '1110' },
      { date: 'March 17, 2027' },
      { date: '20270301', time: '1400' },
      { date: 'January 4, 2027', time: '10:50 AM' },
      { date: '2027-12-01' },
    ], TODAY);
    expect(next?.isoDate).toBe('2027-01-04');
  });

  it('a string sort would get it wrong; this does not ("1/4/2027" < "12/30/2026" < "3/2/2027" as text)', () => {
    const next = earliestUpcoming([{ date: '3/2/2027' }, { date: '12/30/2026' }, { date: '1/4/2027' }], TODAY);
    expect(next?.isoDate).toBe('2026-12-30');
  });

  it('excludes past appointments', () => {
    expect(earliestUpcoming([{ date: '2026-09-01' }, { date: '2026-12-07' }, { date: '2027-03-02' }], TODAY)?.isoDate)
      .toBe('2027-03-02');
  });

  it('excludes cancelled, removed, moved and no-show rows', () => {
    const next = earliestUpcoming([
      { date: '2026-12-15', status: 'Removed' },
      { date: '2026-12-16', status: 'Cancelled' },
      { date: '2026-12-17', status: 'canceled' },
      { date: '2026-12-18', status: 'Rescheduled' },
      { date: '2026-12-19', status: 'NoShow' },
      { date: '2027-01-04', status: 'Active' },
    ], TODAY);
    expect(next?.isoDate).toBe('2027-01-04');
  });

  it('today is next until it is kept; the earlier time wins on the same day', () => {
    expect(earliestUpcoming([{ date: TODAY, time: '1500' }, { date: TODAY, time: '0930' }], TODAY)?.time).toBe('0930');
    expect(earliestUpcoming([{ date: TODAY, kept: true }, { date: '2027-01-04' }], TODAY)?.isoDate).toBe('2027-01-04');
  });

  it('nothing upcoming is null, not a past date', () => {
    expect(earliestUpcoming([{ date: '2026-01-01' }, { date: 'garbage' }], TODAY)).toBeNull();
    expect(earliestUpcoming(undefined, TODAY)).toBeNull();
  });
});

describe('reconcileNextAppointmentClaims', () => {
  it('VA-95061 (real, redacted): the filed description named Mar 2 next; reconciled it names Jan 4', () => {
    const before = fixture.filedDescription;
    expect(claimedNext(before)).toBe('2027-03-02');
    const after = reconcileNextAppointmentClaims(before, fixture.validatedRecordNextAppointment, fixture.callDate);
    expect(after.corrected).toEqual([{ claimed: '2027-03-02', actual: '2027-01-04' }]);
    expect(after.text).not.toMatch(/next appointment is March 2/i);
    expect(after.text).toMatch(/Her upcoming appointment is March 2, 2027/);
    expect(after.text).toMatch(/Next appointment on record: January 4, 2027 at \[OFFICE_A\] with \[PROVIDER_A\]\.$/);
    // Every other appointment the agent wrote is still there.
    for (const d of ['January 4, 2027', 'March 1, 2027', 'March 17, 2027']) expect(after.text).toContain(d);
  });

  it('nextClaimDates lists what a description calls next, and ignores the other appointments it mentions', () => {
    expect(nextClaimDates(fixture.filedDescription, fixture.callDate)).toEqual(['2027-03-02']);
    expect(nextClaimDates('She also has appointments on January 4, 2027.', TODAY)).toEqual([]);
  });

  it('a correct claim is left alone', () => {
    const text = 'Her next appointment is January 4, 2027 at 10:50 AM.';
    expect(reconcileNextAppointmentClaims(text, { date: '2027-01-04' }, TODAY)).toEqual({ text, corrected: [] });
  });

  it.each([
    ['Next visit on 3/2/2027 with the optometrist.', /^An upcoming visit on 3\/2\/2027/],
    ['Caller says the next appointment: Mar 2.', /the upcoming appointment: Mar 2\./],
    ['Su próxima cita es el 2 de marzo.', /^Su otra cita es el 2 de marzo\./],
    ['Her next appointment with Dr. Example at the north office on March 2, 2027.', /^Her upcoming appointment with Dr\. Example at the north office on March 2, 2027\./],
    ['Soonest appointment is Tuesday, March 2nd, 2027.', /^An upcoming appointment is Tuesday, March 2nd, 2027\./],
  ])('rewords "%s"', (text, want) => {
    const out = reconcileNextAppointmentClaims(text, { date: '2027-01-04' }, TODAY);
    expect(out.corrected).toHaveLength(1);
    expect(out.text).toMatch(want);
    expect(out.text).toMatch(/Next appointment on record: January 4, 2027\.$/);
  });

  it.each([
    'Caller wants to schedule her next appointment on March 2, 2027.',
    'Would like to move the next appointment to March 2.',
    'Please book my next visit for March 2.',
    'Please text a reminder for her next appointment by December 30, 2026.',
    'Call about the next appointment before March 2.',
    'Her next appointment needs to be moved to March 2.',
    'For her next appointment, please call on March 2.',
    'For her next appointment, staff should follow up on March 2.',
    'Her next appointment should be rescheduled to March 2, 2027.',
    'Envíe un recordatorio de su próxima cita antes del 2 de marzo.',
  ])('a request is not a claim: "%s" is unchanged', (text) => {
    expect(reconcileNextAppointmentClaims(text, { date: '2027-01-04' }, TODAY)).toEqual({ text, corrected: [] });
  });

  it('no record, a past record, no claim, or an unreadable date: unchanged', () => {
    const text = 'Her next appointment is March 2, 2027.';
    expect(reconcileNextAppointmentClaims(text, undefined, TODAY).text).toBe(text);
    expect(reconcileNextAppointmentClaims(text, { date: '2026-01-01' }, TODAY).text).toBe(text);
    expect(reconcileNextAppointmentClaims('Glasses broke at the hinge.', { date: '2027-01-04' }, TODAY).corrected).toEqual([]);
    expect(reconcileNextAppointmentClaims('Her next appointment is soon.', { date: '2027-01-04' }, TODAY).corrected).toEqual([]);
  });
});

describe('appointmentAccess names the next appointment', () => {
  const row = (isoDate: string, startTime: string) => ({
    date: isoDate, isoDate, dayOfWeek: '', timeOfDay: startTime, startTime, location: 'Example', provider: 'Example, OD', status: 'Active',
  });

  it('VA-95061 shape: unsorted upcoming list still reads back in date order, with next_appointment = Jan 4', () => {
    const out = appointmentAccess({
      patientFound: true, scheduleReadStatus: 'available', totalAppointmentsFound: 4, pastAppointments: [],
      upcomingAppointments: [row('2027-03-02', '11:10 AM'), row('2027-03-17', '11:10 AM'), row('2027-01-04', '10:50 AM'), row('2027-03-01', '2:00 PM')],
    } as any, true) as any;
    expect(out.upcoming_appointments.map((a: any) => a.date)).toEqual(['2027-01-04', '2027-03-01', '2027-03-02', '2027-03-17']);
    expect(out.next_appointment).toMatchObject({ date: '2027-01-04', time: '10:50 AM' });
    expect(out.appointment_instruction).toMatch(/next_appointment/);
  });

  it('same day: the earlier start time is next even when listed second', () => {
    const out = appointmentAccess({
      patientFound: true, scheduleReadStatus: 'available', totalAppointmentsFound: 2, pastAppointments: [],
      upcomingAppointments: [row('2027-01-04', '2:00 PM'), row('2027-01-04', '9:00 AM')],
    } as any, true) as any;
    expect(out.next_appointment).toMatchObject({ date: '2027-01-04', time: '9:00 AM' });
  });

  it('no upcoming appointments: next_appointment is null', () => {
    const out = appointmentAccess({ patientFound: true, scheduleReadStatus: 'available', totalAppointmentsFound: 0,
      pastAppointments: [], upcomingAppointments: [] } as any, true) as any;
    expect(out.next_appointment).toBeNull();
  });
});
