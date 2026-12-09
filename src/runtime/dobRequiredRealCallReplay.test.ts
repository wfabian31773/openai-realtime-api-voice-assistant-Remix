/**
 * OPT-IN REPLAY OF REAL CALLS (not run in CI).
 *
 * Run with VF10_REPLAY_DIR set to a PRIVATE folder holding `sweep-input.json`
 * (one row per call: sid, slug, kind, transcript, first, last, chart). The
 * transcripts are PHI, so the folder lives outside git and is deleted after
 * the run. The test writes `${VF10_REPLAY_OUT}` (default `sweep-out.json`) in
 * the same folder: per call, did the sweep file, and with which date of birth
 * / department. Run it once in a checkout of the old code and once in the new
 * one, then diff the two outputs by call id. Ids and counts go in the PR; the
 * folder never does.
 *
 * VF10_NO_CHART=1 leaves the chart's date out, so the run shows what the call's own words carry.
 *
 * The stubs exercise the date-of-birth stage only: the request reader always
 * answers "a request" and the name is the one the real ticket carried.
 */
import { describe, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

const dir = process.env.VF10_REPLAY_DIR;
const suite = dir ? describe : describe.skip;

interface In { sid: string; slug: string; kind: string; transcript: string; first: string; last: string; chart: { first: string; last: string; dob: string } | null }

suite('replay: the request sweep over real calls', () => {
  it('writes one outcome per call', async () => {
    const rows = JSON.parse(readFileSync(join(dir!, 'sweep-input.json'), 'utf8')) as In[];
    const out: Record<string, unknown>[] = [];
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const r of rows) {
      resetStatedNames();
      resetVerifiedIdentities();
      resetSpokenDobs();
      // A call whose ticket carried no name gets a placeholder, so it reaches the date-of-birth stage in both runs.
      noteStatedNameFromArgs('lookup_patient', { call_sid: r.sid, first_name: r.first || 'Replay', last_name: r.last || 'Caller' });
      if (r.chart && !process.env.VF10_NO_CHART) rememberVerifiedIdentity(r.sid, { firstName: r.chart.first, lastName: r.chart.last, dateOfBirth: r.chart.dob, certain: true } as never);
      const calls: Record<string, unknown>[] = [];
      const file = (async (t: unknown) => {
        calls.push(t as Record<string, unknown>);
        return { success: true, ticketNumber: 'VA-REPLAY' };
      }) as SweepFiler;
      const rec = {
        callSid: r.sid, streamSid: 'MZ0000000000000000000000000000000', slug: r.slug,
        callerPhone: '+15555550100', dialedNumber: '+15555550199', outcome: 'caller_hangup',
        transcript: r.transcript, toolEvents: [], agentTurns: 4, interruptions: 0, startedAtMs: 1_000, endedAtMs: 91_000,
      } as unknown as VoiceCallRecord;
      let o: { filed?: boolean; reason?: string } = {};
      try {
        o = await runRequestSweep(rec, file, async () => null, async () => null, async () => ({ request: 'Asking when a recent order will arrive.' }), () => {});
      } catch (e) {
        o = { filed: false, reason: `threw:${(e as Error).message.slice(0, 40)}` };
      }
      const t = calls[0] ?? {};
      out.push({
        sid: r.sid, slug: r.slug, kind: r.kind, filed: !!o.filed, reason: o.reason ?? null,
        dob: t.patientBirthYear ? `${t.patientBirthYear}-${t.patientBirthMonth}-${t.patientBirthDay}` : null,
        dept: t.departmentId ?? null, urgent: t.urgent ?? null, prio: t.priority ?? null,
        note: typeof t.staffNote === 'string' && t.staffNote.includes('caller said') ? 'spoken' : null,
      });
    }
    writeFileSync(join(dir!, process.env.VF10_REPLAY_OUT || 'sweep-out.json'), JSON.stringify(out));
  }, 600_000);
});
