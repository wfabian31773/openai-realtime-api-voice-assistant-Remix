/**
 * Fix tracker, pure half. Wayne 2026-12-13: "We can't ignore what we find and
 * just record it ... along with each issue found, there should be a solution
 * attached to a PR with a status on the fix in real time."
 *
 * The link from a work-list category to its fix is a line in the PR body:
 *
 *     Observatory-Fix: clinical-tech-support:question_repetition
 *     Observatory-Fix: question_repetition        (every agent with that check)
 *
 * so the PR is the record and nothing has to be registered twice.
 *
 * "Fully clean" is Wayne's definition, verbatim in spirit: every Codex major
 * finding resolved, no merge conflicts, CI green. A clean PR is merged, or
 * presented to Wayne when it carries the `needs-wayne` label. When Codex
 * keeps raising far-fetched majors round after round, Wayne (or the loop on
 * his ruling) adds `codex-override` and the majors stop blocking.
 */

export const FIX_MARKER_RE = /^\s*Observatory-Fix:\s*([A-Za-z0-9_.:\-]+)\s*$/gim;
/** Codex severities that block a merge. P2/P3 are shown but do not block. */
export const MAJOR_SEVERITIES = new Set(['P0', 'P1']);
export const OVERRIDE_LABEL = 'codex-override';
export const NEEDS_WAYNE_LABEL = 'needs-wayne';
/** The workflow whose result is "CI" (.github/workflows/ci.yml `name:`). */
export const CI_WORKFLOW_NAME = 'CI';
/** Majors on this many consecutive Codex rounds: say it may be time to override. */
export const REPEATING_ROUNDS = 3;

export function parseFixMarkers(body: string | null | undefined): string[] {
  if (!body) return [];
  const out = new Set<string>();
  for (const m of body.matchAll(FIX_MARKER_RE)) out.add(m[1].toLowerCase());
  return [...out];
}

/** Does a marker name this category? A bare grader names it on every agent. */
export function markerCovers(marker: string, categoryKey: string): boolean {
  const key = categoryKey.toLowerCase();
  if (marker === key) return true;
  if (!marker.includes(':')) return key.endsWith(`:${marker}`);
  return false;
}

export interface CodexFinding {
  severity: string;
  location: string;
  text: string;
}
export interface CodexReview {
  headSha: string;
  findings: CodexFinding[];
  verdict: 'CLEAN' | 'CHANGES' | null;
}

const CODEX_HEAD_RE = /Codex review of head ([0-9a-f]{7,40})/;
const CODEX_FINDING_RE = /^\s*-\s*\[(P\d)\]\s*([^\s]+)\s*-\s*(.+)$/gm;

/** Reads the body the codex-review workflow posts; null if it is not one. */
export function parseCodexReview(body: string | null | undefined): CodexReview | null {
  if (!body) return null;
  const head = CODEX_HEAD_RE.exec(body);
  if (!head) return null;
  const findings: CodexFinding[] = [];
  for (const m of body.matchAll(CODEX_FINDING_RE)) {
    findings.push({ severity: m[1], location: m[2], text: m[3].trim() });
  }
  // A P0/P1 tag the line format did not match is still a major: count it, never drop it.
  const rawMajors = (body.match(/\[P[01]\]/g) ?? []).length;
  const parsedMajors = findings.filter((f) => MAJOR_SEVERITIES.has(f.severity)).length;
  for (let i = parsedMajors; i < rawMajors; i++) {
    findings.push({ severity: 'P1', location: '?', text: 'Codex major finding in a form the tracker could not read' });
  }
  // Only the last non-empty line is the verdict (the workflow appends CHANGES there).
  const lastLine = body.trim().split('\n').pop()?.trim() ?? '';
  const v = /^VERDICT:\s*(CLEAN|CHANGES)$/.exec(lastLine);
  return { headSha: head[1], findings, verdict: v ? (v[1] as 'CLEAN' | 'CHANGES') : null };
}

export type CiState = 'green' | 'red' | 'pending' | 'missing';

/** Latest CI workflow run for the head; a re-run supersedes the earlier one. */
export function ciStateFrom(
  runs: Array<{ name: string; status: string; conclusion: string | null; created_at?: string }>,
): CiState {
  const ci = runs
    .filter((r) => r.name === CI_WORKFLOW_NAME)
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
  const latest = ci[0];
  if (!latest) return 'missing';
  if (latest.status !== 'completed') return 'pending';
  return latest.conclusion === 'success' ? 'green' : 'red';
}

export type FixStage =
  | 'none' // nothing filed: the loop owes a PR
  | 'draft' // being written (Codex does not review drafts)
  | 'blocked' // open, not clean yet
  | 'clean_merge' // clean: the loop merges it
  | 'clean_wayne' // clean: waiting on Wayne's decision
  | 'merged' // merged, not in the running build yet
  | 'merged_unknown' // merged; the running build could not be checked
  | 'live' // in the running build
  | 'closed'; // closed without merging

export interface PrFacts {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  headSha: string;
  labels: string[];
  /** GitHub mergeable_state: 'dirty' means conflicts. */
  mergeableState: string | null;
  ci: CiState;
  /** Codex reviews oldest first. */
  codexReviews: CodexReview[];
  /** null = unknown (no build SHA, or the compare failed). */
  live: boolean | null;
}

export interface FixStatus {
  stage: FixStage;
  pr: { number: number; title: string; url: string } | null;
  blockers: string[];
  codex: { reviewedHead: boolean; majors: number; minors: number; majorRounds: number; overridden: boolean } | null;
  ci: CiState | null;
  conflicts: boolean | null;
  mergedAt: string | null;
  /** One sentence for the card. */
  summary: string;
}

/** How many of the latest consecutive Codex rounds carried a major. */
export function consecutiveMajorRounds(reviews: CodexReview[]): number {
  let n = 0;
  for (let i = reviews.length - 1; i >= 0; i--) {
    if (reviews[i].findings.some((f) => MAJOR_SEVERITIES.has(f.severity))) n++;
    else break;
  }
  return n;
}

export function fixStatusFor(pr: PrFacts | null): FixStatus {
  const empty = { codex: null, ci: null, conflicts: null, mergedAt: null, blockers: [] as string[] };
  if (!pr) return { ...empty, stage: 'none', pr: null, summary: 'No fix PR yet. The fix loop owes one.' };
  const ref = { number: pr.number, title: pr.title, url: pr.url };

  if (pr.merged) {
    const stage: FixStage = pr.live ? 'live' : pr.live === false ? 'merged' : 'merged_unknown';
    const summary = pr.live
      ? `PR #${pr.number} is merged and live.`
      : pr.live === false
        ? `PR #${pr.number} is merged, not live yet: it needs a publish.`
        : `PR #${pr.number} is merged; can't tell yet whether the running build has it.`;
    return { ...empty, stage, pr: ref, mergedAt: pr.mergedAt, summary };
  }
  if (pr.state === 'closed') {
    return { ...empty, stage: 'closed', pr: ref, summary: `PR #${pr.number} was closed without merging. The fix loop owes a new one.` };
  }
  if (pr.draft) {
    return { ...empty, stage: 'draft', pr: ref, ci: pr.ci, summary: `PR #${pr.number} is a draft being written.` };
  }

  const atHead = pr.codexReviews.filter((r) => pr.headSha.startsWith(r.headSha) || r.headSha.startsWith(pr.headSha));
  const latest = atHead[atHead.length - 1] ?? null;
  const overridden = pr.labels.includes(OVERRIDE_LABEL);
  const majors = latest ? latest.findings.filter((f) => MAJOR_SEVERITIES.has(f.severity)).length : 0;
  const minors = latest ? latest.findings.length - majors : 0;
  const majorRounds = consecutiveMajorRounds(pr.codexReviews);
  const conflicts = pr.mergeableState === 'dirty';
  // GitHub answers unknown/null while it is still computing mergeability: not clean yet.
  const mergeUnknown = pr.mergeableState == null || pr.mergeableState === 'unknown';
  // The workflow writes VERDICT: CHANGES when Codex's output was malformed; with no
  // finding we can read, that verdict is unexplained and must block.
  const unreadable =
    !!latest && (latest.verdict === null || (latest.verdict === 'CHANGES' && latest.findings.length === 0));

  const blockers: string[] = [];
  if (conflicts) blockers.push('merge conflicts with main');
  else if (mergeUnknown) blockers.push('GitHub is still checking for conflicts');
  if (pr.ci === 'red') blockers.push('CI is red');
  else if (pr.ci === 'pending') blockers.push('CI is running');
  else if (pr.ci === 'missing') blockers.push('CI has not run on the latest commit');
  if (!latest) blockers.push('Codex has not reviewed the latest commit');
  else if (unreadable && !overridden) blockers.push('the Codex review could not be read (no verdict, or changes with no readable finding)');
  else if (majors > 0 && !overridden) {
    blockers.push(`${majors} Codex major finding${majors === 1 ? '' : 's'} open`);
  }

  const codex = { reviewedHead: !!latest, majors, minors, majorRounds, overridden };
  const base = { pr: ref, blockers, codex, ci: pr.ci, conflicts, mergedAt: null };
  if (blockers.length) {
    const repeat =
      majorRounds >= REPEATING_ROUNDS && !overridden
        ? ` Codex has raised majors ${majorRounds} rounds running: if they are far-fetched, override and merge.`
        : '';
    return { ...base, stage: 'blocked', summary: `PR #${pr.number}: ${blockers.join(', ')}.${repeat}` };
  }
  // P2/P3 do not block (Wayne: "codex major findings"), even under VERDICT: CHANGES,
  // but the card says they are there so nobody reads clean as "no findings".
  const minorNote = minors > 0 ? ` (${minors} minor Codex finding${minors === 1 ? '' : 's'} open, not blocking)` : '';
  if (pr.labels.includes(NEEDS_WAYNE_LABEL)) {
    return { ...base, stage: 'clean_wayne', summary: `PR #${pr.number} is fully clean and waiting on Wayne's decision${minorNote}.` };
  }
  return { ...base, stage: 'clean_merge', summary: `PR #${pr.number} is fully clean: ready to merge${minorNote}.` };
}

/**
 * Which PR speaks for a category: an open one first (newest), then the newest
 * merged one, then the newest closed one.
 */
export function pickPrForCategory(categoryKey: string, prs: Array<{ facts: PrFacts; markers: string[] }>): PrFacts | null {
  const mine = prs.filter((p) => p.markers.some((m) => markerCovers(m, categoryKey))).map((p) => p.facts);
  const newest = (xs: PrFacts[]) => xs.sort((a, b) => b.number - a.number)[0] ?? null;
  return (
    newest(mine.filter((p) => p.state === 'open')) ??
    newest(mine.filter((p) => p.merged)) ??
    newest(mine.filter((p) => p.state === 'closed'))
  );
}

/**
 * Did the fix move the number? Mean daily fails over the days before the
 * merge vs the days after it (same window length, at most `window` each).
 * null until there are at least `minAfter` days after the merge.
 */
export function effectSinceMerge(
  trend: Array<{ d: string; fails: number }>,
  mergedAt: string | null,
  window = 7,
  minAfter = 3,
): { before: number; after: number; daysBefore: number; daysAfter: number } | null {
  if (!mergedAt) return null;
  const mergeDay = mergedAt.slice(0, 10);
  const sorted = [...trend].sort((a, b) => a.d.localeCompare(b.d));
  const allBefore = sorted.filter((r) => r.d < mergeDay);
  const allAfter = sorted.filter((r) => r.d > mergeDay);
  const n = Math.min(window, allBefore.length, allAfter.length);
  if (allAfter.length < minAfter || n === 0) return null;
  // Equal windows: the n days just before the merge vs the first n days after.
  const before = allBefore.slice(-n);
  const after = allAfter.slice(0, n);
  const mean = (xs: typeof sorted) => Math.round((xs.reduce((a, r) => a + r.fails, 0) / xs.length) * 10) / 10;
  return { before: mean(before), after: mean(after), daysBefore: before.length, daysAfter: after.length };
}
