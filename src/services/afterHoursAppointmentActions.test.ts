/**
 * v300 — the after-hours line's on-call cancel and confirm (Wayne,
 * 2026-12-08). Mocks only: a fake Console loader and a fake Eye Care
 * scheduling service. Nothing here reaches production.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  actOnTheAppointment,
  appointmentDayOf,
  pickTheAppointments,
  distinctTimesNamed,
  daysNamedIn,
  timesNamedIn,
  scheduleRowsComplete,
  mentionsAnotherRequest,
  weekdaysNamedIn,
  readClockTime,
  recordLiveAction,
  liveActionFor,
  liveActionDoneAny,
  liveRequestIsHandled,
  liveActionHandledWords,
  type ActionableAppointment,
} from './afterHoursAppointmentActions';

const PERSON = '00000000-0000-4000-8000-0000000000aa';
const OTHER = '00000000-0000-4000-8000-0000000000bb';
// Tuesday 2026-10-06 07:15 Pacific.
const MORNING = new Date('2026-10-06T14:15:00Z');
const ENV = { EYECARE_AGENT_API_KEY: 'test-key' };

const fact = (over: Partial<ActionableAppointment> = {}): ActionableAppointment => ({
  appointmentId: '00000000-0000-4000-8000-000000000001',
  personId: PERSON,
  isoDate: '2026-10-06',
  begin: '1310',
  cancelled: false,
  rescheduled: false,
  kept: false,
  ...over,
});

function service(opts: { owner?: string; date?: string; begin?: string | null; status?: number; cancelled?: boolean; confirmFails?: boolean } = {}) {
  const calls: Array<{ name: string; body: any; headers: Record<string, string> }> = [];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    const name = decodeURIComponent(String(url).split('/api/tools/')[1]);
    const body = JSON.parse(init.body);
    calls.push({ name, body, headers: init.headers });
    if (opts.status) return new Response('error', { status: opts.status });
    const reply = (result: unknown) => new Response(JSON.stringify({ tool: name, result }), { status: 200 });
    if (name === 'get_appointment_details') {
      return reply({ personId: opts.owner ?? PERSON, appointmentDate: `${opts.date ?? '2026-10-06'}T00:00:00`, ...(opts.begin === null ? {} : { beginTime: opts.begin ?? '1310' }), isCancelled: opts.cancelled === true });
    }
    if (name === 'list_cancel_reasons') return reply({ reasons: [{ id: 'r-other', name: 'Office Cancelled' }, { id: 'r-pt', name: 'Patient Cancelled Not Rescheduled' }] });
    if (name === 'cancel_appointment') return reply({ cancelled: true });
    if (name === 'confirm_appointment') return reply(opts.confirmFails ? { confirmed: false, error: 'x' } : { confirmed: true });
    return new Response('not found', { status: 404 });
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe('appointmentDayOf', () => {
  it('reads the record date, today, tomorrow and spoken dates', () => {
    expect(appointmentDayOf('2026-12-09', '2026-10-06')).toBe('2026-12-09');
    expect(appointmentDayOf('today', '2026-10-06')).toBe('2026-10-06');
    expect(appointmentDayOf('tomorrow', '2026-10-06')).toBe('2026-10-07');
    expect(appointmentDayOf('December 9', '2026-10-06')).toBe('2026-12-09');
    expect(appointmentDayOf('Jan 4th', '2026-10-06')).toBe('2027-01-04');
    expect(appointmentDayOf('10/20', '2026-10-06')).toBe('2026-10-20');
    expect(appointmentDayOf('next week sometime', '2026-10-06')).toBeUndefined();
  });
});

describe('pickTheAppointments', () => {
  it('the only upcoming appointment, with no day named', () => {
    // No day and no time: nothing is written; the visit's own date and time are read back first.
    expect(pickTheAppointments('cancel', [fact()], { now: MORNING })).toEqual({ refusal: 'time_unclear', readBackTime: '1:10 PM', readBackDate: '2026-10-06' });
    expect(pickTheAppointments('cancel', [fact()], { day: 'today', now: MORNING })).toEqual({ refusal: 'time_unclear', readBackTime: '1:10 PM', readBackDate: '2026-10-06' });
    expect(pickTheAppointments('cancel', [fact()], { time: '1:10 PM', now: MORNING })).toEqual({ refusal: 'time_unclear', readBackTime: '1:10 PM', readBackDate: '2026-10-06' });
    expect(pickTheAppointments('cancel', [fact()], { day: 'today', time: '1:10 PM', now: MORNING })).toEqual({ targets: [fact()] });
  });
  it('several days and no day named is ambiguous', () => {
    expect(pickTheAppointments('confirm', [fact(), fact({ appointmentId: 'b', isoDate: '2026-10-20' })], { now: MORNING }))
      .toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a named day picks it; a day with nothing on it is not found', () => {
    const later = fact({ appointmentId: 'b', isoDate: '2026-10-20' });
    expect(pickTheAppointments('confirm', [fact(), later], { day: '2026-10-20', time: '1:10 PM', now: MORNING })).toEqual({ targets: [later] });
    expect(pickTheAppointments('confirm', [fact(), later], { day: '2026-10-21', time: '1:10 PM', now: MORNING })).toEqual({ refusal: 'appointment_not_found' });
  });
  it('a stated time must be the record\'s', () => {
    expect(pickTheAppointments('confirm', [fact()], { day: 'today', time: '1:10 PM', now: MORNING })).toHaveProperty('targets');
    expect(pickTheAppointments('confirm', [fact()], { day: 'today', time: '3:30 PM', now: MORNING })).toEqual({ refusal: 'appointment_not_found' });
  });
  it('a stated time picks only the appointment at that time, never the whole day (9 AM and 3 PM double-booking)', () => {
    const nine = fact({ appointmentId: 'nine', begin: '0900' });
    const three = fact({ appointmentId: 'three', begin: '1500' });
    for (const action of ['confirm', 'cancel'] as const) {
      expect(pickTheAppointments(action, [nine, three], { day: '2026-10-06', time: '9:00 AM', now: new Date('2026-10-06T10:00:00Z') })).toEqual({ targets: [nine] });
      expect(pickTheAppointments(action, [nine, three], { day: '2026-10-06', time: '3 PM', now: MORNING })).toEqual({ targets: [three] });
    }
  });
  it('two appointments at the stated time, or an unstated half of the clock that fits two, is ambiguous', () => {
    const exam = fact({ appointmentId: 'exam', begin: '0900' });
    const scan = fact({ appointmentId: 'scan', begin: '0900' });
    expect(pickTheAppointments('confirm', [exam, scan], { day: '2026-10-06', time: '9:00 AM', now: new Date('2026-10-06T10:00:00Z') })).toEqual({ refusal: 'appointment_ambiguous' });
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const pm = fact({ appointmentId: 'pm', begin: '2100' });
    expect(pickTheAppointments('confirm', [am, pm], { day: '2026-10-06', time: '9:00', now: new Date('2026-10-06T10:00:00Z') })).toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a time that contradicts its own part of day is refused', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: '9 AM in the afternoon', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: '9 AM in the morning', now })).toEqual({ targets: [am] });
  });
  it('a day in the time field must be the day chosen; an unknown start beside a readable one is refused', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: 'tomorrow at 9 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
    const unknown = fact({ appointmentId: 'u', begin: null });
    expect(pickTheAppointments('cancel', [am, unknown], { day: 'today', time: '9 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a sole visit with no readable start time is never written', () => {
    const unknown = fact({ appointmentId: 'u', begin: null });
    expect(pickTheAppointments('cancel', [unknown], { day: 'today', now: new Date('2026-10-06T10:00:00Z') })).toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a time said in the day field ("today at 10 AM") is checked like a time field', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today at 10 AM', time: '10 AM', now })).toEqual({ refusal: 'appointment_not_found' });
    expect(pickTheAppointments('cancel', [am], { day: 'today at 9 AM', time: '9 AM', now })).toEqual({ targets: [am] });
    // A clock only inside the day field never authorizes a write: the start time is its own read-back field (Codex #564).
    expect(pickTheAppointments('cancel', [am], { day: 'today at 9 AM', now })).toMatchObject({ refusal: 'time_unclear' });
    expect(pickTheAppointments('cancel', [am], { day: 'today at 10 AM', time: '9 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today at 9 AM', time: 'morning', now })).toMatchObject({ refusal: 'time_unclear' });
  });
  it('an unresolved clock in the day field ("today at noon") is refused', () => {
    const pm = fact({ appointmentId: 'pm', begin: '1500' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [pm], { day: 'today at noon', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [pm], { day: 'today around 10', now })).toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a part of day with the hour ("9 in the afternoon", "at 9 in the afternoon") is never the 9 AM visit', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    for (const time of ['9 in the afternoon', 'at 9 in the afternoon', '9:00 in the afternoon', '9 pm in the morning']) {
      const r = pickTheAppointments('cancel', [am], { day: 'today', time, now });
      expect('targets' in r, time).toBe(false);
    }
  });
  it('a part of day in the day field is checked against the time ("today afternoon" + "9 AM")', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today afternoon', time: '9 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today morning', time: '9 AM', now })).toEqual({ targets: [am] });
  });
  it('an approximate time ("around 9 AM") is not an exact one: refused', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: 'around 9 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: 'about 9:00 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today around 9:30 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today 10', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today at five', now })).toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('the same minutes read two ways ("9:00 or 9:00 AM") is refused', () => {
    const pm = fact({ appointmentId: 'pm', begin: '2100' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [pm], { day: 'today', time: '9:00 or 9:00 AM', now })).toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a stray number beside a readable time ("9 AM and 10") is refused', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: '9 AM and 10', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: 'Tuesday, October 6, 2026 at 9:00 AM', now })).toEqual({ targets: [am] });
  });
  it('a clock the reader cannot resolve beside a readable one ("00:30") is refused', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: '9:00 AM and 00:30', now })).toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a compact time beside a readable one is a second time: refuse', () => {
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: '9:00 AM and 1430', now })).toEqual({ refusal: 'appointment_ambiguous' });
    expect(pickTheAppointments('cancel', [am], { day: 'today', time: '9:00 AM', now })).toEqual({ targets: [am] });
  });
  it('another request in the words (a refill, a bill) is never the done cancel', () => {
    expect(mentionsAnotherRequest('Cancelled my appointment and I need a medication refill.')).toBe(true);
    expect(mentionsAnotherRequest('Wants to cancel the 9:00 AM appointment.')).toBe(false);
  });
  it('a part of the day is the a.m. / p.m.: "9:00 in the morning" is never the 9 PM visit', () => {
    const pm = fact({ appointmentId: 'pm', begin: '2100' });
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [pm], { day: 'today', time: '9:00 in the morning', now })).toEqual({ refusal: 'appointment_not_found' });
    expect(pickTheAppointments('cancel', [pm], { day: 'today', time: 'at 9 in the evening', now })).toEqual({ targets: [pm] });
    expect(pickTheAppointments('confirm', [am, pm], { day: 'today', time: '9:00 in the morning', now })).toEqual({ targets: [am] });
    expect(timesNamedIn('at 9 in the morning and at 3 in the afternoon')).toEqual([{ minutes: 540, meridiemStated: true }, { minutes: 900, meridiemStated: true }]);
  });
  it('a zero-padded 09:00 is 9 AM, never the 9 PM visit; an unpadded 9:00 still fits either half', () => {
    const pm = fact({ appointmentId: 'pm', begin: '2100' });
    const am = fact({ appointmentId: 'am', begin: '0900' });
    const now = new Date('2026-10-06T10:00:00Z');
    expect(pickTheAppointments('cancel', [pm], { day: 'today', time: '09:00', now })).toEqual({ refusal: 'appointment_not_found' });
    expect(pickTheAppointments('cancel', [pm], { day: 'today', time: '09:00 PM', now })).toEqual({ targets: [pm] });
    expect(pickTheAppointments('confirm', [am, pm], { day: 'today', time: '09:00', now })).toEqual({ targets: [am] });
    expect(pickTheAppointments('cancel', [pm], { day: 'today', time: '9:00', now })).toEqual({ targets: [pm] });
    expect(readClockTime('at 09:30')).toEqual({ minutes: 570, meridiemStated: true });
    expect(readClockTime('9:30 AM')).toEqual({ minutes: 570, meridiemStated: true });
  });
  it('two days named ("today and tomorrow") is a request for two visits: refused, never the first day only', () => {
    const today = fact({ appointmentId: 'd1', isoDate: '2026-10-06', begin: '0900' });
    const tomorrow = fact({ appointmentId: 'd2', isoDate: '2026-10-07', begin: '1500' });
    for (const day of ['today and tomorrow', '2026-10-06 and 2026-10-07', 'October 6 or October 7', '10/6 and 10/7']) {
      expect(pickTheAppointments('cancel', [today, tomorrow], { day, now: MORNING }), day).toEqual({ refusal: 'appointment_ambiguous' });
    }
    expect(pickTheAppointments('cancel', [today, tomorrow], { day: 'today, October 6', time: '9:00 AM', now: MORNING })).toEqual({ targets: [today] });
    expect([...daysNamedIn('Tuesday, October 6, 2026 at 9:00 AM', '2026-10-06')]).toEqual(['2026-10-06']);
  });
  it('"today and next Friday" on a Friday: a relative word names another day', () => {
    const fri = fact({ appointmentId: 'fri', isoDate: '2026-10-09', begin: '0900' });
    const now = new Date('2026-10-09T14:15:00Z'); // Friday morning, Pacific
    for (const day of ['today and next Friday', 'today, the other one', 'today and the following week', 'hoy y la próxima semana']) {
      expect(pickTheAppointments('cancel', [fri], { day, now }), day).toEqual({ refusal: 'appointment_ambiguous' });
    }
    expect(pickTheAppointments('cancel', [fri], { day: 'today', time: '9:00 AM', now })).toEqual({ targets: [fri] });
  });
  it('"today and Friday": a weekday that is not the resolved day names a second visit', () => {
    const thu = fact({ appointmentId: 'thu', isoDate: '2026-10-08', begin: '0900' });
    const now = new Date('2026-10-08T14:15:00Z'); // Thursday morning, Pacific
    for (const day of ['today and Friday', 'Friday and 2026-10-08', 'Thursday and Friday']) {
      expect(pickTheAppointments('cancel', [thu], { day, now }), day).toEqual({ refusal: 'appointment_ambiguous' });
    }
    expect(pickTheAppointments('cancel', [thu], { day: 'Thursday, 2026-10-08', time: '9:00 AM', now })).toEqual({ targets: [thu] });
    expect([...weekdaysNamedIn('Tues and Fri, jueves')].sort()).toEqual([2, 4, 5]);
  });
  it('two different times named is a request for two visits: refused, never the first only', () => {
    const a = fact({ appointmentId: 'a', begin: '1100' });
    const b = fact({ appointmentId: 'b', begin: '1110' });
    for (const time of ['11:00 AM and 11:10 AM', 'Friday, December 4, 2026, 10:20 AM and 11:10 AM', '9 AM and 3:15 PM']) {
      for (const action of ['cancel', 'confirm'] as const) {
        expect(pickTheAppointments(action, [a, b], { day: 'today', time, now: MORNING }), `${action} ${time}`).toEqual({ refusal: 'appointment_ambiguous' });
      }
    }
    // one time said twice, or a date beside one time, is still one time
    expect(pickTheAppointments('cancel', [a, b], { day: 'today', time: 'Tuesday, October 6, 2026 at 11:00 AM, the 11:00 AM one', now: MORNING })).toEqual({ targets: [a] });
    expect(distinctTimesNamed('10:20 AM and 11:10 AM').size).toBe(2);
    expect(distinctTimesNamed('2026-11-17 2:45 PM').size).toBe(1);
    expect(distinctTimesNamed('noon').size).toBe(0);
  });
  it('a readable time beside one the reader cannot resolve ("9:00 AM and noon") is refused, never the first only', () => {
    const nine = fact({ appointmentId: 'nine', begin: '0900' });
    const noon = fact({ appointmentId: 'noon', begin: '1200' });
    const now = new Date('2026-10-06T10:00:00Z');
    for (const time of ['9:00 AM and noon', 'noon and 9:00 AM', '9 AM or at ten o\'clock', '9:00 AM, half past one']) {
      for (const action of ['cancel', 'confirm'] as const) {
        expect(pickTheAppointments(action, [nine, noon], { day: 'today', time, now }), `${action} ${time}`).toEqual({ refusal: 'appointment_ambiguous' });
      }
    }
    expect(pickTheAppointments('confirm', [nine, noon], { day: 'today', time: '9:00 AM', now })).toEqual({ targets: [nine] });
  });
  it('a time that cannot be read is never "no time"', () => {
    const noon = fact({ appointmentId: 'x', begin: '1500' });
    const other = fact({ appointmentId: 'y', begin: '1700' });
    // one appointment that day: refused, with its own time to read back
    expect(pickTheAppointments('cancel', [noon], { day: 'today', time: 'noon', now: MORNING })).toEqual({ refusal: 'time_unclear', readBackTime: '3:00 PM', readBackDate: '2026-10-06' });
    expect(pickTheAppointments('confirm', [noon], { day: 'today', time: 'after lunch', now: MORNING })).toEqual({ refusal: 'time_unclear', readBackTime: '3:00 PM', readBackDate: '2026-10-06' });
    // several that day: ambiguous
    expect(pickTheAppointments('confirm', [noon, other], { day: 'today', time: 'noon', now: MORNING })).toEqual({ refusal: 'appointment_ambiguous' });
    // the read-back time, said back, then picks it
    expect(pickTheAppointments('cancel', [noon], { day: 'today', time: '3:00 PM', now: MORNING })).toEqual({ targets: [noon] });
  });
  it('cancelled, moved and kept appointments are not live', () => {
    for (const f of [fact({ cancelled: true }), fact({ rescheduled: true }), fact({ kept: true })]) {
      expect(pickTheAppointments('cancel', [f], { now: MORNING })).toEqual({ refusal: 'appointment_not_found' });
    }
  });
  it('a day with two appointments (an exam and its scan) and no time stated is left to staff, cancel and confirm alike', () => {
    const two = [fact(), fact({ appointmentId: 'scan', begin: '1250' })];
    expect(pickTheAppointments('cancel', two, { now: MORNING })).toEqual({ refusal: 'several_on_that_day' });
    expect(pickTheAppointments('confirm', two, { now: MORNING })).toEqual({ refusal: 'several_on_that_day' });
  });
  it('today\'s appointment whose time has passed is not acted on', () => {
    expect(pickTheAppointments('cancel', [fact({ begin: '0700' })], { day: 'today', time: '7:00 AM', now: MORNING })).toEqual({ refusal: 'appointment_passed' });
  });
});

describe('a truncated schedule is never trusted', () => {
  it('40 rows is complete; 41 (the query asks for one more) means it was cut', () => {
    expect(scheduleRowsComplete(40)).toBe(true);
    expect(scheduleRowsComplete(41)).toBe(false);
  });
  it('a schedule that cannot be loaded (including a truncated one) refuses, so the request files', async () => {
    const r = await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING },
      { env: ENV, load: async () => { throw new Error('schedule truncated'); } });
    expect(r).toEqual({ ok: false, action: 'cancel', reason: 'schedule_unavailable' });
  });
});

describe('actOnTheAppointment', () => {
  const load = async () => [fact()];

  it('cancels: reads the appointment back, then cancels with the patient reason, unfenced', async () => {
    const svc = service();
    const r = await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load });
    expect(r).toMatchObject({ ok: true, action: 'cancel', isoDate: '2026-10-06', startTimes: ['1:10 PM'] });
    expect(svc.calls.map((c) => c.name)).toEqual(['get_appointment_details', 'list_cancel_reasons', 'cancel_appointment']);
    expect(svc.calls[2].body).toMatchObject({ appointmentId: fact().appointmentId, cancelReasonId: 'r-pt' });
    for (const c of svc.calls) {
      expect(c.headers['X-Pilot-Fence']).toBeUndefined();
      expect(c.headers.Authorization).toBe('Bearer test-key');
    }
  });

  it('confirms: reads it back, then ticks the confirmed box', async () => {
    const svc = service();
    const r = await actOnTheAppointment({ action: 'confirm', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load });
    expect(r).toMatchObject({ ok: true, action: 'confirm' });
    expect(svc.calls.map((c) => c.name)).toEqual(['get_appointment_details', 'confirm_appointment']);
    expect(svc.calls[1].body).toEqual({ appointmentId: fact().appointmentId, confirmed: true });
  });

  it('never writes for anyone but the verified person', async () => {
    const svc = service({ owner: OTHER });
    const r = await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load });
    expect(r).toMatchObject({ ok: false, action: 'cancel', reason: 'person_mismatch' });
    expect(svc.calls.map((c) => c.name)).toEqual(['get_appointment_details']);
  });

  it('refuses, writing nothing, on every unsafe path', async () => {
    const cases: Array<[string, Parameters<typeof actOnTheAppointment>[0], Parameters<typeof actOnTheAppointment>[1], string]> = [
      ['no verified caller', { action: 'cancel', now: MORNING }, { env: ENV, load }, 'caller_not_verified'],
      ['switched off', { action: 'cancel', personId: PERSON, now: MORNING }, { env: { ...ENV, AFTER_HOURS_LIVE_APPOINTMENT_ACTIONS: 'off' }, load }, 'live_actions_off'],
      ['no service key', { action: 'cancel', personId: PERSON, now: MORNING }, { env: {}, load }, 'scheduling_not_configured'],
      ['the Console cannot answer', { action: 'cancel', personId: PERSON, now: MORNING }, { env: ENV, load: async () => { throw new Error('down'); } }, 'schedule_unavailable'],
      ['nothing upcoming', { action: 'confirm', personId: PERSON, now: MORNING }, { env: ENV, load: async () => [] }, 'appointment_not_found'],
    ];
    for (const [label, input, deps, reason] of cases) {
      const svc = service();
      const r = await actOnTheAppointment(input, { ...deps, fetchImpl: svc.fetchImpl });
      expect(r, label).toEqual({ ok: false, action: input.action, reason });
      expect(svc.calls.filter((c) => c.name === 'cancel_appointment' || c.name === 'confirm_appointment'), label).toHaveLength(0);
    }
  });

  it('a service error or a failed confirm is not_done, never done', async () => {
    const down = service({ status: 500 });
    expect(await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: down.fetchImpl, load }))
      .toMatchObject({ ok: false, action: 'cancel', reason: 'appointment_not_found' });
    const timeout = service({ status: 504 });
    expect(await actOnTheAppointment({ action: 'confirm', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: timeout.fetchImpl, load }))
      .toMatchObject({ ok: false, action: 'confirm', reason: 'service_timeout' });
    const fails = service({ confirmFails: true });
    expect(await actOnTheAppointment({ action: 'confirm', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: fails.fetchImpl, load }))
      .toMatchObject({ ok: false, action: 'confirm', reason: 'service_failed' });
  });

  it('a cancel of an appointment already cancelled is done (nothing to write); a confirm of one is refused', async () => {
    const svc = service({ cancelled: true });
    expect(await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load }))
      .toMatchObject({ ok: true, already: true });
    expect(svc.calls.some((c) => c.name === 'cancel_appointment')).toBe(false);
    const svc2 = service({ cancelled: true });
    expect(await actOnTheAppointment({ action: 'confirm', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: svc2.fetchImpl, load }))
      .toMatchObject({ ok: false, action: 'confirm', reason: 'appointment_already_cancelled' });
  });
});

describe('a surgery, laser, injection or pre-surgical visit is the surgery team\'s', () => {
  it.each(['Surgery', 'Femto', 'YAG', 'Avastin Injection', 'Minor Procedure', 'H&P', 'AScan'])('%s: refused, nothing written', async (eventName) => {
    const svc = service();
    const r = await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load: async () => [fact({ eventName })] });
    expect(r).toMatchObject({ ok: false, action: 'cancel', reason: 'procedure_appointment' });
    expect(svc.calls).toHaveLength(0);
  });
  it.each(['cancel', 'confirm'] as const)('%s of a plain-named visit at a surgery center or hospital, with its time: refused, nothing written (Codex on #623)', async (action) => {
    for (const officeLocationType of ['ASC - Prof']) {
      const svc = service();
      const r = await actOnTheAppointment({ action, personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING },
        { env: ENV, fetchImpl: svc.fetchImpl, load: async () => [fact({ eventName: 'Follow Up', officeLocationType })] });
      expect(r).toMatchObject({ ok: false, action, reason: 'procedure_appointment' });
      expect(svc.calls).toHaveLength(0);
    }
  });
  it.each(['Follow Up', '1 WK Post-Op', 'Dilated Exam', 'Visual Field', 'Cataract-Consult'])('%s: a visit, acted on', async (eventName) => {
    const svc = service();
    const r = await actOnTheAppointment({ action: 'confirm', personId: PERSON, day: 'today', time: '1:10 PM', now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load: async () => [fact({ eventName })] });
    expect(r.ok).toBe(true);
  });
});

describe('the read-back must still start when the caller agreed to', () => {
  const load = async () => [fact({ begin: '0900' })];
  it('NextGen moved the visit to 2 PM under the same id: nothing written, refused as moved', async () => {
    const svc = service({ begin: '1400' });
    const r = await actOnTheAppointment({ action: 'confirm', personId: PERSON, day: 'today', time: '9:00 AM', now: new Date('2026-10-06T10:00:00Z') }, { env: ENV, fetchImpl: svc.fetchImpl, load });
    expect(r).toMatchObject({ ok: false, reason: 'appointment_moved' });
    expect(svc.calls.map((c) => c.name)).toEqual(['get_appointment_details']);
  });
  it('a read-back with no start time at all is refused too; a matching one (any padding) goes through', async () => {
    const none = service({ begin: null });
    expect(await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '9:00 AM', now: new Date('2026-10-06T10:00:00Z') }, { env: ENV, fetchImpl: none.fetchImpl, load }))
      .toMatchObject({ ok: false, reason: 'appointment_moved' });
    const ok = service({ begin: '900' });
    expect(await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', time: '9:00 AM', now: new Date('2026-10-06T10:00:00Z') }, { env: ENV, fetchImpl: ok.fetchImpl, load }))
      .toMatchObject({ ok: true });
  });
});

describe('only the request that was done is not filed', () => {
  const handled = [{ isoDate: '2026-10-06', begin: '0900' }];
  it('a time it names must be a done visit\'s; a time it does not name needs no other live visit left', () => {
    recordLiveAction('CA-h1', 'cancel', 'done', ['a'], { handled, otherLive: [{ id: 'b', isoDate: '2026-10-20', begin: '1500' }], personId: 'p1' });
    const asked = (words: { time?: string; summary?: string }) => liveRequestIsHandled('CA-h1', 'cancel', { ...words, personId: 'p1' }, MORNING);
    expect(asked({ summary: 'Wants to cancel the 9:00 AM appointment.' })).toBe(true);
    expect(asked({ time: '9 AM', summary: 'cancel it' })).toBe(true);
    expect(asked({ summary: 'Wants to cancel the 3:00 PM appointment.' })).toBe(false);
    expect(asked({ summary: 'Wants to cancel the 9:00 AM and the 3:00 PM appointments.' })).toBe(false);
    expect(asked({ summary: 'Wants to cancel the 9:00 PM appointment.' })).toBe(false);
    expect(asked({ summary: 'Wants to cancel her appointment on October 20.' })).toBe(false);
    expect(asked({ summary: 'Wants to cancel the other appointment too.' })).toBe(false); // another live visit is left
    recordLiveAction('CA-h1', 'cancel', 'done', ['b'], { handled: [{ isoDate: '2026-10-20', begin: '1500' }], otherLive: [{ id: 'a', isoDate: '2026-10-06', begin: '0900' }] });
    // Two visits done on the call: the strict rule files whatever comes after.
    expect(asked({ summary: 'Wants to cancel the 9:00 AM appointment.' })).toBe(false);
    expect(asked({ summary: 'Wants to cancel her appointment.' })).toBe(false);
    expect(liveRequestIsHandled('CA-nope', 'cancel', { summary: 'x' }, MORNING)).toBe(false);
  });
  it('two visits done on the call (Monday 9 AM and Tuesday 10 AM): the strict rule files every later ticket', () => {
    recordLiveAction('CA-h3', 'cancel', 'done', ['mon'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [], personId: 'p1' });
    recordLiveAction('CA-h3', 'cancel', 'done', ['tue'], { handled: [{ isoDate: '2026-10-07', begin: '1000' }], otherLive: [], personId: 'p1' });
    const asked = (summary: string) => liveRequestIsHandled('CA-h3', 'cancel', { summary, personId: 'p1' }, MORNING);
    expect(asked('Wants to cancel the appointment on October 6 at 9:00 AM.')).toBe(false);
    expect(asked('Wants to cancel the appointment on October 7 at 10:00 AM.')).toBe(false);
    expect(asked('Wants to cancel the appointment on October 6 at 10:00 AM.')).toBe(false);
    expect(liveActionHandledWords('CA-h3', 'cancel')).toBe('2026-10-06 at 9:00 AM; 2026-10-07 at 10:00 AM');
  });
  it('a family on one call: a visit done for one patient never covers a ticket for another, nor a call with two patients', () => {
    recordLiveAction('CA-fam', 'cancel', 'done', ['a'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [], personId: 'p1' });
    const asked = (personId?: string) => liveRequestIsHandled('CA-fam', 'cancel', { summary: 'Wants to cancel the 9:00 AM appointment.', personId }, MORNING);
    expect(asked('p1')).toBe(true);
    expect(asked('p2')).toBe(false);
    expect(asked(undefined)).toBe(false);
    recordLiveAction('CA-fam', 'cancel', 'done', ['b'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [], personId: 'p2' });
    expect(asked('p1')).toBe(false);
    expect(asked('p2')).toBe(false);
  });
  it('the done-visit note is scoped to one patient', () => {
    recordLiveAction('CA-scope', 'cancel', 'done', ['a'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [], personId: 'p1' });
    recordLiveAction('CA-scope', 'cancel', 'done', ['b'], { handled: [{ isoDate: '2026-10-07', begin: '1000' }], otherLive: [], personId: 'p2' });
    expect(liveActionHandledWords('CA-scope', 'cancel', { personId: 'p1' })).toBe('2026-10-06 at 9:00 AM');
    expect(liveActionHandledWords('CA-scope', 'cancel', { personId: 'p2' })).toBe('2026-10-07 at 10:00 AM');
    expect(liveActionHandledWords('CA-scope', 'cancel', { personId: 'p3' })).toBe('');
    expect(liveActionHandledWords('CA-scope', 'cancel', {})).toBe('');
    expect(liveActionDoneAny('CA-scope', 'cancel', { personId: 'p1' })).toBe(true);
    expect(liveActionDoneAny('CA-scope', 'cancel', { personId: 'p3' })).toBe(false);
    expect(liveActionDoneAny('CA-scope', 'cancel', {})).toBe(false);
  });
  it('a past date: yesterday\'s visit named is a day asked about; only a long-past date (a date of birth) is ignored', () => {
    recordLiveAction('CA-past', 'confirm', 'done', ['a'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [], personId: 'p1' });
    const asked = (summary: string) => liveRequestIsHandled('CA-past', 'confirm', { summary, personId: 'p1' }, MORNING);
    expect(asked('Wants to confirm the 9:00 AM appointment today.'), 'Wants to confirm the 9:00 AM appointment today.').toBe(true);
    expect(asked('Wants to confirm the appointment on October 5 at 9:00 AM.'), 'Wants to confirm the appointment on October 5 at 9:00 AM.').toBe(false); // yesterday
    expect(asked('Wants to confirm the appointment on 10/5/2026 at 9:00 AM.'), 'Wants to confirm the appointment on 10/5/2026 at 9:00 AM.').toBe(false);
    expect(asked('Born March 19, 2004. Wants to confirm the 9:00 AM appointment today.'), 'Born March 19, 2004. Wants to confirm the 9:00 AM appointment today.').toBe(true);
    // a time the clock reader does not take ("around 10") is a time named and not read
    expect(asked('Wants to confirm the 9:00 AM appointment today, or around 10.'), 'Wants to confirm the 9:00 AM appointment today, or around 10.').toBe(false);
    expect(asked('Wants to cancel around 10.'), 'Wants to cancel around 10.').toBe(false);
    expect(asked('Wants to confirm around 9:00 AM today.'), 'Wants to confirm around 9:00 AM today.').toBe(false);
    expect(asked('Wants to confirm 9 AM or so today.'), 'Wants to confirm 9 AM or so today.').toBe(false);
    expect(asked('Wants to cancel the 9 AM or 10 appointment today.'), 'Wants to cancel the 9 AM or 10 appointment today.').toBe(false);
    expect(asked('Wants to cancel the 10 or 9 AM appointment today.'), 'Wants to cancel the 10 or 9 AM appointment today.').toBe(false);
    expect(asked('Wants to cancel today\'s appointment at five.'), 'Wants to cancel today\'s appointment at five.').toBe(false);
    expect(asked('Wants to confirm roughly at 9 AM today.'), 'Wants to confirm roughly at 9 AM today.').toBe(false);
    expect(asked('Called about confirming the 9:00 AM appointment today.'), 'Called about confirming the 9:00 AM appointment today.').toBe(true);
    expect(asked('Wants to confirm the 9:00 AM appointment yesterday.'), 'Wants to confirm the 9:00 AM appointment yesterday.').toBe(false);
    expect(asked('Quiere confirmar la cita de ayer a las 9:00 AM.'), 'Quiere confirmar la cita de ayer a las 9:00 AM.').toBe(false);
    expect(asked('Wants to confirm the 9:00 AM appointment today, about 2 weeks ago she booked.'), 'Wants to confirm the 9:00 AM appointment today, about 2 weeks ago she booked.').toBe(true);
  });
  it('a call with a patient the agent never named (no person id) is never suppressed', () => {
    recordLiveAction('CA-noperson', 'cancel', 'done', ['a'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] });
    expect(liveRequestIsHandled('CA-noperson', 'cancel', { summary: 'Wants to cancel the 9:00 AM appointment.', personId: 'p1' }, MORNING)).toBe(false);
  });
  it('a day or time it cannot resolve, or a time that is unknown for another live visit, is never handled', () => {
    recordLiveAction('CA-h5', 'cancel', 'done', ['thu'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [], personId: 'p1' });
    const asked = (words: { time?: string; summary?: string }) => liveRequestIsHandled('CA-h5', 'cancel', { ...words, personId: 'p1' }, MORNING);
    expect(asked({ summary: 'Wants to cancel her appointment.' })).toBe(true);
    for (const summary of ['Wants to cancel my Friday appointment.', 'Wants to cancel the appointment next week.', 'Wants to cancel both appointments.', 'Wants to cancel this afternoon.', 'Wants to cancel today and Friday.']) {
      expect(asked({ summary }), summary).toBe(false);
    }
    expect(asked({ summary: 'Tuesday, October 6: cancel the appointment.' })).toBe(true); // a date resolves the weekday
    expect(asked({ time: '1430', summary: 'Wants to cancel the appointment.' })).toBe(false);
    expect(asked({ time: '9:00 AM and 1430', summary: 'Wants to cancel the appointment.' })).toBe(false);
    expect(asked({ time: '9 AM', summary: 'Wants to cancel today at 9 AM and 1430.' })).toBe(false);
    expect(asked({ time: '9 AM', summary: 'Wants to cancel today at 9 AM and 00:30.' })).toBe(false);
    expect(asked({ summary: 'Wants to cancel October 6 1430 and the 9 AM one.' })).toBe(false);
    expect(asked({ time: '9 AM', summary: 'Wants to cancel on October 6, 2026 at 9 AM.' })).toBe(true);
    // a part of day beside a stated a.m./p.m. must agree with it
    expect(asked({ summary: 'Wants to cancel the afternoon appointment, 9 AM.' })).toBe(false);
    expect(asked({ summary: 'Wants to cancel the morning appointment, 9 AM.' })).toBe(true);
    expect(asked({ summary: 'Wants to cancel the morning and afternoon appointments, 9 AM.' })).toBe(false);
    expect(asked({ time: '9:00 AM', summary: 'Wants to cancel the appointment.' })).toBe(true);
    recordLiveAction('CA-h6', 'cancel', 'done', ['mon'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [{ id: 'tue', isoDate: '2026-10-07', begin: null }], personId: 'p1' });
    expect(liveRequestIsHandled('CA-h6', 'cancel', { summary: 'Wants to cancel the 9 AM appointment.', personId: 'p1' }, MORNING)).toBe(false);
  });
  it('a part of day beside a time with no a.m./p.m. is not handled; a date of birth said in the words is not a day asked about', () => {
    recordLiveAction('CA-h7', 'cancel', 'done', ['pm'], { handled: [{ isoDate: '2026-10-06', begin: '1500' }], otherLive: [], personId: 'p1' });
    const asked = (summary: string) => liveRequestIsHandled('CA-h7', 'cancel', { summary, personId: 'p1' }, MORNING);
    expect(asked('Wants to cancel today at 3 in the morning.')).toBe(false);
    expect(asked('Wants to cancel today at 3:00 PM.')).toBe(true);
    expect(asked('Wants to cancel today at 3:00 PM and next week.')).toBe(false); // a relative day beside a resolved one
    expect(asked('My date of birth is 01/15/1980 and I want to cancel the 3:00 PM appointment.')).toBe(true);
    expect(asked('My date of birth is January 15, 1980 and I want to cancel the 3:00 PM appointment.')).toBe(true);
  });
  it('a time with no day is not handled while another live visit shares it; unresolved clock words are never handled', () => {
    recordLiveAction('CA-h4', 'cancel', 'done', ['mon'], { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [{ id: 'tue', isoDate: '2026-10-07', begin: '0900' }], personId: 'p1' });
    const asked = (summary: string) => liveRequestIsHandled('CA-h4', 'cancel', { summary, personId: 'p1' }, MORNING);
    expect(asked('Wants to cancel the 9 AM appointment.')).toBe(false); // the other 9 AM visit is still booked
    expect(asked('Wants to cancel the appointment on October 6 at 9 AM.')).toBe(true);
    expect(asked('Wants to cancel the appointment on October 6 at 9 AM and noon.')).toBe(false);
    expect(asked('Wants to cancel the appointments on October 6 and October 7.')).toBe(false);
  });
  it('a success that recorded no detail never suppresses a request that names nothing', () => {
    recordLiveAction('CA-h2', 'confirm', 'done');
    expect(liveRequestIsHandled('CA-h2', 'confirm', { summary: 'confirm my appointment' }, MORNING)).toBe(false);
  });
});

describe('what the call did', () => {
  it('a later failed attempt of the same kind is still owed, even after a success', () => {
    recordLiveAction('CA-x', 'cancel', 'done');
    recordLiveAction('CA-x', 'cancel', 'not_done');
    expect(liveActionFor('CA-x', 'cancel')).toBe('not_done');
    expect(liveActionDoneAny('CA-x', 'cancel')).toBe(true);
    expect(liveActionFor('CA-x', 'confirm')).toBeUndefined();
  });
  it('a failure that names an appointment already done changes nothing; one that names another is still owed', () => {
    recordLiveAction('CA-y', 'cancel', 'done', ['a']);
    recordLiveAction('CA-y', 'cancel', 'not_done', ['a']);
    expect(liveActionFor('CA-y', 'cancel')).toBe('done');
    recordLiveAction('CA-y', 'cancel', 'not_done', ['b']);
    expect(liveActionFor('CA-y', 'cancel')).toBe('not_done');
    expect(liveActionDoneAny('CA-y', 'cancel')).toBe(true);
    recordLiveAction('CA-y', 'cancel', 'done', ['b']);
    expect(liveActionFor('CA-y', 'cancel')).toBe('done');
  });
});

describe('mentionsAnotherRequest reads added tasks, not only a keyword list (Codex #564)', () => {
  it.each([
    'Cancel my 9 AM appointment and update my mailing address.',
    'Wants to cancel today and also change her phone number.',
    'Confirm the visit; one more thing, she needs a new login.',
    'Cancel the visit and send me the new patient forms.',
    'Cancel and move my daughter to Friday.',
    'Cancel my appointment and tell me when the office opens.',
    'Cancel my appointment. Please send me directions to the clinic.',
    'Confirm the visit. Where do I park?',
    'Cancel it. Send directions to the clinic.',
    'Can you confirm where I should park?',
    'Can you confirm my ride is booked?',
    'Could you confirm my appointment, please?', // a question files too: a duplicate is safer than a dropped request
    'Could you cancel my appointment and my husband\'s?',
    'Cancel my 9 AM and the 10 AM.',
    'If you cancel my appointment, will I lose my deposit?',
    'Cancel my appointment. Could you also tell me the hours?',
  ])('%s', (t) => expect(mentionsAnotherRequest(t)).toBe(true));
  it.each([
    'Patient confirms her appointment today at 1:10 PM with an optometrist at the Example office. She is frustrated about receiving repeated confirmation texts.',
    'Patient needs to cancel her follow-up appointment today at 8:25 AM with an optometrist at the Example office. She cannot attend. No eye symptoms reported.',
    'Please cancel my appointment today.',
  ])('the real plain cancel or confirm stays plain: %s', (t) => expect(mentionsAnotherRequest(t)).toBe(false));
});
