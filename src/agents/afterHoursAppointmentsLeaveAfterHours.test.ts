/**
 * v298 — A CANCEL, CONFIRM OR RESCHEDULE ON THE AFTER-HOURS LINE NO LONGER
 * STAYS IN AFTER HOURS.
 *
 * Support Desk audit, 2026-12-08: the after-hours line filed cancels, confirms
 * and reschedules of an appointment TODAY to After Hours (department 8) and
 * they stayed there — VA-94996, VA-94999, VA-95010 and seven more that
 * morning, every one carrying the "SAME-DAY ... Routed to After Hours" note,
 * type 68, no HVA pair.
 *
 * Root cause: `routeAfterHoursTicket` checks the 2026-10-02 same-day ruling
 * ("same day tickets are worked in the after hours department") BEFORE the
 * v202 HVA scheduling route, and the line runs 5 PM–8 AM, so every call from
 * midnight to 8 AM (and weekend days) about today's visit took the same-day
 * branch. The master routing table (ticketing-app #478, merged 5a346b6)
 * supersedes that ruling for these requests:
 *   - R-037: after hours changes nothing; only urgent goes to After Hours.
 *   - R-005: a reschedule files to the HVA Hub, type 32, reason 147.
 *   - R-030: a cancel or confirm is done live and is not filed (DF-04/DF-05);
 *     only when the live action did not happen does it file, HVA type 32,
 *     reason 148 / 149. This line has no live cancel or confirm tool, so a
 *     cancel files to the Hub. A confirm whose appointment the CONFIRMED
 *     record already holds is answered on the call (DF-05 read-back): no
 *     ticket, and the agent is told not to say it was "logged".
 * Urgent stays in After Hours (#556/#557): a request the after-hours taxonomy
 * reads as urgent, or one that names a symptom on the signed-off urgent list,
 * keeps today's routing. A named operation keeps the surgery-date exception.
 *
 * The replay below drives the real `create_ticket` with the redacted Dec 8
 * calls (fixtures/afterHoursAppointmentReplayDec8.ts) at each call's own
 * Pacific clock time, with a confirmed record holding the appointment today.
 * With REPLAY_OUT set it writes each outcome (ids and routing only) to that
 * path, which is how the PR's before/after table was produced against main.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import { DEC8_AFTER_HOURS_APPOINTMENT_CALLS, REPLAY_DAY } from './fixtures/afterHoursAppointmentReplayDec8';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const NOT_FOUND = { patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 };

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({
    success: true,
    ticketNumber: 'VA-TEST',
    message: 'VA-TEST',
  })),
  byNameAndDob: vi.fn(async (): Promise<any> => ({
    patientFound: false,
    upcomingAppointments: [],
    pastAppointments: [],
    totalAppointmentsFound: 0,
  })),
}));

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: { updateCallLog: async () => undefined } }));
vi.mock('../services/syncAgentService', () => ({
  SyncAgentService: {
    submitSimplifiedTicket: (p: Record<string, unknown>) => h.submitSimplifiedTicket(p),
    checkOpenTickets: async () => [],
    // The production default: a confirmation needs no callback.
    requiresCallback: (category: string) => category !== 'confirm_appointment',
  },
}));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: {
    lookupByPhone: async () => NOT_FOUND,
    lookupByNameAndDOB: () => h.byNameAndDob(),
    formatContextForAgent: () => '',
  },
}));
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));

const { createNoIvrAgent } = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');

async function call(agent: any, name: string, args: Record<string, unknown>) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

let n = 0;
const freshSid = () => `CA${(0x95000 + ++n).toString(16).padStart(32, '0')}`;
async function agentFor() {
  const callSid = freshSid();
  const agent = await createNoIvrAgent(vi.fn(async () => {}), {
    callId: `call-${callSid}`,
    callSid,
    callerPhone: '5550100123',
  } as any);
  return { agent, callSid };
}

const TICKET = {
  first_name: 'Testa',
  last_name: 'Example',
  date_of_birth: 'January 15, 1980',
  callback_number: '5550100123',
  preferred_contact: 'phone',
};

/** Pacific HH:MM on the synthetic day -> the UTC instant (PDT, UTC-7, in October). */
const pacific = (hhmm: string) => new Date(`${REPLAY_DAY}T${hhmm}:00-07:00`);

const confirmedRecord = (startTime: string) => ({
  ...NOT_FOUND,
  patientFound: true,
  matchedBy: 'name_and_dob',
  identity: { unique: true, candidateCount: 1, candidates: [] },
  upcomingAppointments: [{
    date: 'Tuesday, October 6, 2026', isoDate: REPLAY_DAY, dayOfWeek: 'Tuesday', timeOfDay: 'morning',
    startTime, location: 'Example', provider: 'Example Provider, OD', status: 'Scheduled',
  }],
  totalAppointmentsFound: 1,
});

const submitted = () => h.submitSimplifiedTicket.mock.calls.map((c) => c[0] as Record<string, any>);
const lastSent = () => { const s = submitted(); return s[s.length - 1]; };

interface Outcome {
  ticket: string;
  filed: boolean;
  departmentId: number | null;
  requestTypeId: number | null;
  requestReasonId: number | null;
  priority: string | null;
  route: string | null;
  saysLogged: boolean;
}
const outcomes: Outcome[] = [];

async function replay(fx: (typeof DEC8_AFTER_HOURS_APPOINTMENT_CALLS)[number]) {
  vi.setSystemTime(pacific(fx.pacificTime));
  h.byNameAndDob.mockResolvedValue(confirmedRecord(fx.recordStartTime));
  const { agent } = await agentFor();
  const { preferred_contact: _pc, ...base } = TICKET;
  const r = await call(agent, 'create_ticket', {
    ...base,
    // The call's own contact and callback fields, as the model sent them.
    ...(fx.preferredContact ? { preferred_contact: fx.preferredContact } : {}),
    ...(fx.requiresCallback !== undefined ? { requires_callback: fx.requiresCallback } : {}),
    request_category: fx.category,
    request_summary: fx.summary,
    appointment_today: fx.appointmentToday,
    ...(fx.appointmentTime ? { appointment_time: fx.appointmentTime } : {}),
  });
  const sent = submitted();
  const p = sent[sent.length - 1];
  const details = String(p?.additionalDetails ?? '');
  const o: Outcome = {
    ticket: fx.ticket,
    filed: sent.length > 0,
    departmentId: p?.departmentId ?? null,
    requestTypeId: p?.suggestedRequestTypeId ?? null,
    requestReasonId: p?.suggestedRequestReasonId ?? null,
    priority: p?.priority ?? null,
    route: /SAME-DAY:/.test(details) ? 'same_day' : /SCHEDULING:/.test(details) ? 'scheduling' : sent.length ? 'default' : 'not_filed',
    saysLogged: /\blogged\b/i.test(String(r.message ?? '')) && !/not\b[^.]*\blogged/i.test(String(r.message ?? '')),
  };
  outcomes.push(o);
  return { r, o, p };
}

beforeEach(() => {
  resetGateAttempts();
  h.submitSimplifiedTicket.mockClear();
  h.byNameAndDob.mockReset();
  h.byNameAndDob.mockResolvedValue(NOT_FOUND);
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  if (process.env.REPLAY_OUT) fs.writeFileSync(process.env.REPLAY_OUT, JSON.stringify(outcomes, null, 2));
});

const REASON = { reschedule_appointment: 147, cancel_appointment: 148, confirm_appointment: 149 } as const;

describe('the Dec 8 replay: today\'s cancels and reschedules file to the HVA Hub, type 32', () => {
  for (const fx of DEC8_AFTER_HOURS_APPOINTMENT_CALLS.filter((f) => f.category !== 'confirm_appointment')) {
    it(`${fx.ticket} (${fx.category}, ${fx.pacificTime} PT) files to department 9, type 32 / ${REASON[fx.category]}`, async () => {
      const { r, o, p } = await replay(fx);
      expect(r.success).toBe(true);
      expect(r.ticketCreated).toBe(true);
      expect(o.departmentId).toBe(9);
      expect(o.requestTypeId).toBe(32);
      expect(o.requestReasonId).toBe(REASON[fx.category]);
      expect(o.route).toBe('scheduling');
      expect(p.suggestedUrgent).not.toBe(true);
    });
  }
});

describe('the Dec 8 replay: VA-94996, a confirm of today\'s visit', () => {
  const fx = DEC8_AFTER_HOURS_APPOINTMENT_CALLS.find((f) => f.ticket === 'VA-94996')!;
  it('as sent (the model asked for a callback) it files to the HVA Hub, 32/149 (R-030 fallback), not After Hours', async () => {
    expect(fx.requiresCallback).toBe(true);
    const { r, o, p } = await replay(fx);
    expect(r).toMatchObject({ success: true, ticketCreated: true });
    expect(o).toMatchObject({ filed: true, departmentId: 9, requestTypeId: 32, requestReasonId: 149, route: 'scheduling' });
    expect(p.suggestedUrgent).not.toBe(true);
  });
  it('with no callback owed it files nothing and reads the appointment back, never "logged" (R-030 DF-05)', async () => {
    const { r, o } = await replay({ ...fx, requiresCallback: false });
    expect(o.filed).toBe(false);
    expect(r).toMatchObject({ success: true, ticketCreated: false, callbackRequired: false });
    expect(String(r.message)).toContain('1:10 PM');
    expect(String(r.message)).toMatch(/do not say/i);
    expect(String(r.message)).toMatch(/logged/i); // named only to forbid it
    expect(o.saysLogged).toBe(false);
  });
});

describe('a listed symptom the caller said, left out of the summary (Codex P1 round 10 on #564)', () => {
  it('keeps the confirm off the no-ticket path and off the Hub', async () => {
    const { recordCallerSpeech } = await import('../services/symptomCorroboration');
    const fx = DEC8_AFTER_HOURS_APPOINTMENT_CALLS.find((f) => f.ticket === 'VA-94996')!;
    vi.setSystemTime(pacific(fx.pacificTime));
    h.byNameAndDob.mockResolvedValue(confirmedRecord(fx.recordStartTime));
    const { agent, callSid } = await agentFor();
    recordCallerSpeech(`call-${callSid}`, 'I am confirming today, and I suddenly lost vision in my right eye this morning.');
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment', request_summary: fx.summary,
      appointment_today: true, appointment_time: fx.appointmentTime, requires_callback: false,
    });
    expect(r.ticketCreated).toBe(true);
    expect(lastSent().departmentId).not.toBe(9);
  });
});

describe('the answered confirm is a disposition the teardown floor honours, once per call', () => {
  it('the result reads as answered without a ticket (no NEEDS REVIEW floor ticket)', async () => {
    const { answeredWithoutTicket } = await import('../services/answeredCallDisposition');
    vi.setSystemTime(pacific('07:14'));
    h.byNameAndDob.mockResolvedValue(confirmedRecord('1:10 PM'));
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Patient confirms her appointment today at 1:10 PM.', appointment_today: true, appointment_time: '1:10 PM',
    });
    expect(r.ticketCreated).toBe(false);
    expect(answeredWithoutTicket({ events: [{ tool: 'create_ticket', outcome: r }] })).toBe(true);
  });

  it('a second confirm on the same call files to the Hub instead of answering again', async () => {
    vi.setSystemTime(pacific('07:14'));
    h.byNameAndDob.mockResolvedValue(confirmedRecord('1:10 PM'));
    const { agent } = await agentFor();
    const args = {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Patient confirms her appointment today at 1:10 PM.', appointment_today: true, appointment_time: '1:10 PM',
    };
    const first = await call(agent, 'create_ticket', args);
    expect(first.ticketCreated).toBe(false);
    const second = await call(agent, 'create_ticket', args);
    expect(second.ticketCreated).toBe(true);
    const p = lastSent();
    expect(p.departmentId).toBe(9);
    expect(p.suggestedRequestReasonId).toBe(149);
  });
});

describe('controls', () => {
  beforeEach(() => vi.setSystemTime(pacific('07:15')));

  it('a confirm with no confirmed record files to the HVA Hub, type 32 / 149 (R-030: nothing confirmed live)', async () => {
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Wants to confirm the appointment this morning', appointment_today: true,
    });
    expect(r.ticketCreated).toBe(true);
    const p = lastSent();
    expect(p.departmentId).toBe(9);
    expect(p.suggestedRequestTypeId).toBe(32);
    expect(p.suggestedRequestReasonId).toBe(149);
  });

  it('a confirm whose stated time differs from the record files (a person about to miss a visit), never answered', async () => {
    h.byNameAndDob.mockResolvedValue(confirmedRecord('1:10 PM'));
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Patient confirms her appointment today.', appointment_time: '3:30 PM today', appointment_today: true,
    });
    expect(r.ticketCreated).toBe(true);
    expect(submitted()).toHaveLength(1);
  });

  it('a confirm where the caller asked to be called back files', async () => {
    h.byNameAndDob.mockResolvedValue(confirmedRecord('1:10 PM'));
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Patient confirms her appointment today at 1:10 PM and asks for a call back about parking.',
      appointment_today: true, requires_callback: true,
    });
    expect(r.ticketCreated).toBe(true);
    expect(lastSent().departmentId).toBe(9);
  });

  it('a cancel that names an urgent-list symptom stays in After Hours (#556/#557), never the Hub', async () => {
    h.byNameAndDob.mockResolvedValue(confirmedRecord('9:30 AM'));
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'cancel_appointment',
      request_summary: "Patient wants to cancel today's 9:30 AM appointment because she has sudden vision loss in her right eye since last night.",
      appointment_today: true,
    });
    const p = lastSent();
    expect(p.departmentId).not.toBe(9);
  });

  it('a confirm that names an urgent-list symptom is never answered without a ticket', async () => {
    h.byNameAndDob.mockResolvedValue(confirmedRecord('1:10 PM'));
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Patient confirms today\'s 1:10 PM appointment and reports severe eye pain since this morning.',
      appointment_today: true,
    });
    expect(r.ticketCreated).toBe(true);
    expect(lastSent().departmentId).not.toBe(9);
  });

  it('a confirm that also asks about a bill files to Billing, never answered (Codex P2 on #564)', async () => {
    h.byNameAndDob.mockResolvedValue(confirmedRecord('1:10 PM'));
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Patient confirms her appointment today at 1:10 PM and has a question about a charge on her last statement.',
      appointment_today: true,
    });
    expect(r.ticketCreated).toBe(true);
    expect(lastSent().departmentId).toBe(4);
  });

  it('a confirm of another day than the record\'s visit files (Codex P1 on #564)', async () => {
    h.byNameAndDob.mockResolvedValue(confirmedRecord('1:10 PM'));
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'confirm_appointment',
      request_summary: 'Patient wants to confirm her appointment on Friday.',
    });
    expect(r.ticketCreated).toBe(true);
    expect(lastSent().suggestedRequestReasonId).toBe(149);
  });

  it('running late for today is still a same-day After Hours ticket (not a cancel, confirm or reschedule)', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'appointment_request',
      request_summary: 'Patient is running late for the appointment this morning.', appointment_today: true,
    });
    expect(lastSent().departmentId).toBe(8);
  });

  it('rescheduling a surgery today keeps the surgery-date exception (not the Hub)', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET, request_category: 'reschedule_appointment',
      request_summary: 'Needs to reschedule her cataract surgery set for this morning', appointment_today: true,
    });
    expect(lastSent().departmentId).not.toBe(9);
  });
});
