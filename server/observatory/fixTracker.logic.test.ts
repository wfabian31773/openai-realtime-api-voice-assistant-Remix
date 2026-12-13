import { describe, it, expect } from 'vitest';
import {
  ciStateFrom,
  consecutiveMajorRounds,
  effectSinceMerge,
  fixStatusFor,
  markerCovers,
  parseCodexReview,
  parseFixMarkers,
  pickPrForCategory,
  type PrFacts,
} from './fixTracker.logic';

/**
 * Wayne 2026-12-13: every Observatory finding gets a fix PR with a status in
 * real time, and a PR is "fully clean" only when Codex majors are resolved,
 * there are no conflicts and CI is green. Each block is written so that
 * loosening the rule turns it red.
 */

const HEAD = 'a'.repeat(40);
const codex = (sha: string, lines: string[], verdict = lines.length ? 'CHANGES' : 'CLEAN') =>
  parseCodexReview([`Codex review of head ${sha}`, '', ...(lines.length ? lines : ['No findings.']), '', `VERDICT: ${verdict}`].join('\n'))!;

function pr(over: Partial<PrFacts> = {}): PrFacts {
  return {
    number: 600,
    title: 'fix',
    url: 'https://github.com/x/y/pull/600',
    state: 'open',
    draft: false,
    merged: false,
    mergedAt: null,
    mergeCommitSha: null,
    headSha: HEAD,
    labels: [],
    mergeableState: 'clean',
    ci: 'green',
    codexReviews: [codex(HEAD, [])],
    live: null,
    ...over,
  };
}

describe('the PR body is the link from a finding to its fix', () => {
  it('reads Observatory-Fix lines, case-insensitive, deduped', () => {
    const body = 'Summary\n\nObservatory-Fix: clinical-tech-support:question_repetition\nobservatory-fix: Question_Repetition\nObservatory-Fix: question_repetition\n';
    expect(parseFixMarkers(body)).toEqual(['clinical-tech-support:question_repetition', 'question_repetition']);
  });
  it('ignores a marker mentioned inside a sentence', () => {
    expect(parseFixMarkers('we could add an Observatory-Fix: foo line later')).toEqual([]);
  });
  it('a bare grader covers that check on every agent, a full key only its own agent', () => {
    expect(markerCovers('question_repetition', 'pcp-support:question_repetition')).toBe(true);
    expect(markerCovers('question_repetition', 'pcp-support:emergency_handling')).toBe(false);
    expect(markerCovers('pcp-support:question_repetition', 'medical-records:question_repetition')).toBe(false);
  });
});

describe('Codex review bodies', () => {
  it('parses head, findings and verdict as the workflow posts them', () => {
    const r = codex(HEAD, ['- [P1] src/a.ts:10 - breaks paging', '- [P2] src/b.ts:3 - nit-ish']);
    expect(r.headSha).toBe(HEAD);
    expect(r.findings.map((f) => f.severity)).toEqual(['P1', 'P2']);
    expect(r.verdict).toBe('CHANGES');
  });
  it('a P1 written in a form the line parser misses still counts as a major', () => {
    const r = parseCodexReview(`Codex review of head ${HEAD}\n\n1. [P1] src/a.ts:10: breaks paging\n- [P2] src/b.ts:3 - minor\n\nVERDICT: CHANGES`)!;
    expect(fixStatusFor(pr({ codexReviews: [r] })).stage).toBe('blocked');
  });
  it('is not fooled by a human comment', () => {
    expect(parseCodexReview('Codex round 2, both P2s fixed')).toBeNull();
  });
});

describe('fully clean = Codex majors resolved, no conflicts, CI green', () => {
  it('all three hold: clean, the loop merges it', () => {
    expect(fixStatusFor(pr()).stage).toBe('clean_merge');
  });
  it('a P1 at the head blocks', () => {
    const s = fixStatusFor(pr({ codexReviews: [codex(HEAD, ['- [P1] src/a.ts:1 - x'])] }));
    expect(s.stage).toBe('blocked');
    expect(s.blockers.join()).toMatch(/1 Codex major finding open/);
  });
  it('a P2 alone does not block (majors are P0/P1), even under VERDICT: CHANGES, but the card says it is there', () => {
    const s = fixStatusFor(pr({ codexReviews: [codex(HEAD, ['- [P2] src/a.ts:1 - x'])] }));
    expect(s.codex?.minors).toBe(1);
    expect(s.stage).toBe('clean_merge');
    expect(s.summary).toMatch(/1 minor Codex finding open, not blocking/);
  });
  it('a P1 on an older commit does not count once the head is reviewed clean', () => {
    const s = fixStatusFor(pr({ codexReviews: [codex('b'.repeat(40), ['- [P1] src/a.ts:1 - x']), codex(HEAD, [])] }));
    expect(s.stage).toBe('clean_merge');
  });
  it('no Codex review of the head yet is not clean', () => {
    expect(fixStatusFor(pr({ codexReviews: [codex('b'.repeat(40), [])] })).stage).toBe('blocked');
  });
  it('GitHub still computing mergeability is not clean', () => {
    expect(fixStatusFor(pr({ mergeableState: 'unknown' })).stage).toBe('blocked');
    expect(fixStatusFor(pr({ mergeableState: null })).stage).toBe('blocked');
    expect(fixStatusFor(pr({ mergeableState: 'unstable' })).stage).toBe('clean_merge');
  });
  it('VERDICT: CHANGES with no readable finding blocks (malformed Codex output)', () => {
    const malformed = parseCodexReview(`Codex review of head ${HEAD}\n\nsomething odd\n\nVERDICT: CHANGES`)!;
    expect(fixStatusFor(pr({ codexReviews: [malformed] })).blockers.join()).toMatch(/could not be read/);
  });
  it('a review with no verdict line blocks', () => {
    const r = parseCodexReview(`Codex review of head ${HEAD}\n\nNo findings.`)!;
    expect(r.verdict).toBeNull();
    expect(fixStatusFor(pr({ codexReviews: [r] })).stage).toBe('blocked');
  });
  it('only the final line is the verdict', () => {
    const r = parseCodexReview(`Codex review of head ${HEAD}\n\nVERDICT: CLEAN\nstray text\n\nVERDICT: CHANGES`)!;
    expect(r.verdict).toBe('CHANGES');
    expect(fixStatusFor(pr({ codexReviews: [r] })).stage).toBe('blocked');
  });
  it('codex-override does not waive an unreadable review', () => {
    const r = parseCodexReview(`Codex review of head ${HEAD}\n\nNo findings.`)!;
    expect(fixStatusFor(pr({ codexReviews: [r], labels: ['codex-override'] })).stage).toBe('blocked');
  });
  it('conflicts block', () => {
    expect(fixStatusFor(pr({ mergeableState: 'dirty' })).blockers).toContain('merge conflicts with main');
  });
  it('red, running or missing CI blocks', () => {
    for (const ci of ['red', 'pending', 'missing'] as const) expect(fixStatusFor(pr({ ci })).stage).toBe('blocked');
  });
  it('codex-override waives majors but not conflicts or CI', () => {
    const majors = [codex(HEAD, ['- [P1] src/a.ts:1 - far-fetched'])];
    expect(fixStatusFor(pr({ codexReviews: majors, labels: ['codex-override'] })).stage).toBe('clean_merge');
    expect(fixStatusFor(pr({ codexReviews: majors, labels: ['codex-override'], ci: 'red' })).stage).toBe('blocked');
  });
  it('needs-wayne turns clean into "waiting on Wayne"', () => {
    expect(fixStatusFor(pr({ labels: ['needs-wayne'] })).stage).toBe('clean_wayne');
  });
  it('says when Codex has repeated majors three rounds running', () => {
    const rounds = ['c', 'd', 'a'].map((ch) => codex(ch.repeat(40), ['- [P1] src/a.ts:1 - again']));
    expect(consecutiveMajorRounds(rounds)).toBe(3);
    expect(fixStatusFor(pr({ codexReviews: rounds })).summary).toMatch(/3 rounds running/);
  });
});

describe('stages before and after review', () => {
  it('no PR: the loop owes one', () => {
    expect(fixStatusFor(null).stage).toBe('none');
  });
  it('draft, closed, merged, live', () => {
    expect(fixStatusFor(pr({ draft: true })).stage).toBe('draft');
    expect(fixStatusFor(pr({ state: 'closed' })).stage).toBe('closed');
    expect(fixStatusFor(pr({ state: 'closed', merged: true, live: false })).stage).toBe('merged');
    expect(fixStatusFor(pr({ state: 'closed', merged: true, live: true })).stage).toBe('live');
  });
  it('an unknown build is not reported as "not live"', () => {
    expect(fixStatusFor(pr({ state: 'closed', merged: true, live: null })).stage).toBe('merged_unknown');
  });
  it('an open PR speaks for the category before a merged one', () => {
    const open = pr({ number: 601 });
    const merged = pr({ number: 650, state: 'closed', merged: true });
    const picked = pickPrForCategory('a:question_repetition', [
      { facts: merged, markers: ['question_repetition'] },
      { facts: open, markers: ['a:question_repetition'] },
    ]);
    expect(picked?.number).toBe(601);
  });
});

describe('CI state', () => {
  it('reads the newest CI run only, ignoring the Codex workflow', () => {
    const runs = [
      { name: 'CI', status: 'completed', conclusion: 'failure', created_at: '2026-12-13T01:00:00Z' },
      { name: 'CI', status: 'completed', conclusion: 'success', created_at: '2026-12-13T02:00:00Z' },
      { name: 'Codex PR review', status: 'completed', conclusion: 'failure', created_at: '2026-12-13T03:00:00Z' },
    ];
    expect(ciStateFrom(runs)).toBe('green');
    expect(ciStateFrom([])).toBe('missing');
  });
});

describe('did the fix move the number', () => {
  const trend = ['01', '02', '03', '04', '05', '06', '07', '08'].map((d, i) => ({ d: `2026-12-${d}`, fails: i < 4 ? 6 : 1 }));
  it('compares mean fails before and after the merge day', () => {
    expect(effectSinceMerge(trend, '2026-12-04T15:00:00Z')).toEqual({ before: 6, after: 1, daysBefore: 3, daysAfter: 3 });
  });
  it('uses equal windows on both sides', () => {
    const t = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11'].map((d, i) => ({ d: `2026-12-${d}`, fails: i < 4 ? 10 : i < 7 ? 4 : 0 }));
    // merge on the 8th: 7 days before (10,10,10,10,4,4,4), 3 after (0,0,0); compare the last 3 before.
    expect(effectSinceMerge(t, '2026-12-08T12:00:00Z')).toEqual({ before: 4, after: 0, daysBefore: 3, daysAfter: 3 });
  });
  it('waits for three days after the merge before saying anything', () => {
    expect(effectSinceMerge(trend, '2026-12-06T15:00:00Z')).toBeNull();
  });
});
