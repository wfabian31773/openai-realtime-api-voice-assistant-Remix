/**
 * Phone proof (Wayne 2026-12-13: "then you place a call and repeat the
 * conversation that triggered the fix ... The Grok Bots already have an
 * operator line"). The Observatory places ONE operator-line call to a lane's
 * own number, with a caller script built from the finding's recorded caller
 * lines. Same path the bots use (prepare, confirm, placeOperatorCall), under
 * the server's own token id instead of a bot's.
 *
 * The lane treats the call as a test because it comes FROM the operator
 * number (src/runtime/proofCall.ts): read tools only, no ticket, no page.
 */
import { consumeConfirmToken, markCommitted, markFailed, markUnknown, prepareContact } from "./approvals";
import { boundOutboundStore, boundPluginStore } from "./bindings";
import { createLiveCallSender, placeOperatorCall, type LiveCallSender } from "./liveCalls";
import { liveCallRegistry, type LiveCallRegistry } from "./liveSessions";
import { operatorFromProblem, operatorMaxDurationSec } from "./operatorLine";
import type { PluginStore } from "./store";
import type { OutboundStore } from "../runtime/outbound/store";

/** Owner of proof-call approvals and transcripts (no bot token holds it). */
export const PROOF_CALL_JTI = "observatory-proof";
/** A proof call repeats one conversation: ten minutes is plenty. */
export const PROOF_CALL_MAX_SEC = 10 * 60;

export interface ProofCallRequest {
  phone: string;
  purpose: string;
  callerScript: string;
  openingLine?: string;
}

export type ProofCallResult =
  | { ok: true; callSid: string; sessionId?: string }
  | { ok: false; reason: string; mayHaveSent: boolean };

type Env = Record<string, string | undefined>;

export function proofCallProblem(env: Env): string | null {
  const from = operatorFromProblem(env);
  if (from) return from;
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return "Twilio is not configured";
  return null;
}

export async function placeProofCall(
  req: ProofCallRequest,
  env: Env = process.env,
  now: Date = new Date(),
  deps: {
    plugin?: PluginStore | null;
    outbound?: OutboundStore | null;
    sender?: LiveCallSender | null;
    sessions?: LiveCallRegistry;
  } = {},
): Promise<ProofCallResult> {
  const refused = (reason: string): ProofCallResult => ({ ok: false, reason, mayHaveSent: false });
  const problem = proofCallProblem(env);
  if (problem) return refused(problem);
  const plugin = deps.plugin === undefined ? boundPluginStore() : deps.plugin;
  const outbound = deps.outbound === undefined ? boundOutboundStore() : deps.outbound;
  const sender = deps.sender === undefined ? createLiveCallSender(env) : deps.sender;
  if (!plugin || !outbound || !sender) return refused("operator line storage or Twilio unavailable");

  const payload = {
    callKind: "operator",
    phone: req.phone,
    purpose: req.purpose,
    callerScript: req.callerScript,
    ...(req.openingLine ? { openingLine: req.openingLine } : {}),
    initiated_by: "owner_request",
    maxDurationSec: Math.min(PROOF_CALL_MAX_SEC, operatorMaxDurationSec(env)),
  };
  const prepared = await prepareContact(
    plugin, PROOF_CALL_JTI, { channel: "call", payload } as never, now, "operator", env,
  );
  if (!prepared.ok) return refused(`prepare_failed: ${prepared.error}`);
  if (!prepared.confirmToken) return refused("operator call needs an approval tap");
  const consumed = await consumeConfirmToken(plugin, prepared.confirmToken, now);
  if (!consumed.ok) return refused(`confirm_failed: ${consumed.error}`);
  const row = consumed.approval;
  let result: Awaited<ReturnType<typeof placeOperatorCall>>;
  try {
    result = await placeOperatorCall(
      { store: outbound, plugin, sender, sessions: deps.sessions ?? liveCallRegistry, env },
      row,
      now,
    );
  } catch {
    // placeOperatorCall settles its own failures; a throw here means unknown.
    await markUnknown(plugin, row.id, { reason: "send_unknown" }, now).catch(() => null);
    return { ok: false, reason: "send_unknown", mayHaveSent: true };
  }
  if (result.ok) {
    await markCommitted(plugin, row.id, { callSid: result.callSid, sessionId: result.sessionId, live: true }, now)
      .catch(() => null);
    return { ok: true, callSid: result.callSid, sessionId: result.sessionId };
  }
  const mark = result.mayHaveSent ? markUnknown : markFailed;
  await mark(plugin, row.id, { reason: result.reason }, now).catch(() => null);
  return { ok: false, reason: result.reason, mayHaveSent: result.mayHaveSent };
}
