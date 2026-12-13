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
}
