/**
 * OPT-IN SCAN OF REAL CALLS (not run in CI): the strict ask-window reader that
 * shipped before v301 against the whole-call reader, per call, with the date on
 * the real ticket beside them when there was one. VF10_REPLAY_DIR points at a
 * private folder with `tool-input.json` (see dobRequiredRealToolReplay.test.ts).
 * Output `reader-out.json` holds ids, lines and read/not-read/agree flags only.
 */
import { describe, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dobAnywhereInCall, dobFromCallerAnswer } from './spokenDob';

const dir = process.env.VF10_REPLAY_DIR;
const suite = dir ? describe : describe.skip;

suite('scan: the whole-call reader over real calls', () => {
  it('writes one row per call', () => {
    const rows = JSON.parse(readFileSync(join(dir!, 'sweep-input.json'), 'utf8')) as Array<{ sid: string; slug: string; kind: string; transcript: string; chart: { dob: string } | null }>;
    const tools = JSON.parse(readFileSync(join(dir!, 'tool-input.json'), 'utf8')) as typeof rows;
    const seen = new Set<string>();
    const out: Record<string, unknown>[] = [];
    for (const r of [...rows, ...tools]) {
      if (seen.has(r.sid)) continue;
      seen.add(r.sid);
      const lines = r.transcript.split('\n').filter(Boolean);
      const strict = dobFromCallerAnswer(lines) ?? null;
      const whole = dobAnywhereInCall(lines) ?? null;
      out.push({ sid: r.sid, slug: r.slug, kind: r.kind, strict, whole, ticket: r.chart?.dob ?? null });
    }
    writeFileSync(join(dir!, 'reader-out.json'), JSON.stringify(out));
  });
});
