/**
 * Robot callers, nightly (Wayne, 2026-12-13, card "Yes, and real phone calls
 * too"; this is the text half). Every persona in src/runtime/regression/
 * personas.ts calls its lane's REAL bound agent in text, with every tool
 * stubbed, and is graded by the live referee plus its answer key. Results go
 * to observatory_robot_runs; failures join the Daily Brief work list as
 * `robot-<lane>:<check>` categories, so the nightly fix loop and the fix
 * badges pick them up like any real-call finding.
 *
 * Cost: one chat model on both sides (agent and caller), capped at 40 model
 * calls a persona. OpenAI by default (OPENAI_API_KEY, gpt-5.6-luna); see
 * robotConfig for Grok. ROBOT_CALLERS=off stops it. Synthetic personas only, so transcripts carry no PHI.
 *
 * The regression harness's "on demand only" rule predates this: Wayne chose a
 * nightly run on 2026-12-13 (~$3/night estimate).
 */
import { pool } from '../db';
import { failedChecks, runPersonaCall, type PersonaCallResult } from '../../src/runtime/regression/personaCaller';
import { PERSONAS } from '../../src/runtime/regression/personas';
import { openAiChatClient, xaiChatClient } from '../../src/runtime/regression/xaiChatClient';

/** Runs after 1 AM Pacific, before the 6:15 ET brief, so the brief can read it. */
const RUN_HOUR_PT = 1;

export interface RobotRunSummary {
  runDate: string;
  model: string;
  personas: number;
  passed: number;
  failed: number;
  errored: number;
  /** check -> lanes -> failing persona ids */
  failures: Record<string, Record<string, string[]>>;
  /** lane -> personas that were graded (errored ones are not), the failure-rate denominator */
  gradedByLane?: Record<string, number>;
}

/** OpenAI's low-cost text model the app already runs (shadow router's low tier). */
export const DEFAULT_OPENAI_ROBOT_MODEL = 'gpt-5.6-luna';

export type RobotConfig = { provider: 'openai' | 'xai'; model: string; apiKey: string };

/**
 * Which model the robots run on (agent side and caller side alike).
 * Default: OpenAI with the existing OPENAI_API_KEY and gpt-5.6-luna (Wayne
 * 2026-12-13: the account and credits are already there). ROBOT_CALLERS_MODEL
 * overrides the model; ROBOT_CALLERS_PROVIDER=xai switches to Grok (needs
 * XAI_API_KEY and ROBOT_CALLERS_MODEL or XAI_REGRESSION_MODEL).
 */
export function robotConfig(env: NodeJS.ProcessEnv = process.env): RobotConfig | { off: string } {
  if ((env.ROBOT_CALLERS ?? '').toLowerCase() === 'off') return { off: 'ROBOT_CALLERS=off' };
  const provider = (env.ROBOT_CALLERS_PROVIDER ?? 'openai').toLowerCase();
  if (provider === 'xai') {
    const model = env.ROBOT_CALLERS_MODEL || env.XAI_REGRESSION_MODEL;
    if (!env.XAI_API_KEY) return { off: 'XAI_API_KEY not set' };
    if (!model) return { off: 'ROBOT_CALLERS_MODEL not set' };
    return { provider: 'xai', model, apiKey: env.XAI_API_KEY };
  }
  if (provider !== 'openai') return { off: `ROBOT_CALLERS_PROVIDER '${provider}' is not openai or xai` };
  if (!env.OPENAI_API_KEY) return { off: 'OPENAI_API_KEY not set' };
  return { provider: 'openai', model: env.ROBOT_CALLERS_MODEL || DEFAULT_OPENAI_ROBOT_MODEL, apiKey: env.OPENAI_API_KEY };
}

/** Pure: fold results into the run summary. */
export function summarizeRobotRun(
  runDate: string,
  model: string,
  results: Array<PersonaCallResult | { personaId: string; lane: string; error: string }>,
): RobotRunSummary {
  const failures: RobotRunSummary['failures'] = {};
  const gradedByLane: Record<string, number> = {};
  let passed = 0;
  let failed = 0;
  let errored = 0;
  for (const r of results) {
    if ('error' in r) {
      errored += 1;
      continue;
    }
    gradedByLane[r.lane] = (gradedByLane[r.lane] ?? 0) + 1;
    if (r.pass) {
      passed += 1;
      continue;
    }
    failed += 1;
    for (const check of failedChecks(r)) {
      ((failures[check] ??= {})[r.lane] ??= []).push(r.personaId);
    }
  }
  return { runDate, model, personas: results.length, passed, failed, errored, failures, gradedByLane };
}

/** Pure: the run's failures as Daily Brief categories (key robot-<lane>:<check>). */
export function robotBriefCategories(
  summary: RobotRunSummary | null,
  personasPerLane: Record<string, number>,
): Array<{
  key: string;
  agentName: string;
  grader: string;
  fails: number;
  totalGraded: number;
  failRate: number | null;
  sampleReasons: string[];
  exampleCallIds: string[];
  proposal: string;
}> {
  if (!summary) return [];
  const out = [];
  for (const [check, byLane] of Object.entries(summary.failures)) {
    for (const [lane, ids] of Object.entries(byLane)) {
      // Graded personas only: one that errored before grading neither passed nor failed.
      const total = summary.gradedByLane?.[lane] ?? personasPerLane[lane] ?? ids.length;
      out.push({
        key: `robot-${lane}:${check}`,
        agentName: `Robot caller · ${lane}`,
        grader: check,
        fails: ids.length,
        totalGraded: total,
        failRate: total ? Math.round((ids.length / total) * 1000) / 1000 : null,
        sampleReasons: ids.map((id) => `persona ${id} (${summary.runDate})`),
        exampleCallIds: [],
        proposal:
          'A robot caller failed this on the lane\'s real prompt. Read the transcript in Observatory → Robot callers, reproduce with the persona, fix the agent (or the persona\'s answer key if Wayne rules it wrong).',
      });
    }
  }
  return out;
}

export function personasPerLane(): Record<string, number> {
  const n: Record<string, number> = {};
  for (const p of PERSONAS) n[p.lane] = (n[p.lane] ?? 0) + 1;
  return n;
}

let tableReady = false;
async function ensureTable(): Promise<void> {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS observatory_robot_runs (
      id serial PRIMARY KEY,
      run_date date NOT NULL,
      started_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      model text NOT NULL,
      summary jsonb,
      results jsonb
    )`);
  await pool.query(`ALTER TABLE observatory_robot_runs ADD COLUMN IF NOT EXISTS scheduled boolean NOT NULL DEFAULT false`);
  tableReady = true;
}

let running = false;

/** True while this process is running robot calls (the manual endpoint answers 409). */
export function robotRunActive(): boolean {
  return running;
}

/** A scheduled run that has not finished after this long is treated as abandoned. */
// Bounded so a live run can never be mistaken for an abandoned one: no new
// persona starts after RUN_DEADLINE_MS (60 min); one persona is at most 40
// requests x REQUEST_TIMEOUT_MS (2 min) = 80 min; so a run ends within ~140
// min, well inside this window.
const ABANDONED_AFTER = '4 hours';
const RUN_DEADLINE_MS = 60 * 60 * 1000;

/**
 * Claims a run atomically across server instances, under a transaction-scoped
 * advisory lock. Any run (manual or scheduled) still going and younger than
 * ABANDONED_AFTER blocks a new one; a scheduled claim is also refused once the
 * day's scheduled run finished. Returns the row id, or null when refused.
 */
async function claimRun(runDate: string, model: string, scheduled: boolean): Promise<number | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('observatory_robot_runs'))`);
    const { rows } = await client.query(
      `INSERT INTO observatory_robot_runs (run_date, model, scheduled)
       SELECT $1::date, $2, $3
        WHERE NOT EXISTS (
          SELECT 1 FROM observatory_robot_runs
           WHERE finished_at IS NULL AND started_at > now() - interval '${ABANDONED_AFTER}')
          AND NOT ($3 AND EXISTS (
          SELECT 1 FROM observatory_robot_runs
           WHERE run_date = $1::date AND scheduled AND finished_at IS NOT NULL))
       RETURNING id`,
      [runDate, model, scheduled],
    );
    await client.query('COMMIT');
    return rows.length ? rows[0].id : null;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Claims a run, then runs every persona in the background. Resolves once the
 * claim is decided: null when off, already running here, or refused (another
 * instance is running, or the day's scheduled run is done); otherwise `done`
 * settles when the run is stored.
 */
export async function startRobotCallers(
  runDate: string,
  opts: { scheduled?: boolean } = {},
): Promise<{ id: number; done: Promise<RobotRunSummary> } | null> {
  const cfg = robotConfig();
  if ('off' in cfg || running) return null;
  running = true;
  let id: number | null = null;
  try {
    await ensureTable();
    id = await claimRun(runDate, `${cfg.provider}:${cfg.model}`, opts.scheduled === true);
  } finally {
    if (id == null) running = false;
  }
  if (id == null) return null;
  const done = executeRun(id, runDate, cfg).finally(() => {
    running = false;
  });
  return { id, done };
}

/** Runs every persona once and stores the run; null when it could not start. */
export async function runRobotCallers(
  runDate: string,
  opts: { scheduled?: boolean } = {},
): Promise<RobotRunSummary | null> {
  const started = await startRobotCallers(runDate, opts);
  return started ? started.done : null;
}

/** True when some run (any instance) is unfinished and not yet abandoned. */
export async function robotRunInProgress(): Promise<boolean> {
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM observatory_robot_runs
        WHERE finished_at IS NULL AND started_at > now() - interval '${ABANDONED_AFTER}' LIMIT 1`,
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

async function simulatedHandoff(): Promise<never> {
  throw new Error('robot callers never transfer: tools are stubbed');
}

async function executeRun(
  id: number,
  runDate: string,
  cfg: RobotConfig,
): Promise<RobotRunSummary> {
  const { resolveLane, defaultLaneSource } = await import('../../src/runtime/laneRegistry');
  const source = await defaultLaneSource();
  const client = cfg.provider === 'xai' ? xaiChatClient(cfg.apiKey, cfg.model) : openAiChatClient(cfg.apiKey, cfg.model);
  const results: Array<PersonaCallResult | { personaId: string; lane: string; error: string }> = [];
  const deadline = Date.now() + RUN_DEADLINE_MS;
  for (const persona of PERSONAS) {
    if (Date.now() > deadline) {
      results.push({ personaId: persona.id, lane: persona.lane, error: 'run deadline reached before this persona' });
      continue;
    }
    try {
      const lane = await resolveLane(
        persona.lane,
        { callSid: `robot-${persona.id}`, callId: `robot-${persona.id}`, callerPhone: '', dialedNumber: '' },
        // Transfer lanes (pcp, no-ivr) are refused without a handoff callback.
        // Every tool is stubbed before it can run, so this one is never reached;
        // if it ever were, it refuses rather than transfer anyone.
        { source, env: process.env, handoff: () => simulatedHandoff },
      );
      if (!lane) throw new Error(`lane '${persona.lane}' refused or unknown`);
      results.push(await runPersonaCall({ persona, bound: lane.agent, agentModel: client, callerModel: client }));
    } catch (err) {
      results.push({ personaId: persona.id, lane: persona.lane, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const summary = summarizeRobotRun(runDate, `${cfg.provider}:${cfg.model}`, results);
  await pool.query(
    `UPDATE observatory_robot_runs SET finished_at = now(), summary = $2::jsonb, results = $3::jsonb WHERE id = $1`,
    [id, JSON.stringify(summary), JSON.stringify(results)],
  );
  console.info(`[robot-callers] ${runDate}: ${summary.passed}/${summary.personas} passed, ${summary.errored} errored`);
  return summary;
}

/** The newest finished run, or null (no table yet counts as none). */
export async function latestRobotRun(
  runDate?: string,
): Promise<{ summary: RobotRunSummary; results: unknown[]; finishedAt: string } | null> {
  try {
    const { rows } = await pool.query(
      `SELECT summary, results, finished_at FROM observatory_robot_runs
        WHERE finished_at IS NOT NULL AND ($1::date IS NULL OR run_date = $1::date)
        ORDER BY finished_at DESC LIMIT 1`,
      [runDate ?? null],
    );
    if (!rows.length) return null;
    return { summary: rows[0].summary, results: rows[0].results ?? [], finishedAt: rows[0].finished_at };
  } catch {
    return null;
  }
}

function pacificToday(): { date: string; hour: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}

let cronStarted = false;
export function scheduleRobotCallersCron(): void {
  if (cronStarted) return;
  cronStarted = true;
  const tick = async () => {
    try {
      const { date, hour } = pacificToday();
      if (hour < RUN_HOUR_PT || 'off' in robotConfig()) return;
      // The claim inside runRobotCallers decides: a finished or fresh scheduled
      // run holds the day; an abandoned one (crash) is retried.
      await runRobotCallers(date, { scheduled: true });
    } catch (err) {
      console.warn('[robot-callers] cron failed:', err instanceof Error ? err.message : err);
    }
  };
  const timer = setInterval(tick, 15 * 60 * 1000);
  (timer as unknown as { unref?: () => void }).unref?.();
  setTimeout(() => void tick(), 60_000).unref?.();
}
