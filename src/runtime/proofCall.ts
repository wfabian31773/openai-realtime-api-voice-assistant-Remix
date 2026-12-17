/**
 * PROOF CALLS ARE TESTS (Wayne, card 2026-12-13: "Mark them as tests").
 *
 * Wayne's loop is evaluate, adjust, prove. The phone half of "prove" is the
 * operator line ringing a lane and repeating the conversation that triggered a
 * fix. Those calls arrive FROM the operator line's own number. On such a call
 * the agent behaves exactly as for a patient, but nothing it does reaches
 * staff: every tool that is not a pure read answers with a simulated success
 * (no ticket, text, booking, transfer or on-call page), and the teardown
 * filers (sweep, lane floors, setup-failure floor) do not run.
 *
 * Read tools still run, so the lookups the agent depends on behave as live.
 * An allowlist on purpose: a tool added later is simulated until named here.
 */
import type { BoundAgent } from "./agentBinding";

type Env = Record<string, string | undefined>;

export const PROOF_SAFE_TOOL =
  /^(?:lookup_[a-z_]+|list_locations|get_[a-z_]+|check_open_tickets|check_patient_appointments|resolve_location|classify_[a-z_]+|set_spoken_language)$/;

/** True for a call that comes FROM the operator line's number (a proof call). */
export function isProofCall(callerPhone: string | null | undefined, env: Env = process.env): boolean {
  const operator = env.OPERATOR_LINE_FROM_NUMBER?.trim();
  return Boolean(operator && callerPhone && callerPhone.trim() === operator);
}

/** The agent as a proof call gets it: reads run, everything else is simulated and recorded. */
export function proofSafeAgent(bound: BoundAgent): { agent: BoundAgent; simulated: Array<{ name: string; args: Record<string, unknown> }> } {
  const simulated: Array<{ name: string; args: Record<string, unknown> }> = [];
  const agent: BoundAgent = {
    ...bound,
    async dispatch(name, args) {
      if (PROOF_SAFE_TOOL.test(name)) return bound.dispatch(name, args);
      simulated.push({ name, args });
      console.info(`[proof-call] simulated ${name} (test call from the operator line)`);
      return {
        ok: true,
        output: JSON.stringify({ success: true, simulated: true, test: true, ticketNumber: `TEST-${simulated.length}` }),
      };
    },
  };
  return { agent, simulated };
}
