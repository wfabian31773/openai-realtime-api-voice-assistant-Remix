/**
 * v300 — THE AFTER-HOURS LINE CANCELS AND CONFIRMS ON THE CALL.
 *
 * Wayne, 2026-12-08: "The agent is not supposed to file a ticket for a
 * cancellation or a confirmation. It is supposed to act on those calls and
 * accomplish the requests via the patient console." Routing table R-030
 * (DF-04 / DF-05): done live, no ticket; only a cancel or confirm that could
 * not be done files to the HVA Hub, type 32 / 148 or 149.
 *
 * VA-94999 (a cancel) and VA-94996 (a confirm) are replayed from the redacted
 * Dec 8 fixtures: the agent verifies the caller, acts on the call through the
 * new tools, and create_ticket then files nothing. VA-95010 (a reschedule)
 * has no on-call tool on this line and still files 32 / 147.
 *
 * MOCKS ONLY. The Console mirror is a fake pool and the Eye Care scheduling
 * service is a stubbed fetch: no real cancel or confirm runs anywhere.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DEC8_AFTER_HOURS_APPOINTMENT_CALLS, REPLAY_DAY } from './fixtures/afterHoursAppointmentReplayDec8';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const PERSON = '00000000-0000-4000-8000-0000000000aa';
const APPT = '00000000-0000-4000-8000-000000000101';
const NOT_FOUND = { patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 };

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({ success: true, ticketNumber: 'VA-TEST', message: 'VA-TEST' })),
  byNameAndDob: vi.fn(async (): Promise<any> => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 })),
  facts: [] as any[],
  service: { status: 200 as number, owner: '' },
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
      return reply(f ? { personId: h.service.owner || f.person_id, appointmentDate: `${f.appointment_date}T00:00:00`, beginTime: f.begin_time, isCancelled: false } : { notFound: true });
    }
    if (name === 'list_cancel_reasons') return reply({ reasons: [{ id: 'r-pt', name: 'Patient Cancelled Not Rescheduled' }] });
    if (name === 'cancel_appointment') { h.writes.push(`cancel:${body.appointmentId}`); return reply({ cancelled: true }); }
    if (name === 'confirm_appointment') { h.writes.push(`confirm:${body.appointmentId}`); return reply({ confirmed: true }); }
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
function onFile(startTime: string, personId: string | undefined = PERSON) {
  h.facts = [{ appointment_id: APPT, person_id: PERSON, appointment_date: REPLAY_DAY, begin_time: hhmm(startTime), is_cancelled: false, is_rescheduled: false, is_kept: false }];
  h.byNameAndDob.mockResolvedValue({
    ...NOT_FOUND, patientFound: true, matchedBy: 'name_and_dob',
    identity: { unique: true, candidateCount: 1, candidates: [] },
    patientData: { firstName: 'Testa', lastName: 'Example', dateOfBirth: '1980-01-15', personId },
    upcomingAppointments: [{ date: 'Tuesday, October 6, 2026', isoDate: REPLAY_DAY, dayOfWeek: 'Tuesday', timeOfDay: 'morning', startTime, location: 'Example', provider: 'Example Provider, OD', status: 'Scheduled' }],
    totalAppointmentsFound: 1,
  });
}
const submitted = () => h.submitSimplifiedTicket.mock.calls.map((c) => c[0] as Record<string, any>);
const fx = (ticket: string) => DEC8_AFTER_HOURS_APPOINTMENT_CALLS.find((f) => f.ticket === ticket)!;
const saysLogged = (m: unknown) => /\blogged\b/i.test(String(m ?? '')) && !/not\b[^.]*\blogged/i.test(String(m ?? ''));

beforeEach(() => {
  resetGateAttempts();
  h.submitSimplifiedTicket.mockClear();
  h.byNameAndDob.mockReset();
  h.byNameAndDob.mockResolvedValue(NOT_FOUND);
  h.facts = [];
  h.service = { status: 200, owner: '' };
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

async function ticketAfter(agent: any, f: ReturnType<typeof fx>) {
  return call(agent, 'create_ticket', {
    ...TICKET,
    ...(f.requiresCallback !== undefined ? { requires_callback: f.requiresCallback } : {}),
    request_category: f.category, request_summary: f.summary, appointment_today: f.appointmentToday,
    ...(f.appointmentTime ? { appointment_time: f.appointmentTime } : {}),
  });
}

describe('the after-hours agent has the on-call tools', () => {
  it('cancel_appointment and confirm_appointment are on /voice/no-ivr; no reschedule tool', async () => {
    const { agent } = await agentFor();
    const names = agent.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(['cancel_appointment', 'confirm_appointment']));
    expect(names).not.toContain('sage_reschedule');
    expect(names).not.toContain('reschedule_appointment');
  });
});

describe('VA-94999 replay: a cancel of today\'s 8:25 AM visit is done on the call', () => {
  it('verifies, cancels through the scheduling service, and files no ticket (DF-04)', async () => {
    const f = fx('VA-94999');
    vi.setSystemTime(pacific(f.pacificTime));
    onFile(f.recordStartTime);
    const { agent } = await agentFor();
    expect((await call(agent, 'lookup_schedule', ID)).found).toBe(true);
    const r = await call(agent, 'cancel_appointment', { appointment_date: REPLAY_DAY, appointment_time: f.recordStartTime, caller_said_yes: true });
    expect(r).toMatchObject({ success: true, status: 'cancelled' });
    expect(h.writes).toEqual([`cancel:${APPT}`]);
    expect(JSON.stringify(r)).not.toContain(APPT); // the model never sees the id
    const t = await ticketAfter(agent, f);
    expect(t).toMatchObject({ success: true, ticketCreated: false, disposition: 'DF-04' });
    expect(submitted()).toHaveLength(0);
    expect(saysLogged(t.message)).toBe(false);
  });
});

describe('VA-94996 replay: a confirm of today\'s 1:10 PM visit is done on the call', () => {
  it('verifies, ticks the confirmed box, and files no ticket (DF-05) though the model asked for a callback', async () => {
    const f = fx('VA-94996');
    expect(f.requiresCallback).toBe(true);
    vi.setSystemTime(pacific(f.pacificTime));
    onFile(f.recordStartTime);
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    const r = await call(agent, 'confirm_appointment', { appointment_date: 'today', appointment_time: '1:10 PM', caller_said_yes: true });
    expect(r).toMatchObject({ success: true, status: 'confirmed' });
    expect(h.writes).toEqual([`confirm:${APPT}`]);
    const t = await ticketAfter(agent, f);
    expect(t).toMatchObject({ success: true, ticketCreated: false, disposition: 'DF-05' });
    expect(submitted()).toHaveLength(0);
  });
});

describe('VA-95010 replay: a reschedule has no on-call tool on this line', () => {
  it('still files to the HVA Hub, 32 / 147', async () => {
    const f = fx('VA-95010');
    vi.setSystemTime(pacific(f.pacificTime));
    onFile(f.recordStartTime);
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    const t = await ticketAfter(agent, f);
    expect(t.ticketCreated).toBe(true);
    expect(submitted()[0]).toMatchObject({ departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 147 });
    expect(h.writes).toEqual([]);
  });
});

describe('falls back to the HVA Hub only when the console action cannot complete', () => {
  beforeEach(() => vi.setSystemTime(pacific('07:19')));

  it('a service error: not_done, never "cancelled", and create_ticket files 32 / 148', async () => {
    onFile('8:25 AM');
    h.service.status = 500;
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    const r = await call(agent, 'cancel_appointment', { appointment_date: 'today', appointment_time: '8:25 AM', caller_said_yes: true });
    expect(r).toMatchObject({ success: false, status: 'not_done' });
    expect(String(r.agent_instruction)).toMatch(/Never say the appointment was cancelled/);
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: "Wants to cancel today's appointment.", appointment_today: true });
    expect(t.ticketCreated).toBe(true);
    expect(submitted()[0]).toMatchObject({ departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 148 });
  });

  it('a caller who cannot be verified: not_done, and the confirm files 32 / 149', async () => {
    onFile('8:25 AM');
    h.byNameAndDob.mockResolvedValue(NOT_FOUND); // name and date of birth match no record
    const { agent } = await agentFor();
    expect((await call(agent, 'lookup_schedule', ID)).found).toBe(false);
    const r = await call(agent, 'confirm_appointment', { appointment_date: 'today', caller_said_yes: true });
    expect(r).toMatchObject({ success: false, status: 'not_done', reason: 'caller_not_verified' });
    expect(h.writes).toEqual([]);
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'confirm_appointment', request_summary: "Confirming today's appointment.", appointment_today: true });
    expect(t.ticketCreated).toBe(true);
    expect(submitted()[0]).toMatchObject({ departmentId: 9, suggestedRequestReasonId: 149 });
  });

  it('an appointment not on file for that day: not_done, files 32 / 148', async () => {
    onFile('8:25 AM');
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    const r = await call(agent, 'cancel_appointment', { appointment_date: '2026-10-20', caller_said_yes: true });
    expect(r).toMatchObject({ status: 'not_done', reason: 'appointment_not_found' });
    await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: 'Wants to cancel the appointment on October 20.' });
    expect(submitted()[0]).toMatchObject({ departmentId: 9, suggestedRequestReasonId: 148 });
  });

  it('switched off (AFTER_HOURS_LIVE_APPOINTMENT_ACTIONS=off): nothing written, the cancel files', async () => {
    process.env.AFTER_HOURS_LIVE_APPOINTMENT_ACTIONS = 'off';
    onFile('8:25 AM');
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { caller_said_yes: true })).toMatchObject({ status: 'not_done', reason: 'live_actions_off' });
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: "Wants to cancel today's appointment.", appointment_today: true });
    expect(t.ticketCreated).toBe(true);
    expect(h.writes).toEqual([]);
  });
});

describe('the agent does it on the call rather than filing', () => {
  beforeEach(() => vi.setSystemTime(pacific('07:19')));

  it('a cancel filed with a verified caller and no attempt is sent back once to the tool, then files', async () => {
    onFile('8:25 AM');
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    const args = { ...TICKET, request_category: 'cancel_appointment', request_summary: "Wants to cancel today's appointment.", appointment_today: true };
    const first = await call(agent, 'create_ticket', args);
    expect(first).toMatchObject({ success: false, ticketCreated: false, status: 'use_on_call_tool' });
    expect(String(first.message)).toMatch(/cancel_appointment/);
    expect(saysLogged(first.message)).toBe(false);
    expect(submitted()).toHaveLength(0);
    const second = await call(agent, 'create_ticket', args);
    expect(second.ticketCreated).toBe(true);
    expect(submitted()[0]).toMatchObject({ departmentId: 9, suggestedRequestReasonId: 148 });
  });

  it('a cancel ticket that also holds another request is not sent back to the tool: it files at once (Codex #564)', async () => {
    onFile('8:25 AM');
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: "Wants to cancel today's appointment and also needs a new referral.", appointment_today: true });
    expect(t.ticketCreated).toBe(true);
    expect(submitted()).toHaveLength(1);
  });

  it('no yes from the caller: nothing written, read it back first', async () => {
    onFile('8:25 AM');
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { caller_said_yes: false })).toMatchObject({ status: 'not_done', reason: 'needs_read_back' });
    expect(h.writes).toEqual([]);
  });

  it('a done cancel does not stop a different request on the same call from filing', async () => {
    onFile('8:25 AM');
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    await call(agent, 'cancel_appointment', { appointment_date: 'today', appointment_time: '8:25 AM', caller_said_yes: true });
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'general_question', request_summary: 'Wants a copy of the visit letter sent in the mail.' });
    expect(t.ticketCreated).toBe(true);
    expect(String(submitted()[0].additionalDetails)).toMatch(/DONE ON THE CALL: the agent cancelled the appointment/);
  });
});

describe('a surgery or procedure is the surgery team\'s', () => {
  it('a caller cancelling their surgery: nothing written, the ticket keeps the surgery routing', async () => {
    const { recordCallerSpeech } = await import('../services/symptomCorroboration');
    vi.setSystemTime(pacific('07:19'));
    onFile('8:25 AM');
    const { agent, callSid } = await agentFor();
    recordCallerSpeech(`call-${callSid}`, 'I need to cancel my cataract surgery next week.');
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { caller_said_yes: true })).toMatchObject({ status: 'not_done', reason: 'procedure_appointment' });
    expect(h.writes).toEqual([]);
  });

  it('an appointment whose visit type is an injection: nothing written', async () => {
    vi.setSystemTime(pacific('07:19'));
    onFile('8:25 AM');
    h.facts[0].event_name = 'Avastin Injection';
    const { agent } = await agentFor();
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'confirm_appointment', { appointment_date: 'today', appointment_time: '8:25 AM', caller_said_yes: true })).toMatchObject({ status: 'not_done', reason: 'procedure_appointment' });
    expect(h.writes).toEqual([]);
  });
});

describe('urgent symptoms keep their routing', () => {
  it('a caller who names an urgent-list symptom is not handled as a cancel; the ticket stays off the Hub', async () => {
    const { recordCallerSpeech } = await import('../services/symptomCorroboration');
    vi.setSystemTime(pacific('07:19'));
    onFile('8:25 AM');
    const { agent, callSid } = await agentFor();
    recordCallerSpeech(`call-${callSid}`, 'I need to cancel today, I suddenly lost vision in my right eye this morning.');
    await call(agent, 'lookup_schedule', ID);
    expect(await call(agent, 'cancel_appointment', { caller_said_yes: true })).toMatchObject({ status: 'not_done', reason: 'urgent_symptom' });
    expect(h.writes).toEqual([]);
    const t = await call(agent, 'create_ticket', { ...TICKET, request_category: 'cancel_appointment', request_summary: "Wants to cancel today's appointment.", appointment_today: true });
    expect(t.ticketCreated).toBe(true);
    expect(submitted()[0].departmentId).not.toBe(9);
  });
});
