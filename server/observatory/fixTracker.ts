/**
 * Fix tracker, I/O half: reads the voice repo's PRs from GitHub and the stored
 * daily briefs, and answers, per work-list category, which PR is fixing it and
 * how far along that PR is (see fixTracker.logic.ts for the rules).
 *
 * Needs OBSERVATORY_GITHUB_TOKEN: a fine-grained token on this repository only,
 * read-only (Pull requests, Contents, Actions, Metadata). Without it the
 * endpoint answers { configured: false } and the cards say so.
 * Results are cached for two minutes; the PR list is one call, and each open
 * linked PR costs three more.
 */
import { pool } from '../db';
import { deployedGithubRef, type GithubRef } from '../../src/runtime/buildIdentity';
import {
  ciStateFrom,
  effectSinceMerge,
  fixStatusFor,
  parseCodexReview,
  parseFixMarkers,
  pickPrForCategory,
  type CodexReview,
  type FixStatus,
  type PrFacts,
} from './fixTracker.logic';

const REPO = process.env.OBSERVATORY_GITHUB_REPO || 'wfabian31773/openai-realtime-api-voice-assistant-Remix';
const CACHE_MS = 2 * 60 * 1000;
/** Safety stop only; hitting it is reported as `partial`, never silent. */
const MAX_PAGES = 50;
const HYDRATE_CONCURRENCY = 4;
const CODEX_AUTHOR = 'github-actions[bot]';

export interface FixTrackerResponse {
  configured: boolean;
  repo: string;
  checkedAt: string;
  buildSha: string | null;
  error?: string;
  /** True if the PR list hit the page safety stop: some old fixes may be missing. */
  partial?: boolean;
  byCategory: Record<
    string,
    FixStatus & { effect: ReturnType<typeof effectSinceMerge> }
  >;
}

let cache: { at: number; key: string; body: FixTrackerResponse } | null = null;
const liveCache = new Map<string, boolean>();

async function gh<T>(path: string): Promise<T> {
  const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    headers: {
      Authorization: `Bearer ${process.env.OBSERVATORY_GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!r.ok) throw new Error(`GitHub ${r.status} on ${path.split('?')[0]}`);
  return (await r.json()) as T;
}

/** Follows `page=` until a short page; `complete` false if MAX_PAGES stopped it. */
async function allPages<T>(path: string): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  const sep = path.endsWith('?') ? '' : '&';
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await gh<T[]>(`${path}${sep}per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return { items, complete: true };
  }
  return { items, complete: false };
}

async function isLive(mergeSha: string, ref: GithubRef | null): Promise<boolean | null> {
  if (!ref) return null;
  const first = await liveAgainst(mergeSha, ref.sha, ref.exact);
  if (first === null) return null;
  if (first !== 'unresolvable' || !ref.fallback) return first === 'unresolvable' ? null : first;
  const second = await liveAgainst(mergeSha, ref.fallback.sha, false);
  return second === 'unresolvable' ? null : second;
}

/** 'unresolvable' = GitHub could not compare (e.g. a Replit workspace commit it never saw). */
async function liveAgainst(mergeSha: string, buildSha: string, exact: boolean): Promise<boolean | null | 'unresolvable'> {
  const key = `${mergeSha}..${buildSha}..${exact}`;
  if (liveCache.has(key)) return liveCache.get(key)!;
  try {
    const c = await gh<{ status: string }>(`/compare/${mergeSha}...${buildSha}`);
    const contained = c.status === 'ahead' || c.status === 'identical';
    // A base the build sits on proves containment, never absence: the workspace
    // may hold the fix on top of a stale origin/main (Codex, #597).
    const live = contained ? true : exact ? false : null;
    if (live !== null) liveCache.set(key, live);
    return live;
  } catch (err) {
    // Only a commit GitHub cannot resolve (404/422) earns the fallback; auth,
    // rate-limit and network failures read unknown without a second request.
    return /GitHub (404|422)\b/.test(err instanceof Error ? err.message : '') ? 'unresolvable' : null;
  }
}

/** What the PR list already says, with no extra GitHub calls. */
function listFacts(pr: any): PrFacts {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    state: pr.state,
    draft: !!pr.draft,
    merged: !!pr.merged_at,
    mergedAt: pr.merged_at ?? null,
    mergeCommitSha: pr.merge_commit_sha ?? null,
    headSha: pr.head?.sha ?? '',
    labels: (pr.labels ?? []).map((l: any) => String(l.name)),
    mergeableState: null,
    ci: 'missing',
    codexReviews: [],
    live: null,
  };
}

/** Adds what the card needs beyond the list: live state, or mergeability, CI and Codex. */
async function hydrate(listed: PrFacts, buildSha: GithubRef | null): Promise<PrFacts> {
  const base: PrFacts = { ...listed };
  const pr = { number: base.number };
  if (base.merged) {
    base.live = base.mergeCommitSha ? await isLive(base.mergeCommitSha, buildSha) : null;
    return base;
  }
  if (base.state !== 'open') return base;
  // Read the head from the detail call and key CI to it, so a push between the
  // list and this call can't pair a new commit with the old commit's results.
  const detail = await gh<any>(`/pulls/${pr.number}`);
  base.headSha = detail.head?.sha ?? base.headSha;
  base.draft = !!detail.draft;
  base.labels = (detail.labels ?? []).map((l: any) => String(l.name));
  base.state = detail.state === 'closed' ? 'closed' : 'open';
  base.merged = !!detail.merged_at;
  base.mergedAt = detail.merged_at ?? null;
  base.mergeCommitSha = detail.merge_commit_sha ?? base.mergeCommitSha;
  if (base.state !== 'open') return base;
  const [runs, reviews] = await Promise.all([
    gh<{ workflow_runs: any[] }>(`/actions/runs?head_sha=${base.headSha}&per_page=50`),
    allPages<any>(`/pulls/${pr.number}/reviews?`).then((r) => r.items),
  ]);
  base.mergeableState = detail.mergeable_state ?? null;
  base.ci = ciStateFrom(runs.workflow_runs ?? []);
  base.codexReviews = reviews
    .filter((r) => r.user?.login === CODEX_AUTHOR)
    .map((r) => parseCodexReview(r.body))
    .filter((r): r is CodexReview => r !== null);
  return base;
}

/** Fails per stored brief day for each category; a day without it counts 0. */
async function categoryTrends(keys: string[]): Promise<Map<string, Array<{ d: string; fails: number }>>> {
  const out = new Map<string, Array<{ d: string; fails: number }>>();
  const { rows } = await pool.query(
    `SELECT brief_date::text AS d, payload->'categories' AS cats,
            (payload->'sage') ? 'error' AS sage_missing
       FROM observatory_daily_briefs
      WHERE brief_date >= (now() - interval '60 days')::date
      ORDER BY brief_date`,
  );
  for (const k of keys) out.set(k, []);
  for (const r of rows as Array<{ d: string; cats: Array<{ key: string; fails: number }> | null; sage_missing: boolean }>) {
    const byKey = new Map((r.cats ?? []).map((c) => [c.key, c.fails] as const));
    for (const k of keys) {
      // A day the brief could not read SAGE says nothing about sage:* categories:
      // skip it rather than count it as zero (a false improvement).
      if (k.startsWith('sage:') && r.sage_missing && !byKey.has(k)) continue;
      out.get(k)!.push({ d: r.d, fails: byKey.get(k) ?? 0 });
    }
  }
  return out;
}

export async function fixTracker(categoryKeys: string[]): Promise<FixTrackerResponse> {
  // A GitHub commit the running build contains (see deployedGithubRef).
  const buildSha = deployedGithubRef();
  const head = { repo: REPO, checkedAt: new Date().toISOString(), buildSha: buildSha?.sha ?? null };
  if (!process.env.OBSERVATORY_GITHUB_TOKEN) {
    return { ...head, configured: false, byCategory: {} };
  }
  const keyOf = [...categoryKeys].sort().join('|');
  if (cache && Date.now() - cache.at < CACHE_MS && cache.key === keyOf) {
    return cache.body;
  }
  try {
    // Every PR, not just the latest 100: an old merged fix must still speak for its category.
    const { items: list, complete } = await allPages<any>(`/pulls?state=all&sort=updated&direction=desc`);
    const linked = list
      .map((pr) => ({ pr, markers: parseFixMarkers(pr.body) }))
      .filter((x) => x.markers.length > 0);
    const listed = linked.map((x) => ({ facts: listFacts(x.pr), markers: x.markers }));
    // Pick each category's PR from list data first, then fetch details only for the
    // picked ones, a few at a time, so old fixes cost nothing and bursts stay small.
    const picked = new Map<string, PrFacts | null>();
    for (const key of categoryKeys) picked.set(key, pickPrForCategory(key, listed));
    const toHydrate = [...new Map([...picked.values()].filter((p): p is PrFacts => !!p).map((p) => [p.number, p])).values()];
    const hydrated = new Map<number, PrFacts>();
    for (let i = 0; i < toHydrate.length; i += HYDRATE_CONCURRENCY) {
      const batch = await Promise.all(toHydrate.slice(i, i + HYDRATE_CONCURRENCY).map((p) => hydrate(p, buildSha)));
      for (const f of batch) hydrated.set(f.number, f);
    }
    const trends = await categoryTrends(categoryKeys).catch(() => new Map());
    const byCategory: FixTrackerResponse['byCategory'] = {};
    for (const key of categoryKeys) {
      const choice = picked.get(key);
      const status = fixStatusFor(choice ? hydrated.get(choice.number) ?? choice : null);
      byCategory[key] = { ...status, effect: effectSinceMerge(trends.get(key) ?? [], status.mergedAt) };
    }
    const body: FixTrackerResponse = { ...head, configured: true, partial: !complete, byCategory };
    cache = { at: Date.now(), key: keyOf, body };
    return body;
  } catch (err) {
    return { ...head, configured: true, error: err instanceof Error ? err.message : String(err), byCategory: {} };
  }
}

/** Every category key in any stored brief: the day picker can show any of them. */
export async function recentCategoryKeys(): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT c->>'key' AS key
       FROM observatory_daily_briefs b, jsonb_array_elements(b.payload->'categories') c`,
  );
  return rows.map((r: any) => r.key).filter(Boolean).sort();
}
