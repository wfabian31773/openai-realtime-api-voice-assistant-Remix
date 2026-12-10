/**
 * v313 — AN APPOINTMENT READ OUT ON THE CALL, AND NOTHING LEFT, FILES NOTHING.
 *
 * Wayne, 2026-12-10: "when the agent read the appointment, the caller was
 * satisfied and nothing is left to do, don't file." Support Desk sees it on
 * the optical, records and surgery lines. These are the teardown sweep's
 * cases where the agent HAD written a request down (a classify or filing
 * tool carried it), so the v290 / VA-96102 skip, which runs only when nothing
 * was written, never looked:
 *   - VA-95375 (CA6ccb908afec98f05d894ef423165aec4, optical): a confirmation,
 *     read out and accepted. On the call the agent filed it itself; now the
 *     filing tool declines (src/tools/aHeldAppointmentIsAnsweredNotFiled.test.ts)
 *     and the sweep must not file it in the tool's place.
 *   - VA-79561 (CA84d32a162e04b801a415c0c42f43aa80, records): the filing tool
 *     could not file, the agent gave the caller the office's number, and the
 *     caller said he would call it. Wayne resolved it as handled on the call.
 * The reader must say answered as well, so a caller who wanted more files.
 * The SIDs and ticket numbers are real; every word below is synthetic.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
});
vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../config/surgeryIntakeRules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/surgeryIntakeRules')>()),
  SWEEP_FILES_WITHOUT_DOB: {},
}));

import { resetStatedNames } from '../tools/statedName';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from '../tools/verifiedIdentity';
import { resetDraftedRequests, noteDraftedRequestFromArgs } from '../tools/draftedRequest';
import { runRequestSweep, SWEEP_FILES_WITHOUT_A_REQUEST_ENV, type SweepFiler, type NumberLookup } from './sweepRunner';
import { REQUEST_INSTRUCTIONS, type RequestAsker } from './requestFromTheRecording';
import type { VoiceCallRecord } from './mediaStreamBridge';

type Lane = 'optical' | 'surgery' | 'records' | 'tech';
const FILE_TOOL: Record<Lane, string> = {
  optical: 'file_optical_ticket', surgery: 'file_surgery_ticket', records: 'file_records_ticket', tech: 'file_tech_ticket',
};

function record(callSid: string, slug: Lane, lines: string[], events: VoiceCallRecord['toolEvents']): VoiceCallRecord {
  return {
    callSid, streamSid: 'MZ0000000000000000000000000000000', slug,
    callerPhone: '+15555550100', dialedNumber: '+15555550199', outcome: 'caller_hangup',
    transcript: ['AGENT: Thank you for calling Azul Vision. How can I help you today?', ...lines].join('\n'),
    toolEvents: [{ name: 'lookup_patient', ok: true, succeeded: true, atMs: 10_000 }, ...events],
    agentTurns: 3, interruptions: 0, startedAtMs: 1_000, endedAtMs: 61_000,
  } as VoiceCallRecord;
}
function filer(): SweepFiler & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  const fn = (async (ticket: unknown) => {
    calls.push(ticket as Record<string, unknown>);
    return { success: true, ticketNumber: 'VA-SWEEP-1' };
  }) as SweepFiler & { calls: Record<string, unknown>[] };
  fn.calls = calls;
  return fn;
}
const noName = async () => null;
const onePerson: NumberLookup = async () => ({ firstName: 'Testa', lastName: 'Lake' });
const answers = (a: { request: string | null; answeredOnTheCall?: unknown }): RequestAsker =>
  async () => a as { request: string | null; answeredOnTheCall?: boolean };

const HELD_DATE = '2026-12-08';
function identify(sid: string, date = HELD_DATE) {
  rememberVerifiedIdentity(sid, {
    firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
    nextAppointment: { date, location: 'Sampleton', provider: 'Dr Sample' },
  });
}
async function sweep(sid: string, lane: Lane, lines: string[], written: string | undefined, ask: RequestAsker,
  events: VoiceCallRecord['toolEvents'] = [{ name: FILE_TOOL[lane], ok: true, succeeded: false, atMs: 30_000 }]) {
  if (written) noteDraftedRequestFromArgs(FILE_TOOL[lane], { call_sid: sid, request_description: written });
  const f = filer();
  const out = await runRequestSweep(record(sid, lane, lines, events), f, noName, onePerson, ask);
  return { out, f };
}

const SID_95375 = 'CA6ccb908afec98f05d894ef423165aec4';
const SID_79561 = 'CA84d32a162e04b801a415c0c42f43aa80';
const CONFIRM_WRITTEN = 'Patient wants to confirm her appointment on December 8th at 3 PM with Dr Sample at the Sampleton office.';
const CONFIRM_CALL = [
  'CALLER: Hi, I need to confirm my appointment.',
  'AGENT: I see you have an appointment on December eighth at three PM with Dr Sample at our Sampleton office. Is that the one?',
  'CALLER: Yes.',
  'AGENT: Good. Is there anything else I can help you with?',
  "CALLER: It's fine.",
  'AGENT: Take care. Bye now.',
];
const OFFICE_CALL = [
  'CALLER: I just had surgery and want to know if I have a follow-up visit tomorrow.',
  "AGENT: Let me get this logged for you, one moment.",
  "AGENT: I'm not able to finish filing it from here. The Sampleton office number is five five five, five five five, zero one zero zero, and they can check your follow-up directly.",
  'CALLER: Okay, you want me to call them?',
  'AGENT: Yes, please. They will have your chart right there.',
  "CALLER: Oh, okay. Let me give 'em a call.",
  'AGENT: Sounds good. Bye now.',
];

beforeEach(() => {
  resetVerifiedIdentities();
  resetStatedNames();
  resetDraftedRequests();
  delete process.env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-08T20:00:00Z'));
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('VA-95375 shape: a written confirmation, read out and accepted, files nothing', () => {
  it.each(['optical', 'surgery', 'records'] as const)('%s: not filed', async (lane) => {
    identify(SID_95375);
    const { out, f } = await sweep(SID_95375, lane, CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an upcoming appointment.', answeredOnTheCall: true }));
    expect(out).toEqual({ filed: false, reason: 'answered-on-the-call' });
    expect(f.calls).toHaveLength(0);
  });

  it('an urgent symptom only the reader heard files it urgent, with the reader\'s words (Codex P1 on #580, 2b8bfa8)', async () => {
    identify(SID_95375);
    const { out, f } = await sweep(SID_95375, 'optical', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment; reports sudden loss of vision in one eye.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].priority).toBe('urgent');
    expect(String(f.calls[0].description)).toContain('sudden loss of vision');
  });

  it('on the records line a symptom beside a records ask still files urgent (Codex P1 on #580, c18e439)', async () => {
    identify(SID_95375);
    const { out, f } = await sweep(SID_95375, 'records', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Needs a copy of her chart and reports sudden loss of vision in one eye.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].priority).toBe('urgent');
  });

  it('a records ask only the reader heard files it, answered or not (Codex P2 on #580, 2b8bfa8)', async () => {
    identify(SID_95375);
    const { out, f } = await sweep(SID_95375, 'optical', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment and a copy of her chart sent to another office.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(String(f.calls[0].description)).toContain('copy of her chart');
  });

  it('an urgent symptom the written request left out files it, answered or not (Codex P1 on #580)', async () => {
    identify(SID_95375);
    const lines = [...CONFIRM_CALL.slice(0, 3),
      'CALLER: It is two days after my injection and my eyes are too irritated to open.', ...CONFIRM_CALL.slice(3)];
    const { out, f } = await sweep(SID_95375, 'optical', lines, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment; eyes too irritated to open after an injection.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].priority).toBe('urgent');
  });

  it('the reader saying the caller wanted more files it', async () => {
    identify(SID_95375);
    const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an upcoming appointment.', answeredOnTheCall: false }));
    expect(out.filed).toBe(true);
  });

  it('a reader that is unsure (not a literal true) files it', async () => {
    identify(SID_95375);
    const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an upcoming appointment.', answeredOnTheCall: 'true' }));
    expect(out.filed).toBe(true);
  });

  it.each([
    ['another ask beside it', 'Patient wants to confirm her appointment on December 8th and also needs a refill.'],
    ['a change to it', 'Patient wants to confirm and then reschedule her appointment on December 8th.'],
    ['a date the schedule does not hold', 'Patient wants to confirm her appointment on December 20th at 3 PM.'],
    ['a surgery not yet scheduled', 'Patient wants to know when they are going to schedule the surgery.'],
  ])('%s files', async (_label, written) => {
    identify(SID_95375);
    const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, written,
      answers({ request: 'Wants to confirm an appointment.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });

  it('the tool declined but the call ended before the agent read the visit: the sweep files it (Codex P2 on #580)', async () => {
    identify(SID_95375);
    const lines = ['CALLER: Hi, I need to confirm my appointment on December 8th.', 'AGENT: One moment while I check.'];
    const { out } = await sweep(SID_95375, 'optical', lines, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment.', answeredOnTheCall: false }));
    expect(out.filed).toBe(true);
  });

  it('files when the agent never said the date out loud', async () => {
    identify(SID_95375);
    const lines = ['CALLER: Hi, I need to confirm my appointment.', 'AGENT: Let me get this logged for you.', 'CALLER: Thanks.'];
    const { out } = await sweep(SID_95375, 'optical', lines, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });

  it('files when the date was said only in a line the caller may not have heard', async () => {
    identify(SID_95375);
    const lines = CONFIRM_CALL.map((l, i) => (i === 1 ? `${l} [interrupted]` : l));
    const { out } = await sweep(SID_95375, 'optical', lines, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });

  it('files when nobody was identified for certain (no schedule to read)', async () => {
    rememberVerifiedIdentity(SID_95375, { firstName: 'Testa', lastName: 'Lake', certain: false,
      nextAppointment: { date: HELD_DATE, location: 'Sampleton' } });
    const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });

  it('the tech line is not changed by this rule', async () => {
    identify(SID_95375);
    const { out } = await sweep(SID_95375, 'tech', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });

  it('the lever puts the old rule back', async () => {
    process.env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV] = '1';
    identify(SID_95375);
    const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Wants to confirm an appointment.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });

  it('a records ask on the records line always files', async () => {
    identify(SID_95375);
    const { out } = await sweep(SID_95375, 'records', CONFIRM_CALL,
      'Patient wants a copy of her medical records from the December 8th visit.',
      answers({ request: 'Wants a copy of medical records.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });
});

describe('VA-79561 shape: the tool could not file, the caller will call the office', () => {
  const failed = [1, 2, 3].map(() => ({ name: 'file_surgery_ticket', ok: true, succeeded: false, atMs: 30_000 }));
  const WRITTEN = 'Patient wants to know whether a follow-up visit is set for tomorrow.';

  it('not filed when the reader agrees nothing is left', async () => {
    identify(SID_79561);
    const { out, f } = await sweep(SID_79561, 'records', OFFICE_CALL, WRITTEN,
      answers({ request: 'Asking whether a follow-up visit is booked.', answeredOnTheCall: true }), failed);
    expect(out).toEqual({ filed: false, reason: 'answered-on-the-call' });
    expect(f.calls).toHaveLength(0);
  });

  it.each(['records'] as const)('%s: nothing written down (as on VA-79561) is not filed either', async (lane) => {
    identify(SID_79561);
    const events = [1, 2].map(() => ({ name: FILE_TOOL[lane], ok: true, succeeded: false, atMs: 30_000, requestReasonId: 535 }));
    const { out, f } = await sweep(SID_79561, lane, OFFICE_CALL, undefined,
      answers({ request: 'Asking whether a follow-up visit is set.', answeredOnTheCall: true }), events);
    expect(out).toEqual({ filed: false, reason: 'answered-on-the-call' });
    expect(f.calls).toHaveLength(0);
  });

  it('nothing written down, and the reader says something is left: files', async () => {
    identify(SID_79561);
    const { out } = await sweep(SID_79561, 'records', OFFICE_CALL, undefined,
      answers({ request: 'Asking whether a follow-up visit is set.', answeredOnTheCall: false }), failed);
    expect(out.filed).toBe(true);
  });

  it('files when the reader says something is left', async () => {
    identify(SID_79561);
    const { out } = await sweep(SID_79561, 'records', OFFICE_CALL, WRITTEN,
      answers({ request: 'Asking whether a follow-up visit is booked.', answeredOnTheCall: false }), failed);
    expect(out.filed).toBe(true);
  });

  it('files when the caller never said they would call', async () => {
    identify(SID_79561);
    const lines = OFFICE_CALL.slice(0, 5).concat(['CALLER: No, I want someone to call me back.']);
    const { out } = await sweep(SID_79561, 'records', lines, WRITTEN,
      answers({ request: 'Asking whether a follow-up visit is booked.', answeredOnTheCall: true }), failed);
    expect(out.filed).toBe(true);
  });

  it('a cancellation the caller will finish later still files (VA-95022 shape)', async () => {
    identify(SID_79561);
    const { out } = await sweep(SID_79561, 'optical', OFFICE_CALL, 'Caller wants to cancel an upcoming appointment for a neighbor.',
      answers({ request: 'Wants to cancel an appointment.', answeredOnTheCall: true }), failed);
    expect(out.filed).toBe(true);
  });

  it('an office number the caller may not have heard does not count', async () => {
    identify(SID_79561);
    const lines = OFFICE_CALL.map((l, i) => (i === 2 ? `${l} [interrupted]` : l));
    const { out } = await sweep(SID_79561, 'records', lines, WRITTEN,
      answers({ request: 'Asking whether a follow-up visit is booked.', answeredOnTheCall: true }), failed);
    expect(out.filed).toBe(true);
  });

  it('a request written only by a classify tool (no filing attempt) still files', async () => {
    identify(SID_79561);
    const { out } = await sweep(SID_79561, 'optical', OFFICE_CALL, WRITTEN,
      answers({ request: 'Asking whether a follow-up visit is set.', answeredOnTheCall: true }),
      [{ name: 'classify_optical_request', ok: true, succeeded: true, atMs: 30_000 }]);
    expect(out.filed).toBe(true);
  });

  it('a report the caller still needs files, whoever will call whom', async () => {
    identify(SID_79561);
    const { out } = await sweep(SID_79561, 'surgery', OFFICE_CALL, 'Patient needs the surgery report from the last visit.',
      answers({ request: 'Needs a surgery report.', answeredOnTheCall: true }), failed);
    expect(out.filed).toBe(true);
  });

  it('the reader is told this case counts as answered', () => {
    expect(REQUEST_INSTRUCTIONS).toMatch(/gave the caller the office's own number, and the caller said they would call that office themselves/);
  });
});

describe("Wayne's decisions on #580 (2026-12-10)", () => {
  beforeEach(() => {
    resetVerifiedIdentities();
    resetStatedNames();
    resetDraftedRequests();
    delete process.env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV];
  });

  it.each(['optical', 'surgery', 'tech'] as const)('the office hand-off skip is the records line\'s only: %s files', async (lane) => {
    identify(SID_79561);
    const events = [1, 2].map(() => ({ name: FILE_TOOL[lane], ok: true, succeeded: false, atMs: 30_000, requestReasonId: 535 }));
    const { out } = await sweep(SID_79561, lane, OFFICE_CALL, undefined,
      answers({ request: 'Asking whether a follow-up visit is set.', answeredOnTheCall: true }), events);
    expect(out.filed).toBe(true);
  });

  it.each(['optical', 'surgery'] as const)('written down, the hand-off skip does not run on %s either', async (lane) => {
    identify(SID_79561);
    const events = [1, 2].map(() => ({ name: FILE_TOOL[lane], ok: true, succeeded: false, atMs: 30_000 }));
    const { out } = await sweep(SID_79561, lane, OFFICE_CALL, 'Patient wants to know whether a follow-up visit is set for tomorrow.',
      answers({ request: 'Asking whether a follow-up visit is booked.', answeredOnTheCall: true }), events);
    expect(out.filed).toBe(true);
  });

  it('records line: a symptom beside a records ask in the caller\'s words files urgent', async () => {
    identify(SID_79561);
    const lines = ['CALLER: I need a copy of my records because I suddenly have a curtain over my vision.', 'AGENT: One moment.'];
    const { out, f } = await sweep(SID_79561, 'records', lines, 'Wants a copy of her records.',
      answers({ request: 'Wants a copy of her records.', answeredOnTheCall: false }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].priority).toBe('urgent');
  });

  it('records line: a condition the records only name is not urgent', async () => {
    identify(SID_79561);
    const lines = ['CALLER: I need my records for my retinal detachment repair sent to my new doctor.', 'AGENT: One moment.'];
    const { out, f } = await sweep(SID_79561, 'records', lines, 'Wants records for a past retinal detachment repair sent to a new doctor.',
      answers({ request: 'Wants records sent to a new doctor.', answeredOnTheCall: false }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].priority).not.toBe('urgent');
    expect(f.calls[0].departmentId).toBe(16);
  });

  it('records line: the reader alone, one clause with a records ask and a symptom, files urgent (Codex P1 on #580, 32d791b)', async () => {
    identify(SID_95375);
    const { out, f } = await sweep(SID_95375, 'records', CONFIRM_CALL, CONFIRM_WRITTEN,
      answers({ request: 'Patient wants a copy of her medical records because she suddenly has a curtain over her vision.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].priority).toBe('urgent');
  });

  it.each(['optical', 'surgery', 'tech', 'records'] as const)('%s, nothing written: an urgent symptom only the reader heard files urgent (Codex P1 on #580, 9a7e8b6)', async (lane) => {
    identify(SID_95375);
    const { out, f } = await sweep(SID_95375, lane, CONFIRM_CALL, undefined,
      answers({ request: 'Asking about her appointment; she suddenly lost vision in one eye.', answeredOnTheCall: true }), []);
    expect(out.filed).toBe(true);
    expect(f.calls[0].priority).toBe('urgent');
  });

  describe('a surgery question with no date accepts only a surgery-typed visit (Codex P2 on #580, 32d791b)', () => {
    const row = (isoDate: string, appointmentType: string) => ({ date: isoDate, isoDate, dayOfWeek: 'x', timeOfDay: '3:00 PM',
      startTime: '15:00', location: 'Sampleton', provider: 'Dr Sample', status: 'Scheduled', appointmentType });
    const rows = (r: ReturnType<typeof row>[]) => rememberVerifiedIdentity(SID_95375, {
      firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
      nextAppointment: { date: r[0].isoDate, location: 'Sampleton' },
      appointmentContext: { upcomingAppointments: r, pastAppointments: [] } as never,
    });
    const ASK = 'Patient wants to confirm when her surgery is.';
    const said = answers({ request: 'Asking when the surgery is.', answeredOnTheCall: true });

    it('the agent read the exam date, the surgery is another day: files', async () => {
      rows([row('2026-12-08', 'Exam'), row('2026-12-20', 'Cataract Surgery')]);
      const { out } = await sweep(SID_95375, 'surgery', CONFIRM_CALL, ASK, said);
      expect(out.filed).toBe(true);
    });

    it('no surgery-typed visit at all: files', async () => {
      rows([row('2026-12-08', 'Post-Op')]);
      const { out } = await sweep(SID_95375, 'surgery', CONFIRM_CALL, ASK, said);
      expect(out.filed).toBe(true);
    });

    it('a surgery and an exam share the date the agent read: files', async () => {
      rows([row('2026-12-08', 'Exam'), row('2026-12-08', 'Cataract Surgery')]);
      const { out } = await sweep(SID_95375, 'surgery', CONFIRM_CALL, ASK, said);
      expect(out.filed).toBe(true);
    });

    it('a request naming one day is not answered by reading another held visit (Codex P1 on #580, 6dbf5d3)', async () => {
      rows([row('2026-12-08', 'Exam'), row('2026-12-15', 'Exam')]);
      const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, 'Patient wants to confirm her appointment on December 15th.', said);
      expect(out.filed).toBe(true);
    });

    it.each(['on Friday', 'on 2026-12-15', 'on 12/15'])('a day named %s is not read, so the call files (Codex P1 on #580, b8aa3bd)', async (day) => {
      rows([row('2026-12-08', 'Exam'), row('2026-12-15', 'Exam')]);
      const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, `Patient wants to confirm her appointment ${day}.`, said);
      expect(out.filed).toBe(true);
    });

    it('the day named and read out: not filed', async () => {
      rows([row('2026-12-08', 'Exam'), row('2026-12-15', 'Exam')]);
      const { out } = await sweep(SID_95375, 'optical', CONFIRM_CALL, 'Patient wants to confirm her appointment on December 8th.', said);
      expect(out).toEqual({ filed: false, reason: 'answered-on-the-call' });
    });

    it('the agent read the surgery\'s own date: not filed', async () => {
      rows([row('2026-12-08', 'Cataract Surgery'), row('2026-12-20', 'Exam')]);
      const { out } = await sweep(SID_95375, 'surgery', CONFIRM_CALL, ASK, said);
      expect(out).toEqual({ filed: false, reason: 'answered-on-the-call' });
    });
  });
});
