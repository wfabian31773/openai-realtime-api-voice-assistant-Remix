/**
 * THE REQUEST SWEEP FILES NOTHING WITHOUT A DATE OF BIRTH ON THE FOUR LINES (v303).
 *
 * Wayne, 2026-12-07 (Rule 1) and 2026-12-08 ("tighten the tech, optical and
 * records lines the same way"). The in-call tools refuse a ticket with no date
 * of birth (src/tools/fourLinesNeedADateOfBirth.test.ts). The teardown sweep is
 * the other way a ticket reaches the ticketing app, and it used to file the same
 * call without one. It now files only when the chart held the date (a certain
 * identity) or the caller said one anywhere on the call. An urgent symptom is
 * exempt. Synthetic transcripts; no PHI.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
  process.env.OPENAI_API_KEY ||= 'test-unused';
});
vi.mock('../../server/db', () => ({ db: {} }));

import { runRequestSweep, type SweepFiler } from './sweepRunner';
import type { VoiceCallRecord } from './mediaStreamBridge';
import { noteStatedNameFromArgs, resetStatedNames } from '../tools/statedName';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from '../tools/verifiedIdentity';
import { resetSpokenDobs } from '../tools/spokenDob';
import { resetDraftedRequests } from '../tools/draftedRequest';
import { SWEEP_FILES_WITHOUT_DOB } from '../config/surgeryIntakeRules';

const A = (s: string) => `AGENT: ${s}`;
const C = (s: string) => `CALLER: ${s}`;
const GREETING = A('Thank you for calling Azul Vision. I can take a message and they will follow up with you. How can I help you today?');
const ASK = A('And may I please have your date of birth, starting with the month, then the day, then the year?');
const REQUEST = C('I need a refill on my eye drops, please call me back.');

const SIDS = {
  none: 'CA00000000000000000000000000800001',
  asked: 'CA00000000000000000000000000800002',
  volunteered: 'CA00000000000000000000000000800003',
  urgent: 'CA00000000000000000000000000800004',
  chart: 'CA00000000000000000000000000800005',
  taken: 'CA00000000000000000000000000800006',
  unrelatedNo: 'CA00000000000000000000000000800007',
};

function record(callSid: string, slug: string, lines: string[]): VoiceCallRecord {
  return {
    callSid, streamSid: 'MZ0000000000000000000000000000000', slug,
    callerPhone: '+15555550100', dialedNumber: '+15555550199', outcome: 'caller_hangup',
    transcript: lines.join('\n'), toolEvents: [], agentTurns: 4, interruptions: 0, startedAtMs: 1_000, endedAtMs: 91_000,
  } as VoiceCallRecord;
}
function filer(): SweepFiler & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  const fn = (async (t: unknown) => { calls.push(t as Record<string, unknown>); return { success: true, ticketNumber: 'VA-SWEEP-1' }; }) as SweepFiler & { calls: Record<string, unknown>[] };
  fn.calls = calls;
  return fn;
}
const stated = (sid: string) => noteStatedNameFromArgs('lookup_patient', { call_sid: sid, first_name: 'Testa', last_name: 'Lake' });
const noName = async () => null;
const noNumber = async () => null;
const asks = async () => ({ request: 'Wants a refill and a call back about the eye drops.' });
const birth = (t: Record<string, unknown>) => (t.patientBirthYear ? `${t.patientBirthYear}-${t.patientBirthMonth}-${t.patientBirthDay}` : undefined);
const sweep = (sid: string, slug: string, lines: string[]) => {
  const f = filer();
  return runRequestSweep(record(sid, slug, lines), f, noName, noNumber, asks, () => {}).then((out) => ({ out, f }));
};

beforeEach(() => {
  resetStatedNames(); resetVerifiedIdentities(); resetSpokenDobs(); resetDraftedRequests();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const LINES = ['tech', 'optical', 'records', 'surgery'] as const;

describe('a call that gave no date of birth files nothing', () => {
  for (const slug of LINES) {
    it(`${slug}: not filed, and the outcome says why`, async () => {
      stated(SIDS.none);
      const { out, f } = await sweep(SIDS.none, slug, [GREETING, REQUEST, ASK, C('I do not want to give that.')]);
      expect(out).toMatchObject({ filed: false, reason: 'no-dob' });
      expect(f.calls).toHaveLength(0);
    });
  }
});

describe('a date the caller gave still files, on every line', () => {
  for (const slug of LINES) {
    it(`${slug}: answered the ask`, async () => {
      stated(SIDS.asked);
      const { out, f } = await sweep(SIDS.asked, slug, [GREETING, REQUEST, ASK, C('March 3, 1950.')]);
      expect(out.filed).toBe(true);
      expect(birth(f.calls[0])).toBe('1950-03-03');
    });

    it(`${slug}: said it unasked, in the first request`, async () => {
      stated(SIDS.volunteered);
      const { out, f } = await sweep(SIDS.volunteered, slug, [GREETING, C('Hi, refill for Testa Lake, date of birth 10/25/1941, my drops ran out. Please call back.')]);
      expect(out.filed).toBe(true);
      expect(birth(f.calls[0])).toBe('1941-10-25');
    });
  }

  it('the chart date files with no date said on the call', async () => {
    rememberVerifiedIdentity(SIDS.chart, { firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1945-03-12', certain: true });
    const { out, f } = await sweep(SIDS.chart, 'optical', [GREETING, REQUEST]);
    expect(out.filed).toBe(true);
    expect(birth(f.calls[0])).toBe('1945-03-12');
  });
});

describe('a no that is not about the date no longer takes the date back (the spoken-but-dropped fix)', () => {
  it('a "no" elsewhere in the call does not retract a date the caller gave', async () => {
    stated(SIDS.unrelatedNo);
    const lines = [GREETING, C("No, I don't have an appointment, I need a refill."), ASK, C('March 3, 1950.'), A('Thank you. What do you need?'), C('Please call me back, I did not get my refill last time.')];
    const { out, f } = await sweep(SIDS.unrelatedNo, 'tech', lines);
    expect(out.filed).toBe(true);
    expect(birth(f.calls[0])).toBe('1950-03-03');
  });

  it('a no to the readback of the date still takes it back, and then nothing files', async () => {
    stated(SIDS.taken);
    const lines = [GREETING, REQUEST, ASK, C('March 3, 1950.'), A('I have March third, nineteen fifty. Is that right?'), C("No, that's wrong.")];
    const { out } = await sweep(SIDS.taken, 'tech', lines);
    expect(out).toMatchObject({ filed: false, reason: 'no-dob' });
  });
});

describe('a callback number after the date is not a take-back (Codex P2 on #567)', () => {
  it('the date still files', async () => {
    stated(SIDS.unrelatedNo);
    const lines = [GREETING, REQUEST, ASK, C('March 3, 1950.'), A('Thanks. What is a good callback number?'), C('No, my callback number is 555-0100.')];
    const { out, f } = await sweep(SIDS.unrelatedNo, 'tech', lines);
    expect(out.filed).toBe(true);
    expect(birth(f.calls[0])).toBe('1950-03-03');
  });
});

describe('an appointment date in a later "no" is not a take-back (Codex P2 on #567)', () => {
  it('the date still files', async () => {
    stated(SIDS.unrelatedNo);
    const lines = [GREETING, REQUEST, ASK, C('March 3, 1950.'), A('Do you have an upcoming appointment?'), C('No, my appointment was March 4, 2025.')];
    const { out, f } = await sweep(SIDS.unrelatedNo, 'tech', lines);
    expect(out.filed).toBe(true);
    expect(birth(f.calls[0])).toBe('1950-03-03');
  });
});

describe('a certain identity whose chart holds no date carries the date the caller said (Codex P2 on #567)', () => {
  it('files with it, and the staff note says it is the caller\'s word', async () => {
    rememberVerifiedIdentity(SIDS.chart, { firstName: 'Testa', lastName: 'Lake', certain: true });
    const { out, f } = await sweep(SIDS.chart, 'optical', [GREETING, REQUEST, ASK, C('March 3, 1950.')]);
    expect(out.filed).toBe(true);
    expect(birth(f.calls[0])).toBe('1950-03-03');
    expect(String(f.calls[0].staffNote)).toContain('DATE OF BIRTH AS THE CALLER SAID IT');
  });

  it('with no date said either, nothing files', async () => {
    rememberVerifiedIdentity(SIDS.chart, { firstName: 'Testa', lastName: 'Lake', certain: true });
    const { out } = await sweep(SIDS.chart, 'optical', [GREETING, REQUEST]);
    expect(out).toMatchObject({ filed: false, reason: 'no-dob' });
  });
});

describe('an urgent symptom is exempt', () => {
  for (const slug of ['tech', 'optical', 'surgery'] as const) {
    it(`${slug}: files to After Hours with no date`, async () => {
      stated(SIDS.urgent);
      const lines = [GREETING, C('It is two days after my injection and my eyes are too irritated to open.')];
      const { out, f } = await sweep(SIDS.urgent, slug, lines);
      expect(out.filed).toBe(true);
      expect(f.calls[0]).toMatchObject({ departmentId: 8, priority: 'urgent' });
      expect(birth(f.calls[0])).toBeUndefined();
    });
  }
});

describe('the lever', () => {
  it('covers the four lines and nothing else', () => {
    expect(Object.keys(SWEEP_FILES_WITHOUT_DOB).sort()).toEqual(['billing', 'optical', 'records', 'research', 'surgery', 'tech']);
  });
});
