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
  recordLiveAction,
  liveActionFor,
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

function service(opts: { owner?: string; date?: string; status?: number; cancelled?: boolean; confirmFails?: boolean } = {}) {
  const calls: Array<{ name: string; body: any; headers: Record<string, string> }> = [];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    const name = decodeURIComponent(String(url).split('/api/tools/')[1]);
    const body = JSON.parse(init.body);
    calls.push({ name, body, headers: init.headers });
    if (opts.status) return new Response('error', { status: opts.status });
    const reply = (result: unknown) => new Response(JSON.stringify({ tool: name, result }), { status: 200 });
    if (name === 'get_appointment_details') {
      return reply({ personId: opts.owner ?? PERSON, appointmentDate: `${opts.date ?? '2026-10-06'}T00:00:00`, isCancelled: opts.cancelled === true });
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
    expect(pickTheAppointments('cancel', [fact()], { now: MORNING })).toEqual({ targets: [fact()] });
  });
  it('several days and no day named is ambiguous', () => {
    expect(pickTheAppointments('confirm', [fact(), fact({ appointmentId: 'b', isoDate: '2026-10-20' })], { now: MORNING }))
      .toEqual({ refusal: 'appointment_ambiguous' });
  });
  it('a named day picks it; a day with nothing on it is not found', () => {
    const later = fact({ appointmentId: 'b', isoDate: '2026-10-20' });
    expect(pickTheAppointments('confirm', [fact(), later], { day: '2026-10-20', now: MORNING })).toEqual({ targets: [later] });
    expect(pickTheAppointments('confirm', [fact(), later], { day: '2026-10-21', now: MORNING })).toEqual({ refusal: 'appointment_not_found' });
  });
  it('a stated time must be the record\'s', () => {
    expect(pickTheAppointments('confirm', [fact()], { day: 'today', time: '1:10 PM', now: MORNING })).toHaveProperty('targets');
    expect(pickTheAppointments('confirm', [fact()], { day: 'today', time: '3:30 PM', now: MORNING })).toEqual({ refusal: 'appointment_not_found' });
  });
  it('cancelled, moved and kept appointments are not live', () => {
    for (const f of [fact({ cancelled: true }), fact({ rescheduled: true }), fact({ kept: true })]) {
      expect(pickTheAppointments('cancel', [f], { now: MORNING })).toEqual({ refusal: 'appointment_not_found' });
    }
  });
  it('a cancel on a day with two appointments (an exam and its scan) is left to staff; a confirm marks both', () => {
    const two = [fact(), fact({ appointmentId: 'scan', begin: '1250' })];
    expect(pickTheAppointments('cancel', two, { now: MORNING })).toEqual({ refusal: 'several_on_that_day' });
    expect(pickTheAppointments('confirm', two, { now: MORNING })).toEqual({ targets: two });
  });
  it('today\'s appointment whose time has passed is not acted on', () => {
    expect(pickTheAppointments('cancel', [fact({ begin: '0700' })], { now: MORNING })).toEqual({ refusal: 'appointment_passed' });
  });
});

describe('actOnTheAppointment', () => {
  const load = async () => [fact()];

  it('cancels: reads the appointment back, then cancels with the patient reason, unfenced', async () => {
    const svc = service();
    const r = await actOnTheAppointment({ action: 'cancel', personId: PERSON, day: 'today', now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load });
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
    const r = await actOnTheAppointment({ action: 'confirm', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load });
    expect(r).toMatchObject({ ok: true, action: 'confirm' });
    expect(svc.calls.map((c) => c.name)).toEqual(['get_appointment_details', 'confirm_appointment']);
    expect(svc.calls[1].body).toEqual({ appointmentId: fact().appointmentId, confirmed: true });
  });

  it('never writes for anyone but the verified person', async () => {
    const svc = service({ owner: OTHER });
    const r = await actOnTheAppointment({ action: 'cancel', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load });
    expect(r).toEqual({ ok: false, action: 'cancel', reason: 'person_mismatch' });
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
    expect(await actOnTheAppointment({ action: 'cancel', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: down.fetchImpl, load }))
      .toEqual({ ok: false, action: 'cancel', reason: 'appointment_not_found' });
    const timeout = service({ status: 504 });
    expect(await actOnTheAppointment({ action: 'confirm', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: timeout.fetchImpl, load }))
      .toEqual({ ok: false, action: 'confirm', reason: 'service_timeout' });
    const fails = service({ confirmFails: true });
    expect(await actOnTheAppointment({ action: 'confirm', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: fails.fetchImpl, load }))
      .toEqual({ ok: false, action: 'confirm', reason: 'service_failed' });
  });

  it('a cancel of an appointment already cancelled is done (nothing to write); a confirm of one is refused', async () => {
    const svc = service({ cancelled: true });
    expect(await actOnTheAppointment({ action: 'cancel', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load }))
      .toMatchObject({ ok: true, already: true });
    expect(svc.calls.some((c) => c.name === 'cancel_appointment')).toBe(false);
    const svc2 = service({ cancelled: true });
    expect(await actOnTheAppointment({ action: 'confirm', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: svc2.fetchImpl, load }))
      .toEqual({ ok: false, action: 'confirm', reason: 'appointment_already_cancelled' });
  });
});

describe('a surgery, laser, injection or pre-surgical visit is the surgery team\'s', () => {
  it.each(['Surgery', 'Femto', 'YAG', 'Avastin Injection', 'Minor Procedure', 'H&P', 'AScan'])('%s: refused, nothing written', async (eventName) => {
    const svc = service();
    const r = await actOnTheAppointment({ action: 'cancel', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load: async () => [fact({ eventName })] });
    expect(r).toEqual({ ok: false, action: 'cancel', reason: 'procedure_appointment' });
    expect(svc.calls).toHaveLength(0);
  });
  it.each(['Follow Up', '1 WK Post-Op', 'Dilated Exam', 'Visual Field', 'Cataract-Consult'])('%s: a visit, acted on', async (eventName) => {
    const svc = service();
    const r = await actOnTheAppointment({ action: 'confirm', personId: PERSON, now: MORNING }, { env: ENV, fetchImpl: svc.fetchImpl, load: async () => [fact({ eventName })] });
    expect(r.ok).toBe(true);
  });
});

describe('what the call did', () => {
  it('a success stays a success after a later failed retry', () => {
    recordLiveAction('CA-x', 'cancel', 'done');
    recordLiveAction('CA-x', 'cancel', 'not_done');
    expect(liveActionFor('CA-x', 'cancel')).toBe('done');
    expect(liveActionFor('CA-x', 'confirm')).toBeUndefined();
  });
});
