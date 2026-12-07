/**
 * WHAT EVERY AGENT SESSION LOADS, AND WHAT IT CAN TRUST, IS CHECKED HERE.
 *
 * These replace prose rules that did not hold:
 *   - "Keep CLAUDE.md short": it grew to 1.6 MB and every session that opened
 *     the repo failed with context_exceeded (2026-12-02).
 *   - The SessionStart hook printed docs/observatory/STATE-OF-PLAY.md (100 KB,
 *     ~25k tokens) into every session. In the 2026-12-05 ablation (18 blinded
 *     runs), agents given it and every other doc scored no better than agents
 *     given a 333-byte CLAUDE.md. The hook was removed.
 *   - "Where things are" tables pointing at files that had moved.
 *   - "No Vapi" and "PHI never in git", now checked against the tree itself.
 */
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';

const ROOT_BUDGET_BYTES = 6_000;
const HOOK_BUDGET_BYTES = 6_000;

const claudeMd = readFileSync('CLAUDE.md', 'utf8');

describe('what loads into every session stays small', () => {
  it(`root CLAUDE.md is under ${ROOT_BUDGET_BYTES} bytes`, () => {
    expect(statSync('CLAUDE.md').size).toBeLessThan(ROOT_BUDGET_BYTES);
  });

  it(`the SessionStart hooks print under ${HOOK_BUDGET_BYTES} bytes`, () => {
    if (!existsSync('.claude/settings.json')) return;
    const settings = JSON.parse(readFileSync('.claude/settings.json', 'utf8'));
    const commands: string[] = (settings.hooks?.SessionStart ?? []).flatMap((h: any) =>
      (h.hooks ?? []).map((x: any) => x.command).filter(Boolean),
    );
    const printed = commands.map((c) => execSync(c, { encoding: 'utf8', shell: '/bin/bash' })).join('');
    expect(Buffer.byteLength(printed)).toBeLessThan(HOOK_BUDGET_BYTES);
  });
});

/** A code span naming a repo path or a command; anything else in backticks is checked. */
const EXEMPT_SPAN = /^`((src|docs|server|shared|scripts|\.agents|\.claude|\.github)\/[\w./*-]+|(npx|node|npm) [^`]+)`$/;

describe('CLAUDE.md states rules, not history', () => {
  // History in CLAUDE.md is how it grew to 1.6 MB: every fix appended its own
  // dated paragraph. Dates, version markers and PR numbers go in commits.
  // Only code spans that name a path or a command are exempt (a test file can
  // carry a date in its name); `v281` or `#558` in backticks is still history.
  const withoutPaths = claudeMd.replace(/`[^`]*`/g, (span) => (EXEMPT_SPAN.test(span) ? '' : span));
  it.each([
    ['a date', /\b20\d\d-\d\d-\d\d\b/],
    ['a version marker', /\bv\d{2,}\b/],
    ['a PR number', /(^|[\s`(])#\d{2,}\b/],
  ])('has no %s', (_what, re) => {
    expect(withoutPaths.match(re)?.[0]).toBeUndefined();
  });
  it('still sees history inside a code span', () => {
    for (const s of ['`v281`', '`#558`', '`2026-12-07`', '`v281/v282`']) {
      const stripped = s.replace(/`[^`]*`/g, (span) => (EXEMPT_SPAN.test(span) ? '' : span));
      expect(stripped).toBe(s);
    }
    expect(/(^|[\s`(])#\d{2,}\b/.test('Fixed in `#558`')).toBe(true);
    expect(/\bv\d{3}\b/.test('since `v281`')).toBe(true);
  });
});

describe('every path CLAUDE.md names exists', () => {
  const named = [...claudeMd.matchAll(/`((?:src|docs|server|shared|scripts|\.agents|\.claude)\/[^`\s*]+)`/g)].map(
    (m) => m[1],
  );
  it('names at least one path (the check is not vacuous)', () => {
    expect(named.length).toBeGreaterThan(0);
  });
  it.each(named)('%s', (p) => {
    expect(existsSync(p), `CLAUDE.md points at ${p}, which does not exist`).toBe(true);
  });
});

describe('standing rules that are facts about the tree', () => {
  it('no Vapi: no dependency and no import', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(deps.filter((d) => /vapi/i.test(d))).toEqual([]);
    const imports = execSync(
      `git grep -lE "from ['\\"][^'\\"]*vapi|require\\(['\\"][^'\\"]*vapi" -- src server shared client/src || true`,
      { encoding: 'utf8' },
    ).trim();
    expect(imports).toBe('');
  });

  it('PHI never enters git: the corpus folders are ignored and nothing in them is tracked', () => {
    const ignore = readFileSync('.gitignore', 'utf8');
    for (const dir of ['replay-corpus/', 'replay-out/']) {
      expect(ignore, `${dir} must be gitignored`).toContain(dir);
    }
    const tracked = execSync('git ls-files -- replay-corpus replay-out', { encoding: 'utf8' }).trim();
    expect(tracked, 'a file under the PHI corpus folders is tracked').toBe('');
  });
});
