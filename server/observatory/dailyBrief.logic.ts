/**
 * Pure helpers for the Daily Brief day picker. No database, no clock — so the
 * rules that decide WHICH stored day is shown, and which row is its
 * "yesterday", can be tested on their own.
 */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** True only for a real calendar day written as YYYY-MM-DD (2026-02-30 is false). */
export function isValidBriefDate(value: string): boolean {
  if (!ISO_DAY.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export type BriefDateParam =
  | { kind: 'latest' }
  | { kind: 'date'; date: string }
  | { kind: 'invalid'; message: string };

/**
 * Reads `?date=` off a request query. Absent or empty means the latest brief;
 * anything else must be exactly one valid YYYY-MM-DD.
 */
export function parseBriefDateParam(raw: unknown): BriefDateParam {
  if (raw === undefined || raw === '') return { kind: 'latest' };
  if (typeof raw !== 'string') return { kind: 'invalid', message: 'date must be a single YYYY-MM-DD value' };
  if (!isValidBriefDate(raw)) return { kind: 'invalid', message: `invalid date "${raw.slice(0, 32)}" — expected a real YYYY-MM-DD day` };
  return { kind: 'date', date: raw };
}

/**
 * The stored row immediately BEFORE the selected day — not before "today".
 * `rows` must be sorted ascending by `d` (YYYY-MM-DD compares lexically).
 */
export function pickYesterday<T extends { d: string }>(rows: T[], selectedDate: string): T | null {
  let found: T | null = null;
  for (const r of rows) {
    if (r.d < selectedDate) found = r;
    else break;
  }
  return found;
}

/** Thrown when a specific past day was asked for and no brief is stored for it. */
export class BriefNotFoundError extends Error {
  constructor(public readonly date: string) {
    super(`No stored daily brief for ${date}`);
    this.name = 'BriefNotFoundError';
  }
}

/**
 * SAGE TOOL ROWS → BRIEF CATEGORIES.
 *
 * `sage_tool_calls.outcome = 'report_rejected'` is NOT a tool error. 5Star
 * writes it (server/grok-tool-telemetry.ts) when the scheduling core refuses
 * a report the model sent out of turn — "pending action was OFFER_SLOTS" —
 * and says in so many words that it is "not a service failure". The brief
 * used to count every non-success row as a tool error, so `sage:tool_errors`
 * read 13 on 2026-12-11/12 with zero service errors among them (the last real
 * one was a 25s NextGen timeout on 2026-12-04), and its proposal — retry
 * eyecare timeouts — pointed at a failure that was not happening.
 *
 * So the two are separate categories: `sage:tool_errors` counts only real
 * errors, and `sage:report_rejected` counts the model reporting out of turn,
 * with the pending step in its sample reasons, where it can be watched and
 * fixed on its own terms.
 */
export interface SageToolRow {
  tool: string;
  calls: number;
  /** Rows that failed: any non-success outcome other than report_rejected. */
  errors: number;
  /** Rows the scheduling core refused because the model reported out of turn. */
  rejected: number;
}

export interface SageToolCategory {
  key: 'sage:tool_errors' | 'sage:report_rejected';
  grader: string;
  fails: number;
  totalGraded: number;
  sampleReasons: string[];
}

/** Sample reasons shown per card. Totals always count every tool (Codex review of #595). */
const MAX_SAMPLES = 8;

export function sageToolCategories(rows: SageToolRow[]): SageToolCategory[] {
  const total = rows.reduce((a, t) => a + t.calls, 0);
  const out: SageToolCategory[] = [];
  const errored = rows.filter((t) => t.errors > 0).sort((a, b) => b.errors - a.errors);
  const errors = errored.reduce((a, t) => a + t.errors, 0);
  if (errors > 0) {
    out.push({
      key: 'sage:tool_errors',
      grader: 'tool errors',
      fails: errors,
      totalGraded: total,
      sampleReasons: errored.slice(0, MAX_SAMPLES).map((t) => `${t.tool}: ${t.errors}/${t.calls}`),
    });
  }
  const refused = rows.filter((t) => t.rejected > 0).sort((a, b) => b.rejected - a.rejected);
  const rejected = refused.reduce((a, t) => a + t.rejected, 0);
  if (rejected > 0) {
    out.push({
      key: 'sage:report_rejected',
      grader: 'reports refused out of turn',
      fails: rejected,
      totalGraded: total,
      sampleReasons: refused.slice(0, MAX_SAMPLES).map((t) => `${t.tool}: ${t.rejected}/${t.calls}`),
    });
  }
  return out;
}

/** Pure: replace the brief's robot-* categories with a fresh set. */
export function withRobotCategories<T extends { categories?: Array<{ key: string }> }>(
  payload: T,
  robot: Array<{ key: string }>,
): T {
  const kept = (payload.categories ?? []).filter((c) => !c.key.startsWith('robot-'));
  return { ...payload, categories: [...kept, ...robot] } as T;
}
