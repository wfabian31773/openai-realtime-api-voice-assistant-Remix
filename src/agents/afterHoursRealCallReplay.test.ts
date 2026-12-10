/**
 * v300 — THE REAL-CALL REPLAY BEHIND THE PR's 23-DAY REGRESSION (opt-in).
 *
 * Skipped unless REAL_REPLAY_DIR names a PRIVATE folder (never in git) with:
 *   replay-input.json — Operations Hub tool_call_payloads create_ticket rows
 *     for agent_slug 'no-ivr' (category, summary, appointment_today/time,
 *     requires_callback, preferred_contact, post-op, records requester), each
 *     with the call's last lookup_schedule before it (found + appointment
 *     dates/times only). No names, dates of birth, phones or emails.
 *   floor.json — call_logs transcripts of the teardown-floor tickets.
 * Every row goes through the real create_ticket / teardown floor at the
 * call's own clock time, and REPLAY_OUT gets ids and routing only. Run it on
 * main and on the branch and diff the two outputs; delete the folder after.
 *
 * v300 rework (Wayne, 2026-12-08): a cancel or confirm row on a verified
 * record first does what the prompt now says — lookup_schedule, then the
 * on-call cancel_appointment / confirm_appointment when the agent has it —
 * and create_ticket after. The Console mirror is a fake pool built from the
 * row's own appointment dates and times, and the Eye Care scheduling service
 * a stubbed fetch that succeeds: no real write runs anywhere.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const NOT_FOUND = { patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 };
const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({ success: true, ticketNumber: 'VA-TEST', message: 'VA-TEST' })),
  byNameAndDob: vi.fn(async (): Promise<any> => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 })),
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
const idFlag = vi.hoisted(() => ({ on: false }));
vi.mock('../tools/verifiedIdentity', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, verifiedIdentityFor: (sid: string) => idFlag.on ? { firstName: 'Testa', lastName: 'Example', dateOfBirth: '01/15/1980', certain: true } : real.verifiedIdentityFor(sid) };
});
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));
const facts = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock('../services/consoleScheduleFacts', async (importOriginal) => ({ ...(await importOriginal<any>()), isConsoleScheduleConfigured: () => true }));
vi.mock('../services/patientVerification', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getConsolePool: () => ({ query: async () => ({ rows: facts.rows }) }),
}));
const PERSON = '00000000-0000-4000-8000-0000000000aa';
const stubService = () => vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
  const name = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
  const body = JSON.parse(init?.body ?? '{}');
  const reply = (result: unknown) => new Response(JSON.stringify({ tool: name, result }), { status: 200 });
  if (name === 'get_appointment_details') {
    const f = facts.rows.find((x) => x.appointment_id === body.appointmentId);
    return reply(f ? { personId: PERSON, appointmentDate: `${f.appointment_date}T00:00:00`, beginTime: f.begin_time, isCancelled: false } : { notFound: true });
  }
  if (name === 'list_cancel_reasons') return reply({ reasons: [{ id: 'r-pt', name: 'Patient Cancelled Not Rescheduled' }] });
  if (name === 'cancel_appointment') return reply({ cancelled: true });
  if (name === 'confirm_appointment') return reply({ confirmed: true });
  return new Response('not found', { status: 404 });
}));
const hhmmOf = (t: string | undefined): string | null => {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(t ?? '').trim());
  if (!m) return null;
  const hour = (Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0);
  return `${String(hour).padStart(2, '0')}${m[2]}`;
};
const { createNoIvrAgent } = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');
const floor = await import('../services/afterHoursTeardownFloor');

const DIR = process.env.REAL_REPLAY_DIR;
const rows: any[] = DIR ? JSON.parse(fs.readFileSync(`${DIR}/replay-input.json`, 'utf8')) : [];
const floors: any[] = DIR ? JSON.parse(fs.readFileSync(`${DIR}/floor.json`, 'utf8')) : [];
const out: any[] = [];
let n = 0;
beforeEach(() => { resetGateAttempts(); h.submitSimplifiedTicket.mockClear(); vi.useFakeTimers({ toFake: ['Date'] }); });
afterAll(() => { vi.useRealTimers(); if (DIR && process.env.REPLAY_OUT) fs.writeFileSync(process.env.REPLAY_OUT, JSON.stringify(out)); });

const pick = (p: any) => p ? { dept: p.departmentId ?? null, type: p.suggestedRequestTypeId ?? null, reason: p.suggestedRequestReasonId ?? null, pri: p.priority ?? null, urgent: p.suggestedUrgent === true, sameDay: /SAME-DAY:/.test(String(p.additionalDetails ?? '')), doneNote: /DONE ON THE CALL:/.test(String(p.additionalDetails ?? '')) } : null;

describe.skipIf(!DIR)('real-call replay (REAL_REPLAY_DIR)', () => {
  it('create_ticket rows', async () => {
    for (const r of rows) {
      vi.setSystemTime(new Date(r.at));
      process.env.EYECARE_AGENT_API_KEY = 'replay-only';
      stubService();
      facts.rows = (r.record ?? []).map((a: any, k: number) => ({
        appointment_id: `00000000-0000-4000-8000-${String(k + 1).padStart(12, '0')}`, person_id: PERSON,
        appointment_date: a.isoDate, begin_time: hhmmOf(a.startTime), is_cancelled: false, is_rescheduled: false, is_kept: false,
        event_name: a.appointmentType ?? null,
      }));
      h.byNameAndDob.mockReset();
      h.byNameAndDob.mockResolvedValue(r.record ? {
        ...NOT_FOUND, patientFound: true, matchedBy: 'name_and_dob', identity: { unique: true, candidateCount: 1, candidates: [] },
        patientData: { firstName: 'Testa', lastName: 'Example', dateOfBirth: '1980-01-15', personId: PERSON },
        upcomingAppointments: r.record.map((a: any) => ({ ...a, date: a.isoDate, location: 'Example', provider: 'Example Provider, OD', status: 'Scheduled' })),
        totalAppointmentsFound: r.record.length,
      } : NOT_FOUND);
      const callSid = `CA${(++n).toString(16).padStart(32, '0')}`;
      const agent: any = await createNoIvrAgent(vi.fn(async () => {}), { callId: `call-${callSid}`, callSid, callerPhone: '5550100123' } as any);
      const t = agent.tools.find((x: any) => x.name === 'create_ticket');
      const args: any = { first_name: 'Testa', last_name: 'Example', date_of_birth: 'January 15, 1980', callback_number: '5550100123',
        request_category: r.cat, request_summary: r.summary ?? '' };
      if (r.pc) args.preferred_contact = r.pc;
      if (r.rc !== null && r.rc !== undefined) args.requires_callback = r.rc;
      if (r.today !== null && r.today !== undefined) args.appointment_today = r.today;
      if (r.time) args.appointment_time = r.time;
      if (r.postop !== null && r.postop !== undefined) args.post_op_prescription = r.postop;
      if (r.qfa !== null && r.qfa !== undefined) args.question_fully_answered = r.qfa;
      if (r.recreq) args.records_requester = r.recreq;
      // v300: what the prompt now says for a cancel or confirm — verify, then
      // do it on the call when this build has the tool, then create_ticket.
      const verb = r.cat === 'cancel_appointment' ? 'cancel' : r.cat === 'confirm_appointment' ? 'confirm' : null;
      let live: any = null;
      if (verb && r.record) {
        await agent.tools.find((x: any) => x.name === 'lookup_schedule')
          .invoke({}, JSON.stringify({ first_name: 'Testa', last_name: 'Example', date_of_birth: 'January 15, 1980' }));
        const lt = agent.tools.find((x: any) => x.name === `${verb}_appointment`);
        if (lt) {
          const days = [...new Set((r.record as any[]).map((a) => a.isoDate))];
          // The agent reads the appointment back from lookup_schedule and passes
          // its isoDate: the only day on the record, else today's when the call
          // was about today, else the words the caller used.
          const todayIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(r.at));
          const day = days.length === 1 ? days[0] : r.today === true && days.includes(todayIso) ? todayIso : r.time || undefined;
          const raw = await lt.invoke({}, JSON.stringify({ ...(day ? { appointment_date: day } : {}), ...(r.time ? { appointment_time: r.time } : {}), caller_said_yes: true }));
          let lr = typeof raw === 'string' ? JSON.parse(raw) : raw;
          const liveFirst = { status: lr.status ?? null, reason: lr.reason ?? null };
          // The model follows the instruction: reads the visit back, and on the caller's yes calls again with both.
          const back = /appointment_date "([^"]+)", appointment_time "([^"]+)"/.exec(String(lr.agent_instruction ?? ''));
          if (lr.reason === 'time_unclear' && back) {
            const raw2 = await lt.invoke({}, JSON.stringify({ appointment_date: back[1], appointment_time: back[2], caller_said_yes: true }));
            lr = typeof raw2 === 'string' ? JSON.parse(raw2) : raw2;
          }
          live = { status: lr.status ?? null, reason: lr.reason ?? null, first: liveFirst };
        }
      }
      let res: any;
      h.submitSimplifiedTicket.mockClear();
      try { const raw = await t.invoke({}, JSON.stringify(args)); res = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { res = { error: String(e).slice(0, 80) }; }
      const sent = h.submitSimplifiedTicket.mock.calls.map((c) => c[0]);
      const msg = String(res?.message ?? '');
      out.push({ kind: 'ct', i: r.i, sid: r.sid, ticket: r.ticket, cat: r.cat, filed: sent.length > 0, ...pick(sent[sent.length - 1]),
        ticketCreated: res?.ticketCreated ?? null, disposition: res?.disposition ?? null, live,
        verified: Boolean(r.record), upcoming: r.record ? r.record.length : null, today: r.today ?? null,
        saysLogged: /\blogged\b/i.test(msg) && !/not\b[^.]*\blogged/i.test(msg) });
    }
    expect(out.length).toBe(rows.length);
  }, 600000);

  it('floor rows', async () => {
    idFlag.on = true;
    for (const f of floors) {
      vi.setSystemTime(new Date(f.start + 'Z'));
      const callSid = `CA${(++n).toString(16).padStart(32, '0')}`;
      const callId = `floor-${callSid}`;
      h.submitSimplifiedTicket.mockClear();
      floor.registerAfterHoursFloor({ callId, callSid, callerPhone: '+12025550100', dialedNumber: '+12025550199' } as any, 'no-ivr');
      await floor.sweepAfterHoursUnfiledCall(callId, {
        transcript: f.transcript,
        askName: async () => ({ firstName: 'Testa', lastName: 'Example' }),
        askRequest: async () => null,
      } as any);
      const sent = h.submitSimplifiedTicket.mock.calls.map((c) => c[0]);
      out.push({ kind: 'floor', sid: f.sid, ticket: f.ticket, filed: sent.length > 0, ...pick(sent[sent.length - 1]) });
    }
  }, 600000);
});
