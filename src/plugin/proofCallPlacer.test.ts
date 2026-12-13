import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryPluginStore } from "./store";
import { LiveCallRegistry } from "./liveSessions";
import type { LiveCallSender } from "./liveCalls";
import { FakeOutboundStore } from "../runtime/outbound/store.testkit";
import { OPERATOR_SLUG } from "./operatorLine";
import { PROOF_CALL_JTI, PROOF_CALL_MAX_SEC, placeProofCall, proofCallProblem } from "./proofCallPlacer";

const NOW = new Date("2026-12-13T18:00:00Z");
const OPERATOR = "+15550100000";
const LANE = "+18185550123";
const registries: LiveCallRegistry[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.clear();
});

async function boot(over: Record<string, string | undefined> = {}) {
  const plugin = new MemoryPluginStore();
  await plugin.setOperatorLineEnabled(true, null);
  const outbound = new FakeOutboundStore(() => NOW);
  outbound.channelDnc = plugin.channelDnc;
  const sessions = new LiveCallRegistry(() => NOW);
  registries.push(sessions);
  const sender = {
    createCall: vi.fn<LiveCallSender["createCall"]>().mockResolvedValue({ sid: "CA-proof" }),
    voiceUrlFor: vi.fn<LiveCallSender["voiceUrlFor"]>().mockResolvedValue("https://fleet.example/voice/optical"),
    voiceRoutingFor: vi.fn<NonNullable<LiveCallSender["voiceRoutingFor"]>>().mockResolvedValue({
      voiceUrl: "https://fleet.example/voice/optical", voiceApplicationSid: null, trunkSid: null,
    }),
    endCall: vi.fn<LiveCallSender["endCall"]>().mockResolvedValue({}),
  };
  const env: Record<string, string | undefined> = {
    OPERATOR_LINE_INBOUND_ENABLED: "true", OPERATOR_LINE_FROM_NUMBER: OPERATOR,
    TWILIO_ACCOUNT_SID: "AC-test", TWILIO_AUTH_TOKEN: "secret",
    DOMAIN: "fleet.example", APP_ENV: "production", ...over,
  };
  return { plugin, outbound, sessions, sender, env };
}

const REQ = { lane: "optical", phone: LANE, purpose: "Observatory proof for optical:question_repetition", callerScript: "1. I need my glasses.", openingLine: "I need my glasses." };

describe("a proof call rides the operator line (Wayne 2026-12-13: evaluate, adjust, prove)", () => {
  it("dials the lane FROM the operator number with the caller script, and commits the approval", async () => {
    const b = await boot();
    const r = await placeProofCall(REQ, b.env, NOW, { plugin: b.plugin, outbound: b.outbound, sender: b.sender, sessions: b.sessions });
    expect(r).toMatchObject({ ok: true, callSid: "CA-proof" });
    const call = b.sender.createCall.mock.calls[0][0];
    expect(call.from).toBe(OPERATOR);
    expect(call.to).toBe(LANE);
    expect(call.url).toContain(`/voice/${OPERATOR_SLUG}?`);
    expect(call.timeLimit).toBe(PROOF_CALL_MAX_SEC);
    const approvals = [...(b.plugin as unknown as { approvals: Map<string, { tokenJti: string; status: string; payload: Record<string, unknown> }> }).approvals.values()];
    expect(approvals).toHaveLength(1);
    expect(approvals[0].tokenJti).toBe(PROOF_CALL_JTI);
    expect(approvals[0].status).toBe("committed");
    expect(approvals[0].payload.callerScript).toBe(REQ.callerScript);
  });

  it("refuses without dialing when the operator number or Twilio is missing", async () => {
    expect(proofCallProblem({})).toMatch(/OPERATOR_LINE_FROM_NUMBER/);
    expect(proofCallProblem({ OPERATOR_LINE_FROM_NUMBER: OPERATOR })).toMatch(/Twilio/);
    const b = await boot({ TWILIO_AUTH_TOKEN: undefined });
    const r = await placeProofCall(REQ, b.env, NOW, { plugin: b.plugin, outbound: b.outbound, sender: b.sender, sessions: b.sessions });
    expect(r).toMatchObject({ ok: false, mayHaveSent: false });
    expect(b.sender.createCall).not.toHaveBeenCalled();
  });

  it("never dials a number that does not ring the lane on this deployment today", async () => {
    for (const url of [null, "https://fleet.example/voice/tech", "https://other.example/voice/optical", "https://webhooks.twilio.com/v1/Flows/FW1"]) {
      const b = await boot();
      b.sender.voiceRoutingFor.mockResolvedValue(url === null ? null : { voiceUrl: url, voiceApplicationSid: null, trunkSid: null });
      const r = await placeProofCall(REQ, b.env, NOW, { plugin: b.plugin, outbound: b.outbound, sender: b.sender, sessions: b.sessions });
      expect(r).toMatchObject({ ok: false, mayHaveSent: false });
      expect(b.sender.createCall).not.toHaveBeenCalled();
    }
  });

  it("never dials a number a TwiML app or SIP trunk routes (they override the Voice URL)", async () => {
    for (const over of [{ voiceApplicationSid: "AP1" }, { trunkSid: "TK1" }]) {
      const b = await boot();
      b.sender.voiceRoutingFor.mockResolvedValue({ voiceUrl: "https://fleet.example/voice/optical", voiceApplicationSid: null, trunkSid: null, ...over });
      const r = await placeProofCall(REQ, b.env, NOW, { plugin: b.plugin, outbound: b.outbound, sender: b.sender, sessions: b.sessions });
      expect(r).toMatchObject({ ok: false, mayHaveSent: false });
      expect(b.sender.createCall).not.toHaveBeenCalled();
    }
  });

  it("refuses when the operator line is switched off", async () => {
    const b = await boot();
    await b.plugin.setOperatorLineEnabled(false, null);
    const r = await placeProofCall(REQ, b.env, NOW, { plugin: b.plugin, outbound: b.outbound, sender: b.sender, sessions: b.sessions });
    expect(r).toMatchObject({ ok: false, mayHaveSent: false });
    expect(b.sender.createCall).not.toHaveBeenCalled();
  });
});
