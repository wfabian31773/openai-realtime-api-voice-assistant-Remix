/**
 * Text proof (Wayne 2026-12-13: "first you run the text style tests and then
 * you place a call and repeat the conversation that triggered the fix").
 *
 * For a work-list finding, replay its example calls' caller lines against the
 * agent live now, grade the replay with the same graders, and store the result
 * in observatory_fix_proofs. Run it before a fix (it should still fail: the
 * finding reproduces) and after the fix is live (it should pass).
 *
 * Read tools run for real; every other tool is simulated (proof.logic.ts).
 * Transcripts stay in this database, as call_logs already do.
 */
import { pool } from "../db";
import { getBuildInfo } from "../buildInfo";
import { callerTurnsOf, runRegressionCall } from "../../src/runtime/regression/regressionRunner";
import { toCorpusRow, type RawCallLogRow } from "../../src/runtime/regression/corpusBuilder";
import { proofModelClient, proofModelConfig } from "../../src/runtime/regression/chatClient";
import { parseCategoryKey, proofOutcome, readOnlyAgent, type ProofOutcome, type ProofSummary } from "./proof.logic";

const MAX_CALLS = 5;
const MAX_MODEL_CALLS = 40;

let tableReady = false;
async function ensureTable(): Promise<void> {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS observatory_fix_proofs (
      id serial PRIMARY KEY,
      category_key text NOT NULL,
      kind text NOT NULL,
      call_log_id text NOT NULL,
      build_sha text,
      model text,
      outcome text NOT NULL,
      detail jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
  await pool.query(`ALTER TABLE observatory_fix_proofs ADD COLUMN IF NOT EXISTS run_id text`);
  await pool.query(`CREATE INDEX IF NOT EXISTS observatory_fix_proofs_key ON observatory_fix_proofs (category_key, created_at DESC)`);
  tableReady = true;
}

const running = new Set<string>();

/**
 * Reserves the finding for one replay, synchronously, before anything is
 * awaited: two requests can never both start one. False when already taken.
 * runTextProof releases it.
 */
export function reserveProof(categoryKey: string): boolean {
  if (running.has(categoryKey)) return false;
  running.add(categoryKey);
  return true;
}
export function releaseProof(categoryKey: string): void {
  running.delete(categoryKey);
}

export function proofConfigured(): { ok: true } | { ok: false; why: string } {
  const cfg = proofModelConfig();
  return "off" in cfg ? { ok: false, why: cfg.off } : { ok: true };
}

/**
 * Replays up to five of the finding's calls. The caller has reserved the key
 * with reserveProof; this releases it when done. Null when off.
 */
export async function runTextProof(categoryKey: string, callLogIds: string[]): Promise<ProofSummary | null> {
  const cfg = proofModelConfig();
  const parsed = parseCategoryKey(categoryKey);
  if ("off" in cfg || !parsed) {
    running.delete(categoryKey);
    return null;
  }
  try {
    await ensureTable();
    const build = getBuildInfo();
    const buildSha = build.gitShaFull ?? null;
    // One id per run: the card shows the latest run's calls, never a mix of runs.
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const model = proofModelClient(cfg);
    const { resolveLane, defaultLaneSource } = await import("../../src/runtime/laneRegistry");
    const source = await defaultLaneSource();
    let passes = 0;
    let stillFails = 0;
    let notReplayable = 0;
    const results: Array<{ id: string; outcome: ProofOutcome; detail: Record<string, unknown> }> = [];
    for (const id of [...new Set(callLogIds)].slice(0, MAX_CALLS)) {
      let outcome: ProofOutcome = "not_replayable";
      let detail: Record<string, unknown> = {};
      // Unique per run, and freed after: a replay never inherits another's state.
      const replayCallId = `proof-${runId}-${id}`;
      try {
        const { rows } = await pool.query<RawCallLogRow>(
          `SELECT id::text, transcript, ticket_number, transferred_to_human, total_turns, duration, grader_results
             FROM call_logs WHERE id::text = $1`,
          [id],
        );
        if (!rows.length || !rows[0].transcript) throw new Error("call not found or no transcript");
        const lane = await resolveLane(
          parsed.slug,
          { callSid: replayCallId, callId: replayCallId, callerPhone: "", dialedNumber: "" },
          // Transfer lanes need a handoff to resolve; tools are simulated, so it is never reached.
          { source, env: process.env, handoff: () => refuseTransfer },
        );
        if (!lane) throw new Error(`lane '${parsed.slug}' is not replayable`);
        const { agent, stubbed } = readOnlyAgent(lane.agent);
        const row = toCorpusRow(rows[0]);
        const r = await runRegressionCall({ row, bound: agent, slug: parsed.slug, model, maxModelCalls: MAX_MODEL_CALLS });
        // A replay cut off before the caller's last line proves nothing.
        const replayed = r.newTranscript.split("\n").filter((l) => l.startsWith("CALLER: ")).length;
        const recorded = callerTurnsOf(row).length;
        // Hitting the model-call cap means the last turn may be unfinished.
        const complete = recorded > 0 && replayed >= recorded && r.modelTurns < MAX_MODEL_CALLS && r.unfinishedTurns === 0;
        outcome = complete ? proofOutcome(parsed.check, r.newGraders) : "not_replayable";
        detail = {
          transcript: r.newTranscript,
          failed: r.newGraders.filter((g) => !g.pass).map((g) => g.grader),
          simulatedTools: stubbed,
          modelTurns: r.modelTurns,
          callerLines: { replayed, recorded },
        };
      } catch (err) {
        detail = { error: err instanceof Error ? err.message : String(err) };
      } finally {
        try {
          source.getAgentConfig(parsed.slug)?.releaseCallState?.(replayCallId);
        } catch {
          /* best effort */
        }
      }
      if (outcome === "passes") passes += 1;
      else if (outcome === "still_fails") stillFails += 1;
      else notReplayable += 1;
      results.push({ id, outcome, detail });
    }
    // Published together once every call is done: a card never shows half a run.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const r of results) {
        await client.query(
          `INSERT INTO observatory_fix_proofs (category_key, kind, call_log_id, build_sha, model, outcome, detail, run_id)
           VALUES ($1, 'text', $2, $3, $4, $5, $6::jsonb, $7)`,
          [categoryKey, r.id, buildSha, `${cfg.provider}:${cfg.model}`, r.outcome, JSON.stringify(r.detail), runId],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const summary: ProofSummary = { kind: "text", buildSha, finishedAt: new Date().toISOString(), passes, stillFails, notReplayable };
    console.info(`[proof] ${categoryKey}: text ${passes} pass, ${stillFails} still fail, ${notReplayable} not replayable`);
    return summary;
  } finally {
    running.delete(categoryKey);
  }
}

async function refuseTransfer(): Promise<never> {
  throw new Error("proof replays never transfer: tools are simulated");
}

/** Latest proof run per category and kind (the rows of the newest batch). */
export async function latestProofs(): Promise<Record<string, ProofSummary>> {
  try {
    await ensureTable();
    const { rows } = await pool.query(`
      WITH runs AS (
        SELECT category_key, kind, run_id, max(created_at) AS at
          FROM observatory_fix_proofs WHERE run_id IS NOT NULL GROUP BY 1, 2, 3
      ), last AS (
        SELECT DISTINCT ON (category_key, kind) category_key, kind, run_id, at
          FROM runs ORDER BY category_key, kind, at DESC
      )
      SELECT p.category_key, p.kind, max(p.build_sha) AS build_sha, max(l.at) AS finished_at,
             count(*) FILTER (WHERE outcome = 'passes')::int AS passes,
             count(*) FILTER (WHERE outcome = 'still_fails')::int AS still_fails,
             count(*) FILTER (WHERE outcome = 'not_replayable')::int AS not_replayable
        FROM observatory_fix_proofs p JOIN last l
          ON l.category_key = p.category_key AND l.kind = p.kind AND l.run_id = p.run_id
       GROUP BY 1, 2`);
    const out: Record<string, ProofSummary> = {};
    for (const r of rows) {
      const k = `${r.category_key}|${r.kind}`;
      const s: ProofSummary = {
        kind: r.kind, buildSha: r.build_sha, finishedAt: new Date(r.finished_at).toISOString(),
        passes: r.passes, stillFails: r.still_fails, notReplayable: r.not_replayable,
      };
      out[k] = s;
    }
    return out;
  } catch {
    return {};
  }
}
