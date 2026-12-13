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
import { deployedBuildSha } from '../../src/runtime/buildIdentity';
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

async function isLive(mergeSha: string, buildSha: string | null): Promise<boolean | null> {
  if (!buildSha) return null;
  const key = `${mergeSha}..${buildSha}`;
  if (liveCache.has(key)) return liveCache.get(key)!;
  try {
    const c = await gh<{ status: string }>(`/compare/${mergeSha}...${buildSha}`);
    const live = c.status === 'ahead' || c.status === 'identical';
    liveCache.set(key, live);
    return live;
  } catch {
    return null;
  }
}

async function factsFor(pr: any, buildSha: string | null): Promise<PrFacts> {
  const base: PrFacts = {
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
  if (base.merged) {
    base.live = base.mergeCommitSha ? await isLive(base.mergeCommitSha, buildSha) : null;
    return base;
  }
  if (base.state !== 'open') return base;
  const [detail, runs, reviews] = await Promise.all([
    gh<any>(`/pulls/${pr.number}`),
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
    `SELECT brief_date::text AS d, payload->'categories' AS cats
       FROM observatory_daily_briefs
      WHERE brief_date >= (now() - interval '60 days')::date
      ORDER BY brief_date`,
  );
  for (const k of keys) out.set(k, []);
  for (const r of rows as Array<{ d: string; cats: Array<{ key: string; fails: number }> | null }>) {
    const byKey = new Map((r.cats ?? []).map((c) => [c.key, c.fails] as const));
    for (const k of keys) out.get(k)!.push({ d: r.d, fails: byKey.get(k) ?? 0 });
  }
  return out;
}

export async function fixTracker(categoryKeys: string[]): Promise<FixTrackerResponse> {
  const buildSha = deployedBuildSha();
  const head = { repo: REPO, checkedAt: new Date().toISOString(), buildSha };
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
    const prs = await Promise.all(
      linked.map(async (x) => ({ facts: await factsFor(x.pr, buildSha), markers: x.markers })),
    );
    const trends = await categoryTrends(categoryKeys).catch(() => new Map());
    const byCategory: FixTrackerResponse['byCategory'] = {};
    for (const key of categoryKeys) {
      const status = fixStatusFor(pickPrForCategory(key, prs));
      byCategory[key] = { ...status, effect: effectSinceMerge(trends.get(key) ?? [], status.mergedAt) };
    }
    const body: FixTrackerResponse = { ...head, configured: true, partial: !complete, byCategory };
    cache = { at: Date.now(), key: keyOf, body };
    return body;
  } catch (err) {
    return { ...head, configured: true, error: err instanceof Error ? err.message : String(err), byCategory: {} };
  }
}

/** Every category key in the stored briefs of the last 30 days. */
export async function recentCategoryKeys(): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT c->>'key' AS key
       FROM observatory_daily_briefs b, jsonb_array_elements(b.payload->'categories') c
      WHERE b.brief_date >= (now() - interval '30 days')::date`,
  );
  return rows.map((r: any) => r.key).filter(Boolean).sort();
}
