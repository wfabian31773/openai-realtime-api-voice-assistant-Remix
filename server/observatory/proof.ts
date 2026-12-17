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
import {
  PHONE_UNPROVABLE_CHECK,
  buildProofScript,
  callProofOutcome,
  parseCategoryKey,
  proofOutcome,
  readOnlyAgent,
  type ProofOutcome,
  type ProofSummary,
} from "./proof.logic";
import { placeProofCall, proofCallProblem } from "../../src/plugin/proofCallPlacer";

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
  // One pending proof call per lane, enforced by the database (any instance).
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS observatory_fix_proofs_one_call_per_lane
    ON observatory_fix_proofs ((detail->>'lane')) WHERE kind = 'call' AND outcome = 'pending'`);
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

/**
 * The number real callers reached this lane on most in the last week: the
 * proof call rings the same lane they did. Null when the lane had no calls.
 */
async function laneNumber(slug: string): Promise<string | null> {
  const { rows } = await pool.query<{ dialed: string }>(
    `SELECT cl."to" AS dialed
       FROM call_logs cl JOIN agents a ON a.id = cl.agent_id
      WHERE a.slug = $1 AND cl.direction = 'inbound'
        AND cl.start_time > (now() AT TIME ZONE 'UTC') - interval '7 days'
        AND cl."to" ~ '^\\+[1-9][0-9]{7,14}$'
        AND cl."from" IS DISTINCT FROM NULLIF($2, '')
      GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`,
    [slug, process.env.OPERATOR_LINE_FROM_NUMBER?.trim() ?? ""],
  );
  return rows[0]?.dialed ?? null;
}

export function phoneProofConfigured(): { ok: true } | { ok: false; why: string } {
  const problem = proofCallProblem(process.env);
  return problem ? { ok: false, why: problem } : { ok: true };
}

/**
 * Places ONE proof call: the operator line dials the lane's own number and
 * repeats the caller lines of the first of the finding's calls that has any.
 * Stores a pending row; latestProofs grades it once the call is graded.
 * The caller reserved `call:<key>` with reserveProof; this releases it.
 */
export async function startPhoneProof(
  categoryKey: string,
  callLogIds: string[],
): Promise<{ ok: true; callSid: string | null; uncertain?: boolean } | { ok: false; error: string }> {
  const lock = `call:${categoryKey}`;
  let laneLock: string | null = null;
  try {
    const parsed = parseCategoryKey(categoryKey);
    if (!parsed) return { ok: false, error: "bad category key" };
    if (PHONE_UNPROVABLE_CHECK.has(parsed.check)) {
      return { ok: false, error: `'${parsed.check}' needs a real ticket or transfer, which a test call never makes` };
    }
    // The lane, not just the finding, is reserved: lane calls are matched by
    // number and time, so two overlapping proofs on one lane are refused.
    if (!reserveProof(`lane:${parsed.slug}`)) return { ok: false, error: `a proof call to the ${parsed.slug} line is being placed` };
    laneLock = `lane:${parsed.slug}`;
    await ensureTable();
    const dialed = await laneNumber(parsed.slug);
    if (!dialed) return { ok: false, error: `no number reached '${parsed.slug}' in the last 7 days` };
    await resolvePendingCallProofs().catch(() => undefined);
    // One proof call per lane at a time: a lane call is matched by number and
    // time, so two overlapping proofs on one lane could not be told apart.
    let tooLong = false;
    let source: { id: string; script: NonNullable<ReturnType<typeof buildProofScript>> } | null = null;
    for (const id of [...new Set(callLogIds)].slice(0, MAX_CALLS)) {
      const { rows } = await pool.query<RawCallLogRow>(
        `SELECT id::text, transcript, ticket_number, transferred_to_human, total_turns, duration, grader_results
           FROM call_logs WHERE id::text = $1`,
        [id],
      );
      if (!rows.length || !rows[0].transcript) continue;
      const lines = callerTurnsOf(toCorpusRow(rows[0]));
      if (lines.some((l) => l.trim())) tooLong = true;
      const script = buildProofScript(parsed.slug, parsed.check, lines);
      if (script) {
        source = { id, script };
        break;
      }
    }
    if (!source) {
      return {
        ok: false,
        error: tooLong
          ? "the finding's conversations are too long for one operator-line call (use Replay in text)"
          : "none of the finding's calls has caller lines to repeat",
      };
    }
    // The pending row is written BEFORE dialing: it is the lane's reservation
    // (unique per lane while pending), and a call is never placed untracked.
    const placedAt = new Date();
    const runId = `${placedAt.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const reserved = await pool.query<{ id: number }>(
      `INSERT INTO observatory_fix_proofs (category_key, kind, call_log_id, build_sha, model, outcome, detail, run_id)
       VALUES ($1, 'call', $2, $3, 'operator-line', 'pending', $4::jsonb, $5)
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        categoryKey,
        source.id,
        getBuildInfo().gitShaFull ?? null,
        JSON.stringify({ placedAt: placedAt.toISOString(), dialed, lane: parsed.slug }),
        runId,
      ],
    );
    const rowId = reserved.rows[0]?.id;
    if (rowId === undefined) return { ok: false, error: `a proof call to the ${parsed.slug} line is still being graded` };
    let placed: Awaited<ReturnType<typeof placeProofCall>>;
    try {
      placed = await placeProofCall({ lane: parsed.slug, phone: dialed, ...source.script });
    } catch {
      placed = { ok: false, reason: "send_unknown", mayHaveSent: true };
    }
    if (!placed.ok && !placed.mayHaveSent) {
      // Never dialed: free the lane.
      await pool.query(`DELETE FROM observatory_fix_proofs WHERE id = $1 AND outcome = 'pending'`, [rowId]);
      return { ok: false, error: placed.reason };
    }
    await pool
      .query(`UPDATE observatory_fix_proofs SET detail = detail || $2::jsonb WHERE id = $1`, [
        rowId,
        JSON.stringify({ outboundSid: placed.ok ? placed.callSid : null }),
      ])
      .catch(() => undefined);
    console.info(`[proof] ${categoryKey}: proof call placed to the ${parsed.slug} line`);
    // An uncertain send stays pending: the call may be underway, so it is
    // graded like any other rather than reported as not placed.
    return placed.ok ? { ok: true, callSid: placed.callSid } : { ok: true, callSid: null, uncertain: true };
  } finally {
    running.delete(lock);
    if (laneLock) running.delete(laneLock);
  }
}

/**
 * Grades placed proof calls whose lane call is now graded: the lane's
 * inbound call FROM the operator number TO the dialed number, starting
 * within ten minutes of placing. Gives up after PHONE_PROOF_WAIT_MIN.
 */
async function resolvePendingCallProofs(): Promise<void> {
  const from = process.env.OPERATOR_LINE_FROM_NUMBER?.trim();
  const { rows } = await pool.query<{ id: number; category_key: string; detail: Record<string, string> }>(
    `SELECT id, category_key, detail FROM observatory_fix_proofs
      WHERE kind = 'call' AND outcome = 'pending' ORDER BY created_at LIMIT 20`,
  );
  for (const r of rows) {
    const parsed = parseCategoryKey(r.category_key);
    const placedAt = new Date(r.detail?.placedAt ?? 0);
    const minutes = (Date.now() - placedAt.getTime()) / 60000;
    // Judge only once the 10-minute match window has closed, so a second
    // operator call in the window is always seen.
    if (minutes < 10) continue;
    let graded: { id: string; grader_results: unknown } | undefined;
    if (from && parsed && r.detail?.dialed) {
      const found = await pool.query<{ id: string; grader_results: unknown }>(
        `SELECT cl.id::text, cl.grader_results
           FROM call_logs cl JOIN agents a ON a.id = cl.agent_id
          WHERE a.slug = $1 AND cl."from" = $2 AND cl."to" = $3
            AND cl.start_time >= ($4::timestamptz AT TIME ZONE 'UTC') - interval '5 seconds'
            AND cl.start_time <= ($4::timestamptz AT TIME ZONE 'UTC') + interval '10 minutes'
            AND NOT EXISTS (
              SELECT 1 FROM observatory_fix_proofs o
               WHERE o.kind = 'call' AND o.id <> $5 AND o.detail->>'proofCallLogId' = cl.id::text)
          ORDER BY cl.start_time LIMIT 2`,
        [parsed.slug, from, r.detail.dialed, placedAt.toISOString(), r.id],
      );
      // Two candidates means another operator call rang the lane too: the
      // proof cannot tell which is its own, so it proves nothing.
      if (found.rows.length > 1) {
        await pool.query(
          `UPDATE observatory_fix_proofs SET outcome = 'not_replayable', detail = detail || '{"ambiguous": true}'::jsonb
            WHERE id = $1 AND outcome = 'pending'`,
          [r.id],
        );
        continue;
      }
      graded = found.rows[0];
    }
    const outcome = parsed ? callProofOutcome(parsed.check, graded?.grader_results ?? null, minutes) : "not_replayable";
    if (outcome === "pending") continue;
    const failed = (
      (graded?.grader_results as { graders?: Array<{ grader: string; pass: boolean }> } | null)?.graders ?? []
    ).filter((g) => !g.pass).map((g) => g.grader);
    await pool.query(
      `UPDATE observatory_fix_proofs
          SET outcome = $2, detail = detail || $3::jsonb
        WHERE id = $1 AND outcome = 'pending'`,
      [r.id, outcome, JSON.stringify({ proofCallLogId: graded?.id ?? null, failed })],
    );
  }
}

async function refuseTransfer(): Promise<never> {
  throw new Error("proof replays never transfer: tools are simulated");
}

/** Latest proof run per category and kind (the rows of the newest batch). */
export async function latestProofs(): Promise<Record<string, ProofSummary>> {
  try {
    await ensureTable();
    await resolvePendingCallProofs().catch((err) =>
      console.warn("[proof] could not grade pending proof calls:", err instanceof Error ? err.message : err),
    );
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
             count(*) FILTER (WHERE outcome = 'not_replayable')::int AS not_replayable,
             count(*) FILTER (WHERE outcome = 'pending')::int AS pending
        FROM observatory_fix_proofs p JOIN last l
          ON l.category_key = p.category_key AND l.kind = p.kind AND l.run_id = p.run_id
       GROUP BY 1, 2`);
    const out: Record<string, ProofSummary> = {};
    for (const r of rows) {
      const k = `${r.category_key}|${r.kind}`;
      const s: ProofSummary = {
        kind: r.kind, buildSha: r.build_sha, finishedAt: new Date(r.finished_at).toISOString(),
        passes: r.passes, stillFails: r.still_fails, notReplayable: r.not_replayable, pending: r.pending,
      };
      out[k] = s;
    }
    return out;
  } catch {
    return {};
  }
}
