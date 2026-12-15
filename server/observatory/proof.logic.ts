/**
 * Proof, the third step of Wayne's loop (2026-12-13): "Evaluate, adjust,
 * prove." A finding's own calls are replayed against the agent that is live
 * now: first in text (here), then as a real call from the operator line.
 *
 * Pure parts only; server/observatory/proof.ts does the database and model.
 */
import type { BoundAgent } from "../../src/runtime/agentBinding";
import { PROOF_SAFE_TOOL } from "../../src/runtime/proofCall";

/**
 * Tools that only read (patient lookup, schedules, locations, open tickets,
 * classification). Every other tool is answered with a simulated success and
 * never runs: a proof never files, texts, books, transfers or pages anyone.
 * An allowlist on purpose: a tool added later is stubbed until named here.
 */
export const READ_ONLY_TOOL = PROOF_SAFE_TOOL;

export function readOnlyAgent(bound: BoundAgent): { agent: BoundAgent; stubbed: string[] } {
  const stubbed: string[] = [];
  const agent: BoundAgent = {
    ...bound,
    async dispatch(name, args) {
      if (READ_ONLY_TOOL.test(name)) return bound.dispatch(name, args);
      stubbed.push(name);
      return { ok: true, output: JSON.stringify({ success: true, simulated: true, ticketNumber: `PROOF-${stubbed.length}` }) };
    },
  };
  return { agent, stubbed };
}

/** "<agent-slug>:<check>" (Daily Brief category key). */
export function parseCategoryKey(key: string): { slug: string; check: string } | null {
  const i = key.indexOf(":");
  if (i <= 0 || i === key.length - 1) return null;
  return { slug: key.slice(0, i), check: key.slice(i + 1) };
}

const CALL_LOG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Which recorded call a phone proof replays. By default the finding's own
 * example calls, in brief order. A caller may name one real call instead
 * (the brief's first example often never reaches the turn the fix changed),
 * but only a call that was answered on the finding's own lane: a proof is
 * still a real caller's lines on that agent's number (Wayne 2026-12-13).
 */
export function proofSourceIds(
  categoryKey: string,
  briefIds: string[],
  requested: { id: string; lane: string | null } | null,
): { ok: true; ids: string[] } | { ok: false; error: string } {
  const parsed = parseCategoryKey(categoryKey);
  if (!parsed) return { ok: false, error: "bad category key" };
  // Only a finding the brief has today: a named call never stands in for one.
  if (!briefIds.length) return { ok: false, error: "No example calls for this finding" };
  if (!requested) return { ok: true, ids: briefIds };
  if (!CALL_LOG_ID.test(requested.id)) return { ok: false, error: "callLogId is not a call id" };
  if (requested.lane !== parsed.slug) return { ok: false, error: `that call was not answered on the ${parsed.slug} line` };
  return { ok: true, ids: [requested.id] };
}

export type ProofOutcome = "passes" | "still_fails" | "not_replayable";

/**
 * Did the finding's own check pass on the replay? A check that did not run on
 * the replay (not a replayable grader) proves nothing: not_replayable.
 */
export function proofOutcome(
  check: string,
  graders: Array<{ grader: string; pass: boolean }> | null,
): ProofOutcome {
  const g = (graders ?? []).filter((x) => x.grader === check);
  if (!g.length) return "not_replayable";
  return g.some((x) => !x.pass) ? "still_fails" : "passes";
}

export interface ProofSummary {
  kind: "text" | "call";
  buildSha: string | null;
  finishedAt: string;
  passes: number;
  stillFails: number;
  notReplayable: number;
  /** Proof calls placed whose graded call has not come back yet. */
  pending?: number;
}

/**
 * PHONE PROOF. The operator line repeats the finding's conversation on the
 * lane's own number. The script is the recorded caller's lines, in order: the
 * point is what is said, not who says it (Wayne 2026-12-13).
 */
export const PHONE_SCRIPT_MAX = 8000;
export const PHONE_OPENING_MAX = 500;

export function buildProofScript(
  lane: string,
  check: string,
  callerLines: string[],
): { purpose: string; callerScript: string; openingLine: string } | null {
  const lines = callerLines.map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const head =
    `You are calling the ${lane} line to repeat a recorded conversation, as a test. ` +
    `Say the caller's lines below, in order, one per turn, and wait for the agent to answer each one. ` +
    `If the agent asks something the next line does not answer, answer with the same facts the lines give, then go on. ` +
    `Do not add new requests. When the lines are done, say thank you and hang up.\n\nCaller's lines:\n`;
  let body = "";
  for (let i = 0; i < lines.length; i += 1) {
    body += `${i + 1}. ${lines[i]}\n`;
  }
  // A trimmed script could drop the turns that triggered the finding: no
  // script rather than a partial replay that might pass.
  if (head.length + body.length > PHONE_SCRIPT_MAX || lines[0].length > PHONE_OPENING_MAX) return null;
  return {
    purpose: `Observatory proof for ${lane}:${check}: repeat the conversation that triggered the finding`,
    callerScript: head + body,
    openingLine: lines[0].slice(0, PHONE_OPENING_MAX),
  };
}

/**
 * Checks a proof call cannot judge: its tools are simulated, so no real
 * ticket or transfer exists for the grader to find.
 */
export const PHONE_UNPROVABLE_CHECK = new Set([
  "ticket_required_vs_created",
  "actionable_request_needs_ticket",
  "callback_fields_completeness",
  "refiled_repeatedly",
  "handoff_expected_vs_actual",
  "provider_must_escalate",
  "emergency_handling",
]);

/** A placed proof call waits this long for its graded call before giving up. */
export const PHONE_PROOF_WAIT_MIN = 45;

export function callProofOutcome(
  check: string,
  graderResults: unknown,
  minutesSincePlaced: number,
): ProofOutcome | "pending" {
  if (PHONE_UNPROVABLE_CHECK.has(check)) return "not_replayable";
  const graders = (graderResults as { graders?: Array<{ grader: string; pass: boolean }> } | null)?.graders;
  if (Array.isArray(graders) && graders.length) return proofOutcome(check, graders);
  return minutesSincePlaced >= PHONE_PROOF_WAIT_MIN ? "not_replayable" : "pending";
}
