/**
 * #564 review round 17 (Codex P1 x3): the on-call cancel and confirm act on ONE
 * appointment, a time that cannot be read is never "no time", and what the call
 * did is tracked per appointment.
 *
 *   1. 9 AM / 3 PM double-booking: a confirm of the 9 AM visit marks only it.
 *   2. "noon" against a lone 3 PM visit: refused with the real time to read back;
 *      nothing written until the caller says yes to that time.
 *   3. Two cancels where the second fails: the second still files the Hub
 *      ticket, at the live turn and at the teardown floor.
 *
 * MOCKS ONLY. Fixtures are synthetic and redacted (no names, dates of birth,
 * phones, offices): ids and times only.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import { REPLAY_DAY } from './fixtures/afterHoursAppointmentReplayDec8';
import { ONE_APPOINTMENT_CASES } from './fixtures/afterHoursCancelConfirmOneAppointmentDec10';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const PERSON = '00000000-0000-4000-8000-0000000000aa';
const APPT = '00000000-0000-4000-8000-000000000101';
const NOT_FOUND = { patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 };

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({ success: true, ticketNumber: 'VA-TEST', message: 'VA-TEST' })),
  byNameAndDob: vi.fn(async (): Promise<any> => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 })),
  facts: [] as any[],
  service: { status: 200 as number, owner: '', failWrites: new Set<string>(), begin: {} as Record<string, string> },
  writes: [] as string[],
}));

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: { updateCallLog: async () => undefined, getCallLogBySid: async () => undefined } }));
vi.mock('../services/syncAgentService', () => ({
  SyncAgentService: {
    submitSimplifiedTicket: (p: Record<string, unknown>) => h.submitSimplifiedTicket(p),
    checkOpenTickets: async () => [],
    requiresCallback: (category: string) => category !== 'confirm_appointment',
  },
}));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: {
    lookupByPhone: async () => NOT_FOUND,
    lookupByNameAndDOB: () => h.byNameAndDob(),
    lookupPatient: async () => NOT_FOUND,
    formatContextForAgent: () => '',
  },
}));
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));
// The Console mirror: a fake pool answering the future-facts query.
vi.mock('../services/consoleScheduleFacts', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  isConsoleScheduleConfigured: () => true,
}));
vi.mock('../services/patientVerification', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getConsolePool: () => ({ query: async () => ({ rows: h.facts }) }),
}));

const { createNoIvrAgent } = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');

/** The Eye Care scheduling service, stubbed. Records every write it is asked for. */
function stubService() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    const name = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
    if (h.service.status !== 200) return new Response('error', { status: h.service.status });
    const body = JSON.parse(init?.body ?? '{}');
    const reply = (result: unknown) => new Response(JSON.stringify({ tool: name, result }), { status: 200 });
    if (name === 'get_appointment_details') {
      const f = h.facts.find((x) => x.appointment_id === body.appointmentId);
      return reply(f ? { personId: h.service.owner || f.person_id, appointmentDate: `${f.appointment_date}T00:00:00`, beginTime: h.service.begin[f.appointment_id] ?? f.begin_time, isCancelled: false } : { notFound: true });
    }
    if (name === 'list_cancel_reasons') return reply({ reasons: [{ id: 'r-pt', name: 'Patient Cancelled Not Rescheduled' }] });
    if (name === 'cancel_appointment') {
      if (h.service.failWrites.has(body.appointmentId)) return reply({ cancelled: false, error: 'x' });
      h.writes.push(`cancel:${body.appointmentId}`); return reply({ cancelled: true });
    }
    if (name === 'confirm_appointment') {
      if (h.service.failWrites.has(body.appointmentId)) return reply({ confirmed: false, error: 'x' });
      h.writes.push(`confirm:${body.appointmentId}`); return reply({ confirmed: true });
    }
    return new Response('not found', { status: 404 });
  }));
}

async function call(agent: any, name: string, args: Record<string, unknown>) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

let n = 0;
async function agentFor() {
  const callSid = `CA${(0x96000 + ++n).toString(16).padStart(32, '0')}`;
  const agent = await createNoIvrAgent(vi.fn(async () => {}), { callId: `call-${callSid}`, callSid, callerPhone: '5550100123' } as any);
  return { agent, callSid };
}

const ID = { first_name: 'Testa', last_name: 'Example', date_of_birth: 'January 15, 1980' };
const TICKET = { ...ID, callback_number: '5550100123', preferred_contact: 'phone' };
const pacific = (hhmm: string) => new Date(`${REPLAY_DAY}T${hhmm}:00-07:00`);
const hhmm = (t: string) => {
  const m = /^(\d{1,2}):(\d{2}) (AM|PM)$/.exec(t)!;
  const hour = (Number(m[1]) % 12) + (m[3] === 'PM' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}${m[2]}`;
};
const apptId = (k: number) => `00000000-0000-4000-8000-${String(100 + k).padStart(12, '0')}`;
/** The person's day: one fact per start time, ids 101, 102, ... */
const DAY2 = '2026-10-07';
function onFileMany(appts: Array<{ time: string; day?: 1 | 2 }>, personId: string | undefined = PERSON) {
  const startTimes = appts.map((a) => a.time);
  const dateOf = (a: { day?: 1 | 2 }) => (a.day === 2 ? DAY2 : REPLAY_DAY);
  h.facts = appts.map((a, k) => ({ appointment_id: apptId(k + 1), person_id: PERSON, appointment_date: dateOf(a), begin_time: a.time ? hhmm(a.time) : null, is_cancelled: false, is_rescheduled: false, is_kept: false }));
  h.byNameAndDob.mockResolvedValue({
    ...NOT_FOUND, patientFound: true, matchedBy: 'name_and_dob',
    identity: { unique: true, candidateCount: 1, candidates: [] },
    patientData: { firstName: 'Testa', lastName: 'Example', dateOfBirth: '1980-01-15', personId },
    upcomingAppointments: appts.map((a) => ({ startTime: a.time, date: 'Tuesday, October 6, 2026', isoDate: dateOf(a), dayOfWeek: 'Tuesday', timeOfDay: 'morning', location: 'Example', provider: 'Example Provider, OD', status: 'Scheduled' })),
    totalAppointmentsFound: startTimes.length,
  });
}
const submitted = () => h.submitSimplifiedTicket.mock.calls.map((c) => c[0] as Record<string, any>);
const saysLogged = (m: unknown) => /\blogged\b/i.test(String(m ?? '')) && !/not\b[^.]*\blogged/i.test(String(m ?? ''));

beforeEach(() => {
  resetGateAttempts();
  h.submitSimplifiedTicket.mockClear();
  h.byNameAndDob.mockReset();
  h.byNameAndDob.mockResolvedValue(NOT_FOUND);
  h.facts = [];
  h.service = { status: 200, owner: '', failWrites: new Set<string>(), begin: {} };
  h.writes = [];
  process.env.EYECARE_AGENT_API_KEY = 'test-key';
  delete process.env.AFTER_HOURS_LIVE_APPOINTMENT_ACTIONS;
  stubService();
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.EYECARE_AGENT_API_KEY;
});


/** Runs one case through the real agent: lookup, the on-call steps, then (if any) the model filing it. */
async function runCase(c: (typeof ONE_APPOINTMENT_CASES)[number]) {
  vi.setSystemTime(pacific('07:19'));
  h.submitSimplifiedTicket.mockClear();
  h.writes = [];
  h.service.begin = Object.fromEntries(Object.entries(c.movedTo ?? {}).map(([n, t]) => [apptId(Number(n)), hhmm(t)]));
  h.service.failWrites = new Set((c.steps.map((s) => s.failAppointment).filter(Boolean) as number[]).map(apptId));
  onFileMany(c.appointments);
  const { agent } = await agentFor();
  await call(agent, 'lookup_schedule', ID);
  const statuses: string[] = [];
  for (const st of c.steps) {
    const day = st.dayWords ?? (st.day === 2 ? DAY2 : REPLAY_DAY);
    // The model reads the visit back and passes the date AND the start time (the tool refuses without both).
    const readBack = c.appointments.find((a) => (a.day ?? 1) === (st.day === 2 ? 2 : 1))?.time;
    const time = st.time ?? (st.noTime ? undefined : readBack);
    const r = await call(agent, st.tool, { appointment_date: day, ...(time ? { appointment_time: time } : {}), caller_said_yes: true });
    statuses.push(String(r.status));
    expect(JSON.stringify(r)).not.toMatch(/00000000-0000-4000/); // the model never sees an id
  }
  let filed: any = null;
  if (c.fileAfter) {
    const args = { ...TICKET, request_category: c.fileAfter, request_summary: c.fileSummary ?? 'Wants to do the appointment change by phone.', ...(c.fileTime ? { appointment_time: c.fileTime } : {}) };
    filed = await call(agent, 'create_ticket', args);
    // The safety net sends a first create_ticket back to the tool when none was tried; none of these cases skip the tool.
    if (filed.status === 'use_on_call_tool') filed = await call(agent, 'create_ticket', args);
  }
  const num = (id: string) => String(Number(id.slice(-12)) - 100);
  const writes = h.writes.map((w) => { const [a, id] = w.split(':'); return `${a}:${num(id)}`; });
  return { id: c.id, writes, tickets: submitted().length, statuses, hub: submitted().map((p) => `${p.departmentId}/${p.suggestedRequestTypeId}/${p.suggestedRequestReasonId}`), filedSaysLogged: filed ? saysLogged(filed.message) : false };
}

const OUT: any[] = [];
afterAll(() => { if (process.env.CASE_MATRIX_OUT) fs.writeFileSync(process.env.CASE_MATRIX_OUT, JSON.stringify(OUT, null, 1)); });

describe('one appointment, a read time, and what the call did per appointment', () => {
  it.each(ONE_APPOINTMENT_CASES)('$id: $title', async (c) => {
    const got = await runCase(c);
    OUT.push({ ...got, expectWrites: c.expect.writes, expectTickets: c.expect.tickets });
    if (process.env.CASE_MATRIX_REPORT_ONLY) return;
    expect(got.writes).toEqual(c.expect.writes);
    expect(got.tickets).toBe(c.expect.tickets);
    for (const p of submitted()) expect(p).toMatchObject({ departmentId: 9, suggestedRequestTypeId: 32 });
  });

  it('"noon" against a 3 PM visit: the refusal carries the real time to read back, and no id', async () => {
    vi.setSystemTime(pacific('07:19'));
    onFileMany([{ time: '3:00 PM' }]);
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    const r = await call(agent, 'cancel_appointment', { appointment_date: 'today', appointment_time: 'noon', caller_said_yes: true });
    expect(r).toMatchObject({ success: false, status: 'not_done', reason: 'time_unclear' });
    expect(String(r.agent_instruction)).toMatch(/3:00 PM/);
    expect(h.writes).toEqual([]);
  });

  it('the fallback ticket for a second cancel says which visit WAS done and that the other was not', async () => {
    vi.setSystemTime(pacific('07:19'));
    onFileMany([{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }]);
    h.service.failWrites = new Set([apptId(2)]);
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: '9:00 AM', caller_said_yes: true });
    await call(agent, 'cancel_appointment', { appointment_date: DAY2, appointment_time: '3:00 PM', caller_said_yes: true });
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: 'Wants to cancel the 3:00 PM appointment.' });
    expect(t.ticketCreated).toBe(true);
    const note = String(submitted()[0].additionalDetails);
    expect(note).toMatch(/DONE ON THE CALL: the agent cancelled the appointment in the schedule \(cancelled: 2026-10-06 at 9:00 AM\)/);
    expect(note).toMatch(/Any other appointment the caller asked about was NOT done/);
    expect(note).not.toMatch(/3:00 PM\)/);
  });

  it('the summary repeats only the done visit but the caller also asked for a second: create_ticket files it', async () => {
    const { recordCallerSpeech } = await import('../services/symptomCorroboration');
    vi.setSystemTime(pacific('07:19'));
    onFileMany([{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }]);
    const { agent, callSid } = await agentFor();
    recordCallerSpeech(`call-${callSid}`, 'I need to cancel my 9:00 AM appointment today and my 3:00 PM appointment tomorrow.');
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: '9:00 AM', caller_said_yes: true })).toMatchObject({ status: 'cancelled' });
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: 'Wants to cancel the 9:00 AM appointment.' });
    expect(t.ticketCreated).toBe(true);
    expect(String(submitted()[0].additionalDetails)).toMatch(/NOT done/);
  });

  it('a cancel done, then a ticket for a refill under the cancel category: create_ticket files it', async () => {
    const { recordCallerSpeech } = await import('../services/symptomCorroboration');
    vi.setSystemTime(pacific('07:19'));
    onFileMany([{ time: '9:00 AM', day: 1 }]);
    const { agent, callSid } = await agentFor();
    recordCallerSpeech(`call-${callSid}`, 'Cancel my 9:00 AM appointment today. Also I have a question about my bill.');
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: '9:00 AM', caller_said_yes: true })).toMatchObject({ status: 'cancelled' });
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: 'Cancelled the 9:00 AM appointment; also has a question about a bill.' });
    expect(t.ticketCreated).toBe(true);
  });

  it('a cancel done, then a ticket about yesterday\'s visit at the same time: create_ticket files it', async () => {
    vi.setSystemTime(pacific('07:19'));
    onFileMany([{ time: '9:00 AM', day: 1 }]);
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: '9:00 AM', caller_said_yes: true })).toMatchObject({ status: 'cancelled' });
    const yesterday = new Date(pacific('07:19').getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10);
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: `Wants to cancel the 9:00 AM appointment on ${yesterday}.` });
    expect(t.ticketCreated).toBe(true);
  });

  it('a cancel done, and the caller asked to be called back: create_ticket files it', async () => {
    const { recordCallerSpeech } = await import('../services/symptomCorroboration');
    vi.setSystemTime(pacific('07:19'));
    onFileMany([{ time: '9:00 AM', day: 1 }]);
    const { agent, callSid } = await agentFor();
    recordCallerSpeech(`call-${callSid}`, 'Cancel my 9:00 AM appointment today. Please call me back at this number.');
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: '9:00 AM', caller_said_yes: true })).toMatchObject({ status: 'cancelled' });
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: 'Cancelled the 9:00 AM appointment.' });
    expect(t.ticketCreated).toBe(true);
  });

  it('a cancel done for the verified patient, then a ticket under another family member\'s name: create_ticket does not treat it as done', async () => {
    vi.setSystemTime(pacific('07:19'));
    onFileMany([{ time: '9:00 AM', day: 1 }]);
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: '9:00 AM', caller_said_yes: true })).toMatchObject({ status: 'cancelled' });
    const t = await call(agent, 'create_ticket', { ...TICKET, first_name: 'Someone', last_name: 'Else', request_category: 'cancel_appointment', request_summary: 'Wants to cancel the 9:00 AM appointment.' });
    expect(t.disposition).not.toBe('DF-04');
    expect(t.ticketCreated).not.toBe(false);
    // The note about the done visit belongs to that patient's ticket only.
    expect(String(submitted()[0]?.additionalDetails ?? '')).not.toMatch(/DONE ON THE CALL/);
  });

  it('a failed second cancel is still filed at the end-of-call floor, a first one that worked is not', async () => {
    vi.setSystemTime(pacific('07:19'));
    const { recordLiveAction, liveActionFor } = await import('../services/afterHoursAppointmentActions');
    onFileMany([{ time: '9:00 AM', day: 1 }, { time: '3:00 PM', day: 2 }]);
  h.service.failWrites = new Set([apptId(2)]);
    const { agent, callSid } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: '9:00 AM', caller_said_yes: true })).toMatchObject({ status: 'cancelled' });
    expect(liveActionFor(callSid, 'cancel')).toBe('done');
    expect(await call(agent, 'cancel_appointment', { appointment_date: DAY2, appointment_time: '3:00 PM', caller_said_yes: true })).toMatchObject({ status: 'not_done', reason: 'service_failed' });
    // The floor reads this: not 'done', so it files.
    expect(liveActionFor(callSid, 'cancel')).toBe('not_done');
    void recordLiveAction;
  });
});
