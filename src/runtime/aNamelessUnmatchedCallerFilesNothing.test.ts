/**
 * A CALLER WHO LEAVES A CALLBACK NUMBER BUT NO NAME GETS NO TICKET.
 *
 * Operator ruling, 2026-12-04, asked in the Fleet Daybook for Thursday
 * 2026-12-03: "Should the agent file a ticket when a caller leaves a callback
 * number but never gives a name?" Answer: "NO".
 *
 * This restates the standing rulings rather than adding a new one: "no name no
 * ticket" (2026-09-03) and "we should not be filing nameless tickets but we also
 * need to make sure that we did not get the name in transcripts nor did we
 * match the phone number to a patient on lookup" (2026-10-29, built as v171,
 * v180 and v182). The 2026-12-04 answer settles the open case those left: a
 * whole message WITH a callback number, no name anywhere on the call, and a
 * calling number that matches nobody. It files nothing, and a callback number
 * alone does not change that.
 *
 * THE CORPUS: the two calls of 2026-12-03 the question was asked about. Both
 * ran v288, both were heard, both hung up, neither has a ticket of any
 * provenance (call_logs.ticket_number is null, patient_found false):
 *   CA3655a2d6749751b7288ac35401e14c1d  surgery, 50 s: a referred new patient
 *                                       asks for a consult and gives a callback
 *                                       number in one breath, then hangs up.
 *   CAf2ce5eb2c84e17744fca210bbd6797ad  tech, 57 s: a pharmacy calls about a
 *                                       patient's urgent medication and leaves
 *                                       a number, naming nobody.
 *
 * The SIDs are real; every name, number and word below is synthetic.
 * Records is the one lane that files nameless by an earlier ruling (v73,
 * FILES_WITHOUT_A_NAME); this file does not touch it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
});
vi.mock('../../server/db', () => ({ db: {} }));
const findByPhone = vi.hoisted(() => vi.fn());
vi.mock('../services/patientVerification', () => ({ findByPhone }));

import { resetStatedNames } from '../tools/statedName';
import { resetVerifiedIdentities } from '../tools/verifiedIdentity';
import { runRequestSweep, type NumberLookup, type SweepFiler } from './sweepRunner';
import type { NameAsker } from './nameFromTheRecording';
import type { VoiceCallRecord } from './mediaStreamBridge';

type Slug = 'surgery' | 'tech';

const LANE: Record<Slug, string> = { surgery: 'surgery coordination', tech: 'clinical support' };

function record(callSid: string, slug: Slug, callerLines: string[]): VoiceCallRecord {
  return {
    callSid,
    streamSid: 'MZ0000000000000000000000000000000',
    slug,
    callerPhone: '+15555550100',
    dialedNumber: '+15555550199',
    outcome: 'caller_hangup',
    transcript: [
      `AGENT: Thank you for calling Azul Vision ${LANE[slug]}. All calls are being recorded for quality assurance purposes. How can I help you today?`,
      ...callerLines.map((l) => `CALLER: ${l}`),
    ].join('\n'),
    toolEvents: [],
    agentTurns: 1,
    interruptions: 0,
    startedAtMs: 1_000,
    endedAtMs: 55_000,
  };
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

/** Nobody on the call said a patient's name. */
const noName: NameAsker = async () => ({ firstName: null, lastName: null });
/** The calling number belongs to nobody in the person base (or to several people). */
const matchesNobody: NumberLookup & { asked: number; phones: (string | undefined)[] } = Object.assign(
  async (phone: string | undefined) => {
    matchesNobody.asked += 1;
    matchesNobody.phones.push(phone);
    return null;
  },
  { asked: 0, phones: [] as (string | undefined)[] },
);

const CORPUS: { sid: string; slug: Slug; lines: string[] }[] = [
  {
    sid: 'CA3655a2d6749751b7288ac35401e14c1d',
    slug: 'surgery',
    lines: [
      'Hi, my primary doctor referred me for a consultation, I am a new patient. You can call me back at five five five, five five five, zero one four two. Thank you.',
    ],
  },
  {
    sid: 'CAf2ce5eb2c84e17744fca210bbd6797ad',
    slug: 'tech',
    lines: [
      'Hi, this is the pharmacy calling about an urgent prescription for one of your patients.',
      'Please call us back at five five five, five five five, zero one seven seven.',
    ],
  },
];

beforeEach(() => {
  resetVerifiedIdentities();
  resetStatedNames();
  findByPhone.mockReset();
  matchesNobody.asked = 0;
  matchesNobody.phones = [];
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('ruling 2026-12-04: a callback number with no name files nothing', () => {
  it.each(CORPUS)('$sid ($slug) — files nothing, though the caller left a number', async ({ sid, slug, lines }) => {
    const f = filer();
    const out = await runRequestSweep(record(sid, slug, lines), f, noName, matchesNobody);
    expect(out).toEqual({ filed: false, reason: 'no-name' });
    expect(f.calls).toHaveLength(0);
    // The CALLING number was looked up (v182) and matched nobody; that is what
    // makes it nameless. Not the callback number the caller spoke, which differs.
    expect(matchesNobody.asked).toBe(1);
    expect(matchesNobody.phones).toEqual(['+15555550100']);
  });

  it('control: the same calls DO file when the number belongs to one patient (v182), so the skip above is the missing name and nothing else', async () => {
    const asked: (string | undefined)[] = [];
    const matchesOne: NumberLookup = async (phone) => {
      asked.push(phone);
      return { firstName: 'Dana', lastName: 'Whitfield' };
    };
    for (const { sid, slug, lines } of CORPUS) {
      const f = filer();
      const out = await runRequestSweep(record(sid, slug, lines), f, noName, matchesOne);
      expect(out.filed).toBe(true);
      expect(f.calls).toHaveLength(1);
    }
    expect(asked).toEqual(['+15555550100', '+15555550100']);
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
