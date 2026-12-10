/**
 * A QUESTION THE AGENT ANSWERED ON THE CALL FILES NOTHING — v290.
 *
 * Optical, surgery and tech: when the agent drafted nothing, the caller hung
 * up, and the request reader says the agent already gave the caller what they
 * asked for (`answeredOnTheCall: true`), the teardown sweep files nothing.
 * Operator, 2026-11-26 (v276): "We shouldnt be filing tickets unless we can
 * identify the patient and there is a valid request."
 *
 * THE CORPUS: every optical, surgery and tech ticket the Daybooks of
 * 2026-12-03 and 2026-12-04 (close-to-close, 01:00 UTC) scored "should not
 * exist: question answered on the call" or "appointment confirmed on the
 * call" and that the sweep filed (the call's tool timeline holds no filing
 * tool): 18 tickets, 10 on 12-03 and 8 on 12-04. Plus the two the Daybook
 * scored "caller declined a message", which this change must NOT drop: the
 * caller had an unanswered question, so the reader says false and they file.
 * Not in scope, and not touched: 3 answered calls where the agent itself
 * called the filing tool (VA-93827, VA-93381, VA-93913) and one records call
 * (VA-94078; records logs every access request, v203; since v313 an answered
 * question that is not records work files nothing there too, see the end).
 *
 * The SIDs and ticket numbers are real; every word below is synthetic.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
});
vi.mock('../../server/db', () => ({ db: {} }));

import { resetStatedNames } from '../tools/statedName';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from '../tools/verifiedIdentity';
import { resetDraftedRequests, noteDraftedRequestFromArgs } from '../tools/draftedRequest';
import { runRequestSweep, SWEEP_FILES_WITHOUT_A_REQUEST_ENV, type SweepFiler, type NumberLookup } from './sweepRunner';
import { REQUEST_INSTRUCTIONS, readTheRequest, requestMessages, retryCorrection, LEAVE_OUT, type RequestAsker, type RequestRetry } from './requestFromTheRecording';
import type { SweepReading } from './sweepReadingTelemetry';
import type { VoiceCallRecord } from './mediaStreamBridge';

type Lane = 'optical' | 'surgery' | 'tech' | 'records';
type Shape = 'hours' | 'address' | 'confirm' | 'time';

const ANSWERED: Array<{ ticket: string; sid: string; lane: Lane; day: '12-03' | '12-04'; shape: Shape }> = [
  { ticket: 'VA-92975', sid: 'CAc2e9099ec0aaf03e229f42031f5e7f2e', lane: 'optical', day: '12-03', shape: 'confirm' },
  { ticket: 'VA-92976', sid: 'CA06fd155d90e1fb2c5c9f22f87646e1a6', lane: 'optical', day: '12-03', shape: 'address' },
  { ticket: 'VA-93119', sid: 'CA4ac5c5035bbdd57133459cfbc1c62b2e', lane: 'optical', day: '12-03', shape: 'hours' },
  { ticket: 'VA-93138', sid: 'CAe3f2884e358d44628e2fc57598e1ef77', lane: 'optical', day: '12-03', shape: 'time' },
  { ticket: 'VA-93171', sid: 'CA1e5102ed342074e9c5a63926294d36cb', lane: 'surgery', day: '12-03', shape: 'time' },
  { ticket: 'VA-93184', sid: 'CAe47c43ec9f740a861b6547481ae814e0', lane: 'optical', day: '12-03', shape: 'hours' },
  { ticket: 'VA-93239', sid: 'CA01cf44620c73fe69b6b0440feb3287ea', lane: 'surgery', day: '12-03', shape: 'hours' },
  { ticket: 'VA-93301', sid: 'CA232230763a18a48463405110aaf4a184', lane: 'optical', day: '12-03', shape: 'confirm' },
  { ticket: 'VA-93427', sid: 'CA0c5fe25986dfad1655d0692f78be56d5', lane: 'tech', day: '12-03', shape: 'confirm' },
  { ticket: 'VA-93450', sid: 'CAf3cb6c51787afdb106f3fb3cda4a851d', lane: 'optical', day: '12-03', shape: 'confirm' },
  { ticket: 'VA-93550', sid: 'CA51a8bf9f749580f6059953f9dd58c8e6', lane: 'optical', day: '12-04', shape: 'hours' },
  { ticket: 'VA-93580', sid: 'CAcae168fcb9f65912df9a5eafb06b405d', lane: 'surgery', day: '12-04', shape: 'confirm' },
  { ticket: 'VA-93581', sid: 'CAf924fe3ba327c7193ed60d6bf90832f3', lane: 'optical', day: '12-04', shape: 'confirm' },
  { ticket: 'VA-93627', sid: 'CA0298e932562b2ab4290d39ea1ce7edaf', lane: 'optical', day: '12-04', shape: 'confirm' },
  { ticket: 'VA-93629', sid: 'CA4aa9a5af3c67627a4ba6d62cdfd2b747', lane: 'tech', day: '12-04', shape: 'time' },
  { ticket: 'VA-93872', sid: 'CA669c7067e92d2725baefd7b143001f66', lane: 'surgery', day: '12-04', shape: 'time' },
  { ticket: 'VA-93933', sid: 'CA33e5cbb4795f1e23935502ab5979d10c', lane: 'optical', day: '12-04', shape: 'confirm' },
  { ticket: 'VA-94026', sid: 'CAe2ae3ce3ea0ab40ab5fa978ecaa28a53', lane: 'surgery', day: '12-04', shape: 'address' },
];

const DECLINED: Array<{ ticket: string; sid: string; lane: Lane }> = [
  { ticket: 'VA-93098', sid: 'CA44eb3eeabad8a15a9c6e4b7937900106', lane: 'optical' },
  { ticket: 'VA-93192', sid: 'CAa65fee4aaa3e6f13e0d2ff69f06ddf88', lane: 'optical' },
];

/** Synthetic exchanges in each call's shape: the caller asks, the agent answers in full, the caller is done. */
const EXCHANGE: Record<Shape, string[]> = {
  hours: ['CALLER: Hi, I wanted to know what time the office opens tomorrow morning.', 'AGENT: We open at eight in the morning. Anything else?', 'CALLER: No, that is all, thank you.'],
  address: ['CALLER: Can you tell me the address of the office?', 'AGENT: It is on Sample Avenue, suite one hundred. Anything else?', 'CALLER: No thanks.'],
  confirm: ['CALLER: I just want to confirm my appointment.', 'AGENT: You are set for next Tuesday in the morning. Is that the one?', 'CALLER: Yes, that is it. Thank you.'],
  time: ['CALLER: Hi, I forgot what time my appointment is tomorrow, can you check?', 'AGENT: Your appointment is at ten in the morning. Anything else?', 'CALLER: No, that is all I needed, bye.'],
};
const DECLINED_EXCHANGE = [
  'CALLER: I have a question about what I owe for the surgery.',
  'AGENT: I can take a message and someone will call you back.',
  'CALLER: No, that is okay, I will call again later.',
];
const SENTENCE: Record<Shape, string> = {
  hours: 'Asking what time the office opens.',
  address: 'Asking for the office address.',
  confirm: 'Wants to confirm an upcoming appointment.',
  time: 'Asking what time the appointment is.',
};

function record(callSid: string, slug: Lane, lines: string[]): VoiceCallRecord {
  return {
    callSid,
    streamSid: 'MZ0000000000000000000000000000000',
    slug,
    callerPhone: '+15555550100',
    dialedNumber: '+15555550199',
    outcome: 'caller_hangup',
    transcript: ['AGENT: Thank you for calling Azul Vision. Am I speaking with Testa?', 'CALLER: Yes.', ...lines].join('\n'),
    toolEvents: [{ name: 'lookup_patient', ok: true, succeeded: true }],
    agentTurns: 3,
    interruptions: 0,
    startedAtMs: 1_000,
    endedAtMs: 61_000,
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

async function sweep(callSid: string, lane: Lane, lines: string[], ask: RequestAsker) {
  const f = filer();
  const notes: SweepReading[] = [];
  const out = await runRequestSweep(record(callSid, lane, lines), f, noName, onePerson, ask, (_c, r) => notes.push(r));
  return { out, f, notes };
}

beforeEach(() => {
  resetVerifiedIdentities();
  resetStatedNames();
  resetDraftedRequests();
  delete process.env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV];
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('the corpus has the measured shape', () => {
  it('18 answered calls the sweep filed: 10 on 12-03, 8 on 12-04; optical 11, surgery 5, tech 2', () => {
    const d = (x: string) => ANSWERED.filter((r) => r.day === x).length;
    expect([ANSWERED.length, d('12-03'), d('12-04')]).toEqual([18, 10, 8]);
    const l = (x: Lane) => ANSWERED.filter((r) => r.lane === x).length;
    expect([l('optical'), l('surgery'), l('tech')]).toEqual([11, 5, 2]);
  });
});

describe('a question answered on the call files nothing', () => {
  it.each(ANSWERED)('$ticket $sid ($lane, $shape) is not filed', async ({ sid, lane, shape }) => {
    const { out, f, notes } = await sweep(sid, lane, EXCHANGE[shape], answers({ request: SENTENCE[shape], answeredOnTheCall: true }));
    expect(out).toEqual({ filed: false, reason: 'answered-on-the-call' });
    expect(f.calls).toHaveLength(0);
    expect(notes).toEqual([{ verdict: 'answered', filed: false }]);
    expect(console.info).toHaveBeenCalledWith(
      `[REQUEST SWEEP] ${lane}: not filed — the caller's question was answered on the call (${sid})`,
    );
  });
});

describe('what still files', () => {
  it.each(DECLINED)('$ticket $sid: a question left unanswered files, with its sentence', async ({ sid, lane }) => {
    const { out, f, notes } = await sweep(sid, lane, DECLINED_EXCHANGE, answers({ request: 'Asking what is owed for surgery.', answeredOnTheCall: false }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe('Asking what is owed for surgery.');
    expect(notes).toEqual([{ verdict: 'request', filed: true }]);
  });

  it.each(ANSWERED.slice(0, 4))('$ticket: only a literal true counts — a missing or mistyped flag files as main does', async ({ sid, lane, shape }) => {
    for (const flag of [undefined, 'true', 1, null]) {
      const { out, f } = await sweep(sid, lane, EXCHANGE[shape], answers({ request: SENTENCE[shape], answeredOnTheCall: flag }));
      expect(out.filed).toBe(true);
      expect(f.calls[0].description).toBe(SENTENCE[shape]);
    }
  });

  it('a nameless records call is decided by the name rule, not the answered rule', async () => {
    // Since v289 (#551) a records call with no name the caller said files nothing (no-name).
    const { out } = await sweep('CAc1626f84efd0925d206c0ee2b068b404', 'records', EXCHANGE.address, answers({ request: SENTENCE.address, answeredOnTheCall: true }));
    expect(out.filed).toBe(false);
  });

  it('a request the agent drafted on the call files it, whatever the reader would say', async () => {
    const sid = ANSWERED[0].sid;
    noteDraftedRequestFromArgs('classify_optical_request', { call_sid: sid, request_description: 'Glasses order status, drafted on the call.' });
    const { out, f } = await sweep(sid, 'optical', EXCHANGE.confirm, answers({ request: SENTENCE.confirm, answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe('Glasses order status, drafted on the call.');
  });

  it('a reason a tool captured on the call still files, whatever the reader says', async () => {
    const { sid } = ANSWERED[1];
    const r = record(sid, 'optical', EXCHANGE.confirm);
    r.toolEvents = [...(r.toolEvents ?? []), { name: 'classify_optical_request', ok: true, succeeded: true, requestReasonId: 20 } as never];
    const f = filer();
    const out = await runRequestSweep(r, f, noName, onePerson, answers({ request: SENTENCE.confirm, answeredOnTheCall: true }), () => {});
    expect(out.filed).toBe(true);
  });

  it('a filing tool the agent called and lost keeps the sweep as its fallback (Codex P2 on #552)', async () => {
    const { sid } = ANSWERED[2];
    const r = record(sid, 'optical', EXCHANGE.hours);
    r.toolEvents = [...(r.toolEvents ?? []), { name: 'file_optical_ticket', ok: true, succeeded: false } as never];
    const f = filer();
    const out = await runRequestSweep(r, f, noName, onePerson, answers({ request: SENTENCE.hours, answeredOnTheCall: true }), () => {});
    expect(out.reason).not.toBe('answered-on-the-call');
  });

  it('the lever puts main back: answered calls file again', async () => {
    process.env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV] = '1';
    const { sid, lane, shape } = ANSWERED[10];
    const { out, notes } = await sweep(sid, lane, EXCHANGE[shape], answers({ request: SENTENCE[shape], answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(notes).toEqual([{ verdict: 'answered', filed: true }]);
  });
});

describe('the reader', () => {
  it('asks the model the question and names what is NOT answered', () => {
    expect(REQUEST_INSTRUCTIONS).toContain('"answeredOnTheCall": true or false');
    expect(REQUEST_INSTRUCTIONS).toMatch(/a message,\s*"?\s*\+?\s*"?a callback, a transfer/);
    expect(REQUEST_INSTRUCTIONS).toMatch(/when you are not sure/);
  });

  it('carries the flag through the second ask', async () => {
    const seq = [
      { request: 'Asking about the appointment on March 3.', answeredOnTheCall: true },
      { request: 'Asking what time the appointment is.', answeredOnTheCall: true },
    ];
    let i = 0;
    const reading = await readTheRequest('CALLER: x', async () => seq[i++]);
    expect(reading).toEqual({ kind: 'request', sentence: 'Asking what time the appointment is.', answeredOnTheCall: true });
  });

  it('the second ask replays the first answer\'s flag and asks for both fields (Codex P2 on #552)', async () => {
    const asked: Array<RequestRetry | undefined> = [];
    const seq = [
      { request: 'Asking about the appointment on March 3.', answeredOnTheCall: true },
      { request: 'Asking what time the appointment is.', answeredOnTheCall: true },
    ];
    let i = 0;
    await readTheRequest('CALLER: x', async (_t, retry) => { asked.push(retry); return seq[i++]; });
    expect(asked[1]).toEqual({ previous: seq[0].request, leaveOut: LEAVE_OUT.number_or_date, previousAnswered: true });
    const messages = requestMessages('CALLER: x', asked[1]);
    expect(messages[2].content).toBe(JSON.stringify({ request: seq[0].request, answeredOnTheCall: true }));
    expect(retryCorrection(LEAVE_OUT.number_or_date)).toContain('"answeredOnTheCall": true or false');
  });

  it('the reader is told a hang-up right after a complete answer was answered (Codex P2 on #552)', () => {
    expect(REQUEST_INSTRUCTIONS).toMatch(/a caller who hangs up right after a complete answer was answered/);
    expect(REQUEST_INSTRUCTIONS).toMatch(/hung up before the answer was complete/);
  });

  it('a second answer without the flag keeps the first answer\'s judgement (Codex P2 on #552, round 2)', async () => {
    const seq = [
      { request: 'Asking about the appointment on March 3.', answeredOnTheCall: true },
      { request: 'Asking what time the appointment is.' },
    ];
    let i = 0;
    const reading = await readTheRequest('CALLER: x', async () => seq[i++]);
    expect(reading).toEqual({ kind: 'request', sentence: 'Asking what time the appointment is.', answeredOnTheCall: true });
  });

  it('a second answer that says false takes the first answer\'s true back', async () => {
    const seq = [
      { request: 'Asking about the appointment on March 3.', answeredOnTheCall: true },
      { request: 'Asking what time the appointment is.', answeredOnTheCall: false },
    ];
    let i = 0;
    const reading = await readTheRequest('CALLER: x', async () => seq[i++]);
    expect(reading).toEqual({ kind: 'request', sentence: 'Asking what time the appointment is.' });
  });

  it('a check the agent finished on the call is not excluded (Codex P2 on #552, round 3)', () => {
    expect(REQUEST_INSTRUCTIONS).not.toMatch(/refilled, checked or called back/);
    expect(REQUEST_INSTRUCTIONS).toMatch(/anything looked into that the agent did not finish on the call/);
  });

  it('an answer cut off by [interrupted] is not answered (Codex P2 on #552, round 2)', () => {
    expect(REQUEST_INSTRUCTIONS).toMatch(/ends with \[interrupted\] or \[cut by guardrail \(the caller may not have heard it\)/);
  });
});

// These cases are about what the sweep reads and files, not about the date of
// birth. The four queue lines' sweep stopped filing without one on 2026-12-08
// (Wayne's Rule 1, config/surgeryIntakeRules.ts), so the lane switch is put back
// ON here; the refusal itself is pinned in sweepNeedsADateOfBirth.test.ts.
vi.mock('../config/surgeryIntakeRules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/surgeryIntakeRules')>()),
  SWEEP_FILES_WITHOUT_DOB: {},
}));

/**
 * v313 — VA-96102 (CAca8eb9d6a1edb543d2a27cf0f077eb77, records line, 2026-12-09):
 * the caller asked when his next appointment was, the agent read it out, the
 * caller said "that'll be all", and the sweep filed a callback the app sent to
 * the HVA Hub. On the records line an answered question that is not records
 * work now files nothing; a records ask still files, answered or not (CAP SOP).
 * Measured over 2026-11-10..12-10: 21 of 200 swept records-line tickets were
 * questions answered on the call. Every word below is synthetic.
 */
describe('v313: the records line skips an answered question that is not records work (VA-96102)', () => {
  const SID = 'CAca8eb9d6a1edb543d2a27cf0f077eb77';
  const VA_96102 = [
    'CALLER: Uh, when is my next scheduled appointment?',
    'AGENT: Your next appointment is on a Monday in February, in the morning, at the Sampleton office. Anything else?',
    "CALLER: That'll be all, thank you.",
  ];
  const named = (sid: string) => rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', certain: true });

  it('VA-96102: an appointment read out and accepted files nothing', async () => {
    named(SID);
    const { out, f, notes } = await sweep(SID, 'records', VA_96102,
      answers({ request: 'Wants to know the date and time of the next scheduled appointment.', answeredOnTheCall: true }));
    expect(out).toMatchObject({ filed: false, reason: 'answered-on-the-call' });
    expect(f.calls).toHaveLength(0);
    expect(notes).toEqual([{ verdict: 'answered', filed: false }]);
  });

  it.each([
    ['an office address', EXCHANGE.address, SENTENCE.address],
    ['office hours', EXCHANGE.hours, SENTENCE.hours],
    ['the records fax number', ['CALLER: What is the fax number for medical records?', 'AGENT: It is five five five, five five five, zero one zero zero.', 'CALLER: Okay, thank you.'], 'Needs the fax number for medical records.'],
  ])('%s answered on the records line files nothing', async (_label, lines, sentence) => {
    const sid = 'CA' + 'd'.repeat(32);
    named(sid);
    const { out, f } = await sweep(sid, 'records', lines, answers({ request: sentence, answeredOnTheCall: true }));
    expect(out.filed).toBe(false);
    expect(f.calls).toHaveLength(0);
  });

  it.each([
    'Patient wants a copy of her medical records sent to her new doctor.',
    "A doctor's office needs the patient's last consult notes.",
    'Health plan calling to verify whether a member was seen.',
    'Patient wants to correct an error in her medical record.',
  ])('a records ask still files even when the reader says answered: %s', async (sentence) => {
    const sid = 'CA' + 'e'.repeat(32);
    named(sid);
    const { out, f } = await sweep(sid, 'records', EXCHANGE.confirm, answers({ request: sentence, answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe(sentence);
  });

  it('an answer the reader is unsure of still files on the records line', async () => {
    named(SID);
    const { out } = await sweep(SID, 'records', VA_96102,
      answers({ request: 'Wants to know the date and time of the next scheduled appointment.', answeredOnTheCall: 'true' }));
    expect(out.filed).toBe(true);
  });

  it('the lever puts the old rule back on the records line too', async () => {
    process.env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV] = '1';
    named(SID);
    const { out } = await sweep(SID, 'records', VA_96102,
      answers({ request: 'Wants to know the date and time of the next scheduled appointment.', answeredOnTheCall: true }));
    expect(out.filed).toBe(true);
  });
});
