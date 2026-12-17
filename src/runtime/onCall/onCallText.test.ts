import { describe, expect, it, vi } from "vitest";
import twilio from "twilio";
import replay from "./fixtures/onCallSmsReplay.json";
import {
  HARD_CAP_SEGMENTS,
  MAX_SEGMENTS,
  buildFallbackSms,
  buildOnCallSms,
  clip,
  gsmUnits,
  isGsm7,
  smsSegments,
  toGsm7,
} from "./onCallText";
import { buildUrgentTransferSms, urgentAlertTime } from "../../services/urgentTransferAlert";
import { takeLine } from "./providerTakeLink";
import { RETRY_GAP_MS, NEXT_LEVEL_GAP_MS, createOnCallRunner, type InCallTransferResult } from "./runner";
import { createFakeOnCallStore } from "./store.fake";
import { FINAL_DIRECTOR, IE_DIRECTOR, provider, syntheticRotation } from "./testRotation";
import { planAt } from "./routing";
import { handleOnCallSmsStatus, smsStatusUrl, callSidFrom, ON_CALL_SMS_STATUS_PATH } from "./smsStatus";
import type { OnCallConfig } from "./config";
import type { RoutingFacts } from "./store";
import type { WebhookRequest } from "../voiceWebhook";

// ── the bodies ──────────────────────────────────────────────────────────────

describe("GSM-7 and segment counting", () => {
  it("counts the way Twilio does", () => {
    expect(smsSegments("a".repeat(160))).toBe(1);
    expect(smsSegments("a".repeat(161))).toBe(2);
    expect(smsSegments("a".repeat(306))).toBe(2);
    expect(smsSegments("a".repeat(307))).toBe(3);
    // One emoji turns the whole text into UCS-2: 70 / 67.
    expect(smsSegments("\u{1F4DE}" + "a".repeat(68))).toBe(1);
    expect(smsSegments("\u{1F4DE}" + "a".repeat(69))).toBe(2);
    // GSM extension characters count twice.
    expect(gsmUnits("[]")).toBe(4);
    expect(gsmUnits("\u{1F4DE}")).toBeNull();
  });

  it("turns emoji, curly quotes, dashes, accents and the narrow no-break space into plain ASCII", () => {
    const out = toGsm7("\u{1F4DE} Don\u2019t \u201Cpanic\u201D \u2014 caf\u00E9 3:12\u202FPM [x] {y} a|b");
    expect(out).toBe("Don't \"panic\" - cafe 3:12 PM (x) (y) a/b");
    expect(isGsm7(out)).toBe(true);
  });

  it("urgentAlertTime has no U+202F (one such character made a whole text UCS-2)", () => {
    expect(urgentAlertTime(new Date("2026-12-13T21:12:00Z"))).not.toMatch(/[\u202F\u00A0]/);
    expect(isGsm7(urgentAlertTime(new Date("2026-12-13T21:12:00Z")))).toBe(true);
  });

  it("clips with an ellipsis", () => {
    expect(clip("a".repeat(30), 10)).toBe("aaaaaaa...");
    expect(clip("short", 10)).toBe("short");
  });
});

// ── replay: the real on-call texts of the last 30 days ───────────────────────

type Shape = (typeof replay)[number]["shape"];

/** Deterministic filler of exactly n characters: no patient words, only length. */
function filler(n: number | null | undefined, seed: string): string {
  if (!n) return "";
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
  let s = "";
  let i = seed.length;
  while (s.length < n) s += (s ? " " : "") + words[i++ % words.length];
  return s.slice(0, n).trimEnd().padEnd(n, "x");
}

const CALLBACK = "+15550100000";
const LINK = (n: number) => "https://" + "h".repeat(Math.max(0, n - 8));

/** The text main built for this shape: the old builder, the old note and the old link line. */
function legacyBody(s: Shape, key: string): string {
  const body = buildUrgentTransferSms(
    {
      callerNumber: s.fromLen ? CALLBACK : undefined,
      escalationDetails: {
        ...(s.patientLen ? { patientFirstName: filler(s.patientLen - 1, key + "p"), patientLastName: "x" } : {}),
        ...(s.dob ? { patientDob: "January 1, 1980" } : {}),
        ...(s.callbackLen ? { callbackNumber: CALLBACK } : {}),
        ...(s.reasonLen ? { reason: filler(s.reasonLen, key + "r") } : {}),
        ...(s.symptomsLen ? { symptomsSummary: filler(s.symptomsLen, key + "s") } : {}),
        ...(s.urgentPatient ? { callerType: "patient_urgent" } : {}),
        ...(s.spanish ? { callerLanguage: "es" as const } : {}),
      },
      note: s.noteLen ? filler(s.noteLen, key + "n") : undefined,
      kind: s.head as "transfer" | "callback" | "routed",
    },
    "9:12 PM",
  );
  return s.linkLen ? body + takeLine(LINK(s.linkLen)) : body;
}

/** The text this change builds for the same facts. */
function newBody(s: Shape, key: string): string {
  return buildOnCallSms({
    kind: s.head as "transfer" | "callback" | "routed",
    time: "9:12 PM",
    ticketNumber: "VA-90000",
    callerNumber: s.fromLen ? CALLBACK : undefined,
    note: s.noteLen ? filler(s.noteLen, key + "n") : undefined,
    link: s.linkLen ? LINK(Math.min(s.linkLen, 121)) : null,
    details: {
      ...(s.patientLen ? { patientFirstName: filler(s.patientLen - 1, key + "p"), patientLastName: "x" } : {}),
      ...(s.dob ? { patientDob: "January 1, 1980" } : {}),
      ...(s.callbackLen ? { callbackNumber: CALLBACK } : {}),
      ...(s.reasonLen ? { reason: filler(s.reasonLen, key + "r") } : {}),
      ...(s.symptomsLen ? { symptomsSummary: filler(s.symptomsLen, key + "s") } : {}),
      ...(s.urgentPatient ? { callerType: "patient_urgent" } : {}),
      ...(s.spanish ? { callerLanguage: "es" } : {}),
    },
  });
}

describe("replay of the on-call texts sent since 2026-11-30 (ids only, lengths only, no patient data)", () => {
  const rows = replay.map((r) => ({ ...r, legacy: smsSegments(legacyBody(r.shape, r.messageSid)), next: newBody(r.shape, r.messageSid) }));

  it("covers escalations 36 and 37 (today) and the five 30019 texts of escalations 34 and 35 (Dec 12)", () => {
    const ids = new Set(rows.map((r) => r.escalationId));
    expect(ids.has(36)).toBe(true);
    expect(ids.has(37)).toBe(true);
    expect(rows.filter((r) => r.oldError === "30019" || r.oldError === 30019).length).toBe(13);
    expect(rows.filter((r) => r.escalationId === 36 || r.escalationId === 37).some((r) => r.reconstructed)).toBe(true);
    expect(rows.length).toBe(83);
  });

  it("the old builder reproduces Twilio's own segment counts, to within one segment", () => {
    const real = rows.filter((r) => !r.reconstructed);
    const off = real.filter((r) => Math.abs(r.legacy - (r.oldSegments as number)) > 1);
    expect(off.map((r) => r.messageSid)).toEqual([]);
  });

  it("main builds texts of 11 or more segments for the refused shapes; this change builds none", () => {
    const refused = rows.filter((r) => r.oldError === "30019" || r.oldError === 30019);
    const legacyOver10 = rows.filter((r) => r.legacy > HARD_CAP_SEGMENTS);
    const nextOver10 = rows.filter((r) => smsSegments(r.next) > HARD_CAP_SEGMENTS);
    expect(refused.length).toBeGreaterThan(0);
    // main: at least one replayed text lands at 11 or more (the carrier's refusal point)
    expect(legacyOver10.length).toBeGreaterThan(0);
    expect(nextOver10).toEqual([]);
  });

  it("every replayed text is GSM-7 and at most 5 segments, with the link, ticket id and callback number kept", () => {
    for (const r of rows) {
      expect(isGsm7(r.next), r.messageSid).toBe(true);
      expect(smsSegments(r.next), r.messageSid).toBeLessThanOrEqual(MAX_SEGMENTS);
      expect(r.next, r.messageSid).toContain("Ticket: VA-90000");
      expect(r.next, r.messageSid).toContain("URGENT");
      if (r.shape.callbackLen) expect(r.next, r.messageSid).toContain("Callback: " + CALLBACK);
      if (r.shape.linkLen) expect(r.next, r.messageSid).toContain("Taken? Tap: https://");
      if (r.shape.linkLen) expect(r.next, r.messageSid).toContain(LINK(Math.min(r.shape.linkLen, 121)));
    }
  });

  it("a worst case (very long reason, symptoms and note) still fits", () => {
    const body = buildOnCallSms({
      kind: "callback",
      time: "9:12 PM",
      ticketNumber: "VA-97302",
      callerNumber: CALLBACK,
      note: filler(900, "n"),
      link: LINK(160),
      details: { patientFirstName: filler(40, "f"), patientLastName: filler(40, "l"), patientDob: "January 1, 1980", callbackNumber: CALLBACK, reason: filler(900, "r"), symptomsSummary: filler(900, "s"), providerInfo: filler(500, "p"), callerType: "healthcare_provider", callerLanguage: "es" },
    });
    expect(isGsm7(body)).toBe(true);
    expect(smsSegments(body)).toBeLessThanOrEqual(MAX_SEGMENTS);
    expect(body).toContain("Ticket: VA-97302");
    expect(body).toContain(LINK(160));
  });

  it("prints the before/after table (counts only)", () => {
    const hist = (f: (r: (typeof rows)[number]) => number) => {
      const h: Record<number, number> = {};
      for (const r of rows) h[f(r)] = (h[f(r)] ?? 0) + 1;
      return h;
    };
    const table = { texts: rows.length, mainOver10: rows.filter((r) => r.legacy > 10).length, prOver10: rows.filter((r) => smsSegments(r.next) > 10).length, mainOver5: rows.filter((r) => r.legacy > 5).length, prOver5: rows.filter((r) => smsSegments(r.next) > 5).length, mainSegments: hist((r) => r.legacy), prSegments: hist((r) => smsSegments(r.next)) };
    console.log("REPLAY_TABLE " + JSON.stringify(table));
    expect(table.prOver10).toBe(0);
  });
});

describe("the fallback text", () => {
  it("keeps the ticket id, callback number and link in one or two segments, GSM-7", () => {
    const b = buildFallbackSms({ ticketNumber: "VA-97302", callbackNumber: CALLBACK, link: LINK(121) });
    expect(isGsm7(b)).toBe(true);
    expect(smsSegments(b)).toBeLessThanOrEqual(2);
    expect(b).toContain("Ticket: VA-97302");
    expect(b).toContain("Callback: " + CALLBACK);
    expect(b).toContain("Taken? Tap: " + LINK(121));
  });
});

// ── through the runner ───────────────────────────────────────────────────────

const LIVE: OnCallConfig = { mode: "live", testPhones: [], callerId: "+15550000000", requireKept: false };
const WED_NIGHT = new Date("2026-12-03T06:30:00Z");
const SID = "CA00000000000000000000000000000001";
const ROUTING: RoutingFacts = {
  reason: "on_call",
  window: "off_hours",
  weekStartsOn: "2026-12-01",
  source: "schedule",
  notes: [],
};
// Long, emoji-laden details like the real ones, no real data.
const LONG_DETAILS = {
  callerType: "patient_urgent",
  patientFirstName: "Test",
  patientLastName: "Patient",
  patientDob: "January 1, 1980",
  callbackNumber: "+15550199999",
  reason: "Patient says her eye is swollen \u{1F62D}, red, with discharge, and she would call the pain \u201Csevere\u201D \u2014 started yesterday and worse today. ".repeat(2),
  symptomsSummary: "Swelling, redness, discharge, severe pain, sensitivity to light, blurry vision since last night. ".repeat(3),
};
const LINK_ENV = { TWILIO_AUTH_TOKEN: "test-token-for-links" };
const phoneOf = (id: number) => provider(id, "x").phone;

function harness(over: { ticket?: string | Error | null } = {}) {
  let clock = new Date(WED_NIGHT);
  const now = () => new Date(clock);
  const store = createFakeOnCallStore(syntheticRotation(), now);
  const texts: Array<{ to: string; from: string; body: string; callSid?: string }> = [];
  let n = 0;
  const sendSms = vi.fn(async (m: { to: string; from: string; body: string; callSid?: string }) => {
    texts.push(m);
    return { sid: "SM" + String(++n).padStart(32, "0") };
  });
  const calls: Array<{ to: string; statusCallback: string }> = [];
  const runner = createOnCallRunner({
    store,
    config: LIVE,
    host: "voice.example.test",
    linkEnv: LINK_ENV,
    sendSms,
    ...(over.ticket !== null
      ? { ticketNumberFor: async () => { if (over.ticket instanceof Error) throw over.ticket; return over.ticket ?? "VA-97302"; } }
      : {}),
    placeCall: async (c: any) => {
      calls.push(c);
      return { sid: "CA9" + String(++n).padStart(31, "0") };
    },
    notifyUrgent: async () => {},
    endCall: async () => {},
    now,
    log: vi.fn(),
  });
  const inCall = (outcome: "no_answer" | "accepted"): InCallTransferResult => {
    const plan = planAt(WED_NIGHT, syntheticRotation());
    return {
      callSid: SID,
      mode: "live",
      plan,
      routing: ROUTING,
      details: LONG_DETAILS as any,
      callerNumber: "+15550199999",
      warm: { outcome, dialedTo: plan.levels[0].phone, endedAt: new Date(WED_NIGHT.getTime() + 40_000) },
      levelStartedAt: WED_NIGHT,
      preDialSms: { ok: true, sid: "SM0", at: WED_NIGHT },
    };
  };
  return { store, runner, texts, calls, sendSms, inCall, at: (d: Date) => { clock = new Date(d); }, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); }, now };
}

async function walkChain(h: ReturnType<typeof harness>) {
  const esc = await h.runner.afterInCallTransfer(h.inCall("no_answer"));
  h.at(esc!.nextAt!);
  await h.runner.tick();
  const lastCall = () => [...h.store.attempts.values()].filter((a) => a.kind === "call").pop()!;
  await h.runner.onProviderStatus(lastCall().id, "no-answer");
  await h.runner.tick();
  h.advance(NEXT_LEVEL_GAP_MS);
  await h.runner.tick();
  await h.runner.onProviderStatus(lastCall().id, "no-answer");
  h.advance(RETRY_GAP_MS);
  await h.runner.tick();
  await h.runner.onProviderStatus(lastCall().id, "completed");
  await h.runner.tick();
  h.advance(NEXT_LEVEL_GAP_MS);
  await h.runner.tick();
}

describe("every text the runner sends (fails on main: emoji, 12 to 14 segments)", () => {
  it("is GSM-7, at most 5 segments, and names the ticket, the callback number and the taken link, on every level and reminder", async () => {
    const h = harness();
    await walkChain(h);
    expect(h.texts.length).toBeGreaterThanOrEqual(4);
    const levels = new Set(h.texts.map((t) => t.to));
    expect(levels.has(phoneOf(1))).toBe(true);
    expect(levels.has(phoneOf(IE_DIRECTOR))).toBe(true);
    expect(levels.has(phoneOf(FINAL_DIRECTOR))).toBe(true);
    for (const t of h.texts) {
      expect(isGsm7(t.body), t.body).toBe(true);
      expect(smsSegments(t.body)).toBeLessThanOrEqual(MAX_SEGMENTS);
      expect(t.body).toContain("Ticket: VA-97302");
      expect(t.body).toContain("Callback: +15550199999");
      expect(t.body).toContain("Taken? Tap: https://voice.example.test/voice/on-call/take/");
      expect(t.body).toContain("URGENT");
      expect(t.callSid).toBe(SID);
    }
    expect(h.texts.some((t) => /ESCALATED/.test(t.body))).toBe(true);
    expect(h.texts.some((t) => /REMINDER/.test(t.body))).toBe(true);
  });

  it("goes without a ticket id, not late, when the ticket read fails", async () => {
    const h = harness({ ticket: new Error("storage down") });
    await walkChain(h);
    expect(h.texts.length).toBeGreaterThan(0);
    for (const t of h.texts) {
      expect(t.body).not.toContain("Ticket:");
      expect(smsSegments(t.body)).toBeLessThanOrEqual(MAX_SEGMENTS);
    }
  });
});

describe("a text the carrier refused", () => {
  async function refused() {
    const h = harness();
    await walkChain(h);
    const escalated = [...h.store.attempts.values()].find((a) => a.kind === "sms" && a.levelIndex === 1)!;
    return { h, escalated };
  }

  it("is followed by one short fallback text with the ticket id, callback number and link, and logged", async () => {
    const { h, escalated } = await refused();
    const before = h.texts.length;
    await h.runner.onSmsStatus(SID, escalated.smsSid!, "undelivered", "30019");
    expect(h.texts.length).toBe(before + 1);
    const fb = h.texts[h.texts.length - 1];
    expect(fb.to).toBe(escalated.dialedTo);
    expect(fb.from).toBe(LIVE.callerId);
    expect(isGsm7(fb.body)).toBe(true);
    expect(smsSegments(fb.body)).toBeLessThanOrEqual(2);
    expect(fb.body).toContain("Ticket: VA-97302");
    expect(fb.body).toContain("Callback: +15550199999");
    expect(fb.body).toContain("Taken? Tap: https://voice.example.test/voice/on-call/take/");
    expect(h.store.smsEvents.map((e) => e.eventType)).toEqual(["sms_undelivered", "sms_fallback_sent"]);
    expect(h.store.smsEvents[0].detail).toMatchObject({ errorCode: "30019", status: "undelivered", level: 1 });
    // The same refusal reported twice sends nothing more.
    await h.runner.onSmsStatus(SID, escalated.smsSid!, "undelivered", "30019");
    expect(h.texts.length).toBe(before + 1);
  });

  it("sends one fallback per recipient, however many of its texts are refused", async () => {
    const { h } = await refused();
    const level1 = [...h.store.attempts.values()].filter((a) => (a.kind === "sms" || a.kind === "nudge_sms") && a.levelIndex === 1 && a.smsSid);
    expect(level1.length).toBeGreaterThanOrEqual(2);
    const before = h.texts.length;
    for (const a of level1) await h.runner.onSmsStatus(SID, a.smsSid!, "failed", "30003");
    expect(h.texts.length).toBe(before + 1);
    expect(h.store.smsEvents.filter((e) => e.eventType === "sms_fallback_skipped").length).toBe(level1.length - 1);
  });

  it("is not followed by another when the fallback is itself refused", async () => {
    const { h, escalated } = await refused();
    await h.runner.onSmsStatus(SID, escalated.smsSid!, "undelivered", "30019");
    const fbSid = (await h.sendSms.mock.results[h.sendSms.mock.results.length - 1].value).sid as string;
    const before = h.texts.length;
    await h.runner.onSmsStatus(SID, fbSid, "undelivered", "30019");
    expect(h.texts.length).toBe(before);
    expect(h.store.smsEvents.map((e) => e.eventType)).toContain("sms_fallback_undelivered");
  });

  it("is ignored when delivered, and gets no fallback when the chain has ended or the text matches nothing", async () => {
    const { h, escalated } = await refused();
    const before = h.texts.length;
    await h.runner.onSmsStatus(SID, escalated.smsSid!, "delivered", "");
    await h.runner.onSmsStatus(SID, "SM" + "9".repeat(32), "undelivered", "30019");
    expect(h.texts.length).toBe(before);
    expect(h.store.smsEvents.map((e) => e.eventType)).toEqual(["sms_undelivered_unmatched"]);
    // Close the chain: a provider took the patient.
    const call = [...h.store.attempts.values()].filter((a) => a.kind === "call").pop()!;
    await h.runner.onProviderAck(call.id, "1");
    await h.runner.onSmsStatus(SID, escalated.smsSid!, "undelivered", "30019");
    expect(h.texts.length).toBe(before);
    expect(h.store.smsEvents.map((e) => e.eventType)).toContain("sms_fallback_skipped");
  });
});

// ── the webhook ──────────────────────────────────────────────────────────────

const AUTH = "test-auth-token";
const HOST = "voice.example.test";
function smsReq(query: string, body: Record<string, string>, sign = true): WebhookRequest {
  const url = "https://" + HOST + ON_CALL_SMS_STATUS_PATH + query;
  return {
    headers: { host: HOST, "x-forwarded-proto": "https", "x-twilio-signature": sign ? twilio.getExpectedTwilioSignature(AUTH, url, body) : "bad" },
    body,
    originalUrl: ON_CALL_SMS_STATUS_PATH + query,
  };
}

describe("the delivery-status webhook", () => {
  const onSmsStatus = vi.fn(async () => {});
  const d = () => ({ env: { TWILIO_AUTH_TOKEN: AUTH }, runner: { onProviderAck: async () => "closed" as const, onProviderStatus: async () => {}, onSmsStatus }, log: vi.fn() });

  it("names the call in the status callback url, and only for a real call id", () => {
    expect(smsStatusUrl(HOST, SID)).toBe("https://voice.example.test/voice/on-call/sms-status?call=" + SID);
    expect(smsStatusUrl(undefined, SID)).toBeUndefined();
    expect(smsStatusUrl(HOST, "not-a-call")).toBeUndefined();
    expect(callSidFrom("/x?call=" + SID)).toBe(SID);
    expect(callSidFrom("/x?call=zzz")).toBeNull();
  });

  it("hands a signed status to the runner, and refuses an unsigned one", async () => {
    const body = { MessageSid: "SM" + "a".repeat(32), MessageStatus: "undelivered", ErrorCode: "30019" };
    const ok = await handleOnCallSmsStatus(smsReq("?call=" + SID, body), d());
    expect(ok.status).toBe(200);
    expect(onSmsStatus).toHaveBeenCalledWith(SID, body.MessageSid, "undelivered", "30019");
    onSmsStatus.mockClear();
    const bad = await handleOnCallSmsStatus(smsReq("?call=" + SID, body, false), d());
    expect(bad.status).toBe(403);
    expect(onSmsStatus).not.toHaveBeenCalled();
  });

  it("answers 200 even when the runner throws", async () => {
    const dd = d();
    dd.runner.onSmsStatus = vi.fn(async () => { throw new Error("boom"); });
    const out = await handleOnCallSmsStatus(smsReq("?call=" + SID, { MessageSid: "SM" + "b".repeat(32), MessageStatus: "failed" }), dd);
    expect(out.status).toBe(200);
  });
});
