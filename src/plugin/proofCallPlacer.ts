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
import { resolveAppDomain } from "../config/environment";
import { callEnvironment } from "../runtime/callRecord";
import { callbackRoutingProblem } from "../runtime/outbound/dialer";
import type { OutboundStore } from "../runtime/outbound/store";

/** Owner of proof-call approvals and transcripts (no bot token holds it). */
export const PROOF_CALL_JTI = "observatory-proof";
/** A proof call repeats one conversation: ten minutes is plenty. */
export const PROOF_CALL_MAX_SEC = 10 * 60;

export interface ProofCallRequest {
  /** The lane the number must ring RIGHT NOW (checked against Twilio). */
  lane: string;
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

  // The number must ring this lane on THIS deployment today, per Twilio: a
  // number reassigned since the calls were logged never hears the script.
  const domain = resolveAppDomain({
    domain: env.DOMAIN, replitDomains: env.REPLIT_DOMAINS, replitDevDomain: env.REPLIT_DEV_DOMAIN,
    isProduction: callEnvironment(env) === "production",
  });
  if (domain.source === "fallback") return refused("no_public_host");
  if (!sender.voiceRoutingFor) return refused("cannot read the number's full routing");
  let route: Awaited<ReturnType<NonNullable<LiveCallSender["voiceRoutingFor"]>>>;
  try {
    route = await sender.voiceRoutingFor(req.phone);
  } catch {
    return refused("could not read the number's routing from Twilio");
  }
  // A TwiML app or SIP trunk overrides the Voice URL: refuse rather than guess.
  if (route?.voiceApplicationSid || route?.trunkSid) return refused("the number is routed by a TwiML app or SIP trunk");
  const routing = callbackRoutingProblem(route?.voiceUrl ?? null, domain.domain, req.lane);
  if (routing) return refused(`the number does not ring the ${req.lane} lane: ${routing}`);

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
