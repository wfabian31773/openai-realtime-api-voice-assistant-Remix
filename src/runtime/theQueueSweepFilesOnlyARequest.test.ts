/**
 * THE QUEUE SWEEP FILES ONLY A REQUEST — v288, APPROVED BY THE OPERATOR 2026-12-02.
 *
 * Optical, surgery and tech: when the agent drafted nothing and the request
 * reader answers that the caller asked for nothing (an explicit null, or an
 * answer that names no topic), the teardown sweep files nothing instead of
 * the "Callback needed - reason not captured" placeholder. A reader that
 * could not run files as main does. Records is unchanged (the CAP SOP logs
 * every access request). `REQUEST_SWEEP_FILES_WITHOUT_A_REQUEST=1` puts
 * main's behaviour back without a deploy.
 *
 * THE CORPUS: the 40 most recent placeholder tickets on these three lanes
 * (created from 2026-11-24 08:00 UTC, VA-89146 to VA-91170), each read
 * against its call and classed:
 *   a  15  no request at all (noise, a wrong number, a screener, silence)
 *   b  14  only asked for a person
 *   c   8  a real request the reader missed (the cost if the reader nulls it)
 *   d   3  a question answered on the call
 * Lanes are each call's own (`call_logs.agent_used`). The SIDs are real;
 * every word below is synthetic.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
});
vi.mock('../../server/db', () => ({ db: {} }));

import { resetStatedNames } from '../tools/statedName';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from '../tools/verifiedIdentity';
import { resetDraftedRequests, noteDraftedRequestFromArgs } from '../tools/draftedRequest';
import {
  runRequestSweep,
  SWEEP_FILES_WITHOUT_A_REQUEST_ENV,
  SWEEP_FILES_ONLY_A_REQUEST_LANES,
  sweepFilesWithoutARequest,
  type SweepFiler,
  type NumberLookup,
} from './sweepRunner';
import { SWEPT_TICKET_DESCRIPTION } from './requestSweep';
import type { RequestAsker } from './requestFromTheRecording';
import { sweepReadingEventData, SWEEP_READING_EVENT, type SweepReading } from './sweepReadingTelemetry';
import type { VoiceCallRecord } from './mediaStreamBridge';
import { readFileSync } from 'node:fs';

type Lane = 'optical' | 'surgery' | 'tech' | 'records';
type Klass = 'a' | 'b' | 'c' | 'd';

const CORPUS: Array<{ sid: string; lane: Lane; klass: Klass }> = [
  { sid: 'CAef7758cb953c5852264bd897cd90c74d', lane: 'optical', klass: 'c' },
  { sid: 'CA5c0d627c6301dbe3cd4919b1b68fa7de', lane: 'optical', klass: 'c' },
  { sid: 'CAff1ad938da6f98919e94044632e89956', lane: 'optical', klass: 'c' },
  { sid: 'CA306c9fff6cb84aea592d028df5d10bbd', lane: 'optical', klass: 'c' },
  { sid: 'CA3dffcc57de90b150176d73ca2af4950b', lane: 'tech', klass: 'c' },
  { sid: 'CA64a226781665b85a023983e22969b455', lane: 'optical', klass: 'c' },
  { sid: 'CA0dbb2f9cebb0af185bc3deb1dc5c071d', lane: 'optical', klass: 'c' },
  { sid: 'CA5df2af1e1dbce7497b65a48a521adf37', lane: 'optical', klass: 'c' },
  { sid: 'CAba04a55e7305866fe4644a7730feaf9d', lane: 'optical', klass: 'd' },
  { sid: 'CA2722489e6751b20d0a05754ed61d0615', lane: 'optical', klass: 'd' },
  { sid: 'CA9e2fbac7c4e9d0ed2e2dca8fe576ecf9', lane: 'optical', klass: 'd' },
  { sid: 'CAee7de6fc997b9f155e35a1915ce112db', lane: 'optical', klass: 'b' },
  { sid: 'CA2bca1daef076dcf6610bfb59de709c72', lane: 'optical', klass: 'b' },
  { sid: 'CAf58087a96f2575fe53b47f0ea80ebc73', lane: 'tech', klass: 'b' },
  { sid: 'CA66b0de41d664b78c86814ee86febaca7', lane: 'optical', klass: 'b' },
  { sid: 'CA599bc9eead607d80b40736b8c485ed3b', lane: 'optical', klass: 'b' },
  { sid: 'CA68bd2b7f9338f44517c99919f795fa73', lane: 'optical', klass: 'b' },
  { sid: 'CA794fe444ef4f912d0fe3efe704c94d85', lane: 'optical', klass: 'b' },
  { sid: 'CA4e0eb25a45e51a0ecbf5a1689cacd190', lane: 'tech', klass: 'b' },
  { sid: 'CA7d6eb93fc64a544e72bd26d3fba33ad5', lane: 'tech', klass: 'b' },
  { sid: 'CAaae02b782c11ffa360cf1f878ff2f32a', lane: 'tech', klass: 'b' },
  { sid: 'CA96cab1d946f9aba74254a4567235e655', lane: 'tech', klass: 'b' },
  { sid: 'CA466daed1d9677a873f6104634f889a2e', lane: 'surgery', klass: 'b' },
  { sid: 'CA284ed7cc8bf281be2b90f4aae8ab263d', lane: 'surgery', klass: 'b' },
  { sid: 'CAace669a0deba0d0403ab0edbb1b7b838', lane: 'optical', klass: 'b' },
  { sid: 'CAede2c19a4dcf94feab4a868b766cb834', lane: 'tech', klass: 'a' },
  { sid: 'CA384d3bfb38d048d62448cbe34c4e304e', lane: 'tech', klass: 'a' },
  { sid: 'CA5317bfe6bc514ccfe3b1ec9c51125cdc', lane: 'optical', klass: 'a' },
  { sid: 'CAc09c43b56a52c7cd248af6bfcb000b55', lane: 'optical', klass: 'a' },
  { sid: 'CAe71a91a852c091ce5102515fd4d83405', lane: 'optical', klass: 'a' },
  { sid: 'CAb018f595d4a4bbb3d2d70853ada64107', lane: 'surgery', klass: 'a' },
  { sid: 'CA2f582f36529916fcd4ac684094b6a8e9', lane: 'tech', klass: 'a' },
  { sid: 'CA9472731aa4d8fcc50f0b64896ea280bd', lane: 'optical', klass: 'a' },
  { sid: 'CAff1cd59d2c2827fd633396db00b279f7', lane: 'optical', klass: 'a' },
  { sid: 'CA38820d21773d3ebce27cacc21e54751a', lane: 'surgery', klass: 'a' },
  { sid: 'CA4fd5e21e51c12ad22b85f35d670e1a32', lane: 'optical', klass: 'a' },
  { sid: 'CA0ea0d05464409345e47e185de793d284', lane: 'optical', klass: 'a' },
  { sid: 'CAf8a3a09e1e652a4734cd401efb643bfb', lane: 'optical', klass: 'a' },
  { sid: 'CAfa4404a9d15ec68b7e9519bbb577e425', lane: 'tech', klass: 'a' },
  { sid: 'CA80cd192887fd5066e6700e802382a55d', lane: 'optical', klass: 'a' },
];

/** Synthetic caller lines in each class's shape. */
const SAYS: Record<Klass, string[]> = {
  a: ['Hello? Hello, is anybody there?', 'Sorry, I think I called the wrong place, never mind.'],
  b: ['Yes.', 'Can I just talk to somebody in the office please?'],
  c: ['Yes.', 'I was calling about the order I placed last week and when it might come in.'],
  d: ['Yes.', 'What time does the office close today? Okay, that is all I needed, thank you.'],
};

/** What a reader answers on each class. b names no topic, which the reader's own check reads as no request. */
const READS: Record<Klass, { request: string | null }> = {
  a: { request: null },
  b: { request: 'Wants to speak with someone.' },
  c: { request: 'Asking when a recent order will arrive.' },
  d: { request: null },
};

function record(callSid: string, slug: Lane, callerLines: string[]): VoiceCallRecord {
  const lines = [`AGENT: Thank you for calling Azul Vision. I can take a message and they will follow up with you. Am I speaking with Testa?`];
  for (const said of callerLines) {
    lines.push(`CALLER: ${said}`);
    lines.push('AGENT: Thank you. Let me take a look at that for you.');
  }
  return {
    callSid,
    streamSid: 'MZ0000000000000000000000000000000',
    slug,
    callerPhone: '+15555550100',
    dialedNumber: '+15555550199',
    outcome: 'caller_hangup',
    transcript: lines.join('\n'),
    toolEvents: [{ name: 'lookup_patient', ok: true, succeeded: true }],
    agentTurns: callerLines.length + 1,
    interruptions: 0,
    startedAtMs: 1_000,
    endedAtMs: 76_000,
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
const answers = (a: { request: string | null }): RequestAsker => async () => a;
const readerDown: RequestAsker = async () => { throw new Error('down'); };

async function sweep(callSid: string, lane: Lane, says: string[], ask: RequestAsker) {
  const f = filer();
  const notes: SweepReading[] = [];
  const out = await runRequestSweep(record(callSid, lane, says), f, noName, onePerson, ask, (_c, r) => notes.push(r));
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
  it('40 calls: a 15, b 14, c 8, d 3; optical 26, tech 10, surgery 4', () => {
    const k = (x: Klass) => CORPUS.filter((r) => r.klass === x).length;
    expect([CORPUS.length, k('a'), k('b'), k('c'), k('d')]).toEqual([40, 15, 14, 8, 3]);
    const l = (x: Lane) => CORPUS.filter((r) => r.lane === x).length;
    expect([l('optical'), l('tech'), l('surgery')]).toEqual([26, 10, 4]);
  });
});

describe('a call with no request files nothing on its own lane (a, b, d)', () => {
  it.each(CORPUS.filter((r) => r.klass !== 'c'))('$sid ($lane, class $klass) is not filed', async ({ sid, lane, klass }) => {
    const { out, f, notes } = await sweep(sid, lane, SAYS[klass], answers(READS[klass]));
    expect(out).toEqual({ filed: false, reason: 'no-request-read' });
    expect(f.calls).toHaveLength(0);
    expect(notes).toEqual([{ verdict: 'none', filed: false }]);
    expect(console.info).toHaveBeenCalledWith(`[REQUEST SWEEP] ${lane}: not filed — no request read from the recording (${sid})`);
  });
});

describe('class c: a real request', () => {
  it.each(CORPUS.filter((r) => r.klass === 'c'))('$sid files with the sentence when the reader reads it', async ({ sid, lane }) => {
    const { out, f, notes } = await sweep(sid, lane, SAYS.c, answers(READS.c));
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe(READS.c.request);
    expect(notes).toEqual([{ verdict: 'request', filed: true }]);
  });

  it.each(CORPUS.filter((r) => r.klass === 'c'))('$sid is not filed when the reader nulls it (the stated cost)', async ({ sid, lane }) => {
    const { out, f } = await sweep(sid, lane, SAYS.c, answers({ request: null }));
    expect(out).toEqual({ filed: false, reason: 'no-request-read' });
    expect(f.calls).toHaveLength(0);
  });
});

describe('what files as main does', () => {
  it.each(CORPUS)('$sid files the placeholder when the reader is down', async ({ sid, lane, klass }) => {
    const { out, f, notes } = await sweep(sid, lane, SAYS[klass], readerDown);
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe(SWEPT_TICKET_DESCRIPTION);
    expect(notes).toEqual([{ verdict: 'unavailable', filed: true }]);
  });

  it.each(CORPUS.filter((r) => r.klass === 'a'))('$sid files the placeholder with the lever on', async ({ sid, lane }) => {
    process.env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV] = '1';
    const { out, f, notes } = await sweep(sid, lane, SAYS.a, answers({ request: null }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe(SWEPT_TICKET_DESCRIPTION);
    expect(notes).toEqual([{ verdict: 'none', filed: true }]);
  });

  it('a NAMED records call with no request still files (the CAP SOP logs every access request)', async () => {
    // Named: since 2026-12-04 a nameless records call files nothing at all.
    rememberVerifiedIdentity('CAede2c19a4dcf94feab4a868b766cb834', { firstName: 'Testa', lastName: 'Lake', certain: true });
    const { out, f } = await sweep('CAede2c19a4dcf94feab4a868b766cb834', 'records', SAYS.a, answers({ request: null }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe(SWEPT_TICKET_DESCRIPTION);
  });

  it('a request the agent drafted on the call files it, whatever the reader would say', async () => {
    const sid = 'CA5317bfe6bc514ccfe3b1ec9c51125cdc';
    noteDraftedRequestFromArgs('classify_optical_request', { call_sid: sid, request_description: 'Glasses order status, drafted on the call.' });
    const { out, f } = await sweep(sid, 'optical', SAYS.a, answers({ request: null }));
    expect(out.filed).toBe(true);
    expect(f.calls[0].description).toBe('Glasses order status, drafted on the call.');
  });
});

describe('the lever and the lanes', () => {
  it('only 1, true or on turns main back on', () => {
    for (const v of ['1', 'true', 'ON']) expect(sweepFilesWithoutARequest({ [SWEEP_FILES_WITHOUT_A_REQUEST_ENV]: v })).toBe(true);
    for (const v of ['', '0', 'false', 'yes']) expect(sweepFilesWithoutARequest({ [SWEEP_FILES_WITHOUT_A_REQUEST_ENV]: v })).toBe(false);
    expect(sweepFilesWithoutARequest({})).toBe(false);
  });

  it('the lanes are optical, surgery and tech, plus billing and research (v305)', () => {
    expect([...SWEEP_FILES_ONLY_A_REQUEST_LANES].sort()).toEqual(['billing', 'optical', 'research', 'surgery', 'tech']);
  });
});

describe('the verdict is countable', () => {
  it('the row carries the lane, the verdict and whether it filed, nothing else', () => {
    expect(SWEEP_READING_EVENT).toBe('request_sweep_reading');
    expect(sweepReadingEventData({ slug: 'optical' }, { verdict: 'none', filed: false })).toEqual({ lane: 'optical', verdict: 'none', filed: false });
  });

  it('production passes the writer to the sweep', () => {
    const src = readFileSync(new URL('./sweepRunner.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/askModelForTheRequest,\s*logSweepRequestReading,\s*\)/);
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
