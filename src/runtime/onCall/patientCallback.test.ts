/**
 * "Call patient" (Wayne, 2026-12-15): the patient is called first, from the
 * clinic number, with machine detection; the provider is rung only once a
 * person answers; 3 calls in all; then the patient and provider are texted.
 * Synthetic numbers only.
 */
import { describe, expect, it, vi } from "vitest";
import twilio from "twilio";
import {
  ON_CALL_CALL_PATIENT_PATH,
  PATIENT_ANSWER_PATH,
  PATIENT_BRIDGE_DONE_PATH,
  PATIENT_CALL_ATTEMPTS,
  PATIENT_RETRY_GAP_MS,
  PATIENT_SESSION_TTL_MS,
  PATIENT_STATUS_PATH,
  PROVIDER_WHISPER_ACK_PATH,
  PROVIDER_WHISPER_PATH,
  answeredByAPerson,
  callPatientLink,
  callPatientPageGet,
  callPatientPagePost,
  callPatientToken,
  createPatientCallback,
  readCallPatientToken,
} from "./patientCallback";
import { readTakeToken, takeToken } from "./providerTakeLink";
import { createOnCallRunner, type InCallTransferResult } from "./runner";
import { createFakeOnCallStore } from "./store.fake";
import { syntheticRotation } from "./testRotation";
import { planAt } from "./routing";
import type { OnCallConfig } from "./config";
import type { WebhookRequest } from "../voiceWebhook";

const AUTH_TOKEN = "test-auth-token";
const HOST = "voice.example.test";
const CLINIC = "+15550001111";
const ENV = { ON_CALL_LINK_SECRET: "synthetic-link-secret", TWILIO_AUTH_TOKEN: AUTH_TOKEN, ON_CALL_PATIENT_CALLER_ID: CLINIC };
const LIVE: OnCallConfig = { mode: "live", testPhones: [], callerId: "+15550000000", requireKept: false };
const WED_NIGHT = new Date("2026-12-03T06:30:00Z");
const PATIENT = "+15550199999";

function signed(url: string, body: Record<string, string>): WebhookRequest {
  const u = new URL(url);
  return {
    headers: { host: HOST, "x-forwarded-proto": "https", "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, body) },
    body,
    originalUrl: `${u.pathname}${u.search}`,
  };
}

function harness(config: OnCallConfig = LIVE) {
  let clock = new Date(WED_NIGHT);
  const now = () => new Date(clock);
  const store = createFakeOnCallStore(syntheticRotation(), now);
  const texts: Array<{ to: string; from: string; body: string }> = [];
  const providerCalls: any[] = [];
  let sid = 0;
  const runner = createOnCallRunner({
    store,
    config,
    host: HOST,
    linkEnv: ENV,
    callPatientLink: (id, level) => callPatientLink(ENV, HOST, id, level),
    sendSms: async (m) => {
      texts.push(m);
      return { sid: `SM${++sid}` };
    },
    placeCall: async (c) => {
      providerCalls.push(c);
      return { sid: `CA9${String(++sid).padStart(31, "0")}` };
    },
    notifyUrgent: async () => {},
    endCall: async () => {},
    now,
    log: () => {},
  });
  const patientCalls: any[] = [];
  const patientTexts: Array<{ to: string; from: string; body: string }> = [];
  const timers: Array<() => void> = [];
  const guards: Array<() => void> = [];
  const prunes: Array<() => void> = [];
  let failPatientText = false;
  const lines: string[] = [];
  const cb = createPatientCallback({
    env: ENV,
    host: HOST,
    clinicNumber: CLINIC,
    providerCallerId: config.callerId,
    rotationMode: config.mode,
    testPhones: config.testPhones,
    getEscalation: (id) => store.getEscalation(id),
    take: (id, level) => runner.onProviderTap(id, level),
    placeCall: vi.fn(async (c) => {
      patientCalls.push(c);
      return { sid: `CAP${String(patientCalls.length).padStart(31, "0")}` };
    }),
    sendSms: async (m) => {
      if (failPatientText && m.to === PATIENT) throw new Error("carrier refused");
      patientTexts.push(m);
      return { sid: `SMP${patientTexts.length}` };
    },
    setTimer: (fn, ms) => {
      if (ms >= PATIENT_SESSION_TTL_MS - 3_600_000) prunes.push(fn);
      else (ms === PATIENT_RETRY_GAP_MS ? timers : guards).push(fn);
      return 0 as any;
    },
    now: () => clock.getTime(),
    log: (l) => lines.push(l),
  });
  const plan = planAt(WED_NIGHT, syntheticRotation());
  const open = async () => {
    const r: InCallTransferResult = {
      callSid: "CA00000000000000000000000000000001",
      mode: config.mode === "test" ? "test" : "live",
      plan,
      routing: { reason: "on_call", window: "x", weekStartsOn: "2026-11-30", source: "test", notes: [] },
      details: { reason: "Synthetic reason", callbackNumber: PATIENT },
      callerNumber: PATIENT,
      warm: { outcome: "no_answer", dialedTo: plan.levels[0].phone, endedAt: new Date(WED_NIGHT.getTime() + 40_000) },
      levelStartedAt: WED_NIGHT,
      preDialSms: { ok: true, sid: "SM0", at: WED_NIGHT },
    };
    const esc = await runner.afterInCallTransfer(r);
    clock = new Date(esc!.nextAt!);
    await runner.tick();
    return esc!;
  };
  const runTimers = async () => {
    const due = timers.splice(0);
    for (const t of due) t();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { prunes, guards, failPatientTextNow: () => (failPatientText = true), store, runner, cb, texts, providerCalls, patientCalls, patientTexts, timers, runTimers, lines, open, plan, advance: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("the Call patient link", () => {
  it("is signed apart from the Taken link, and is only made once a clinic number is set", () => {
    const token = callPatientToken(ENV, 29, 1)!;
    expect(readCallPatientToken(ENV, token)).toEqual({ escalationId: 29, levelIndex: 1 });
    expect(readTakeToken(ENV, token)).toBeNull();
    expect(readCallPatientToken(ENV, takeToken(ENV, 29, 1)!)).toBeNull();
    expect(callPatientLink(ENV, HOST, 29, 1)).toBe(`https://${HOST}${ON_CALL_CALL_PATIENT_PATH}/${token}`);
    expect(callPatientLink({ ON_CALL_LINK_SECRET: "k" }, HOST, 29, 1)).toBeNull();
    expect(callPatientLink({ ...ENV, OPERATOR_LINE_FROM_NUMBER: CLINIC }, HOST, 29, 1)).toBeNull();
  });

  it("opening it calls nobody; the button does", async () => {
    const page = callPatientPageGet(ENV, callPatientToken(ENV, 29, 0)!);
    expect(page.body).toContain('<form method="post">');
    const tap = vi.fn(async () => "calling" as const);
    const done = await callPatientPagePost(ENV, callPatientToken(ENV, 29, 0)!, tap);
    expect(tap).toHaveBeenCalledWith(29, 0);
    expect(done.body).toContain("Calling the patient now");
    expect((await callPatientPagePost(ENV, "29.0.forged", tap)).status).toBe(404);
  });

  it('replaces the Taken link in the level\'s text ("there is no need for a taken button any longer")', async () => {
    const h = harness();
    await h.open();
    const body = h.texts[h.texts.length - 1].body;
    expect(body).not.toContain("Taken? Tap:");
    expect(body).toContain("tap Call patient below");
    expect(body).toContain(`Call patient from clinic line? Tap: https://${HOST}${ON_CALL_CALL_PATIENT_PATH}/`);
  });

  it("names the provider who tapped: each level's link is its own, and only that level's phone is joined", async () => {
    const h = harness();
    const esc = await h.open();
    const token = /call-patient\/(\S+)/.exec(h.texts[h.texts.length - 1].body)![1];
    expect(readCallPatientToken(ENV, token)).toEqual({ escalationId: esc.id, levelIndex: 0 });
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("calling");
    await flush();
    const answer = await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    expect(answer.body).toContain(`>${h.plan.levels[0].phone}</Number>`);
    for (const other of h.plan.levels.slice(1)) if (other.phone) expect(answer.body).not.toContain(other.phone);
  });
});

describe("calling the patient first, provider only on a live answer", () => {
  it("the tap takes the patient (no more pages) and calls the patient from the clinic number", async () => {
    const h = harness();
    const esc = await h.open();
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("calling");
    await flush();
    expect((await h.store.getEscalation(esc.id))!.status).toBe("accepted");
    expect(h.patientCalls).toHaveLength(1);
    expect(h.patientCalls[0]).toMatchObject({ to: PATIENT, from: CLINIC, machineDetection: "Enable" });
    // Nothing else is paged however long we wait.
    const before = h.providerCalls.length + h.texts.length;
    h.advance(3_600_000);
    await h.runner.tick();
    expect(h.providerCalls.length + h.texts.length).toBe(before);
    // A second tap does not start a second call.
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("already_calling");
  });

  it("a person answers: hold line, then the provider is dialled from the on-call line with a whisper", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    const answer = await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human", CallStatus: "in-progress" }));
    expect(answer.body).toContain("Please hold while we connect you");
    expect(answer.body).toContain(`<Dial callerId="${LIVE.callerId}"`);
    expect(answer.body).toContain(h.plan.levels[0].phone);
    expect(answer.body).not.toContain(CLINIC.slice(1) + "</Number>");
    const whisperUrl = /<Number url="([^"]+)"/.exec(answer.body)![1].replace(/&amp;/g, "&");
    expect(whisperUrl).toContain(PROVIDER_WHISPER_PATH);
    const whisper = await h.cb.whisper(signed(whisperUrl, {}));
    expect(whisper.body).toContain("<Gather");
    const ackUrl = /action="([^"]+)"/.exec(whisper.body)![1].replace(/&amp;/g, "&");
    expect(ackUrl).toContain(PROVIDER_WHISPER_ACK_PATH);
    const ack = await h.cb.whisperAck(signed(ackUrl, { Digits: "1" }));
    expect(ack.body).not.toContain("Hangup");
    expect(ack.body).not.toContain("<Say");
    const doneUrl = /action="([^"]+)"/.exec(answer.body)![1].replace(/&amp;/g, "&");
    expect(doneUrl).toContain(PATIENT_BRIDGE_DONE_PATH);
    // The patient leg's status can arrive before the bridge's: it settles nothing.
    await h.cb.status(signed(h.patientCalls[0].statusCallback, { CallStatus: "completed", AnsweredBy: "human" }));
    expect(h.patientTexts).toHaveLength(0);
    await h.cb.bridgeDone(signed(doneUrl, { DialCallStatus: "completed", DialBridged: "true" }));
    expect(h.cb.active()).toBe(0);
    expect(h.patientTexts).toHaveLength(0);
  });

  it("a voicemail hears nothing and the provider is never rung; 3 calls, then the patient and provider are texted", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    for (let n = 1; n <= PATIENT_CALL_ATTEMPTS; n++) {
      const call = h.patientCalls[n - 1];
      expect(call).toBeDefined();
      const vm = await h.cb.answer(signed(call.url, { AnsweredBy: "machine_start" }));
      expect(vm.body).toContain("<Hangup/>");
      expect(vm.body).not.toContain("<Dial");
      expect(vm.body).not.toContain("<Say");
      await h.cb.status(signed(call.statusCallback, { CallStatus: n === 2 ? "no-answer" : "completed", AnsweredBy: "machine_start" }));
      if (n < PATIENT_CALL_ATTEMPTS) {
        expect(h.timers).toHaveLength(1);
        await h.runTimers();
      }
    }
    await flush();
    expect(h.patientCalls).toHaveLength(PATIENT_CALL_ATTEMPTS);
    expect(h.timers).toHaveLength(0);
    expect(h.patientTexts).toHaveLength(2);
    expect(h.patientTexts[0]).toMatchObject({ to: PATIENT, from: CLINIC });
    expect(h.patientTexts[0].body).toContain("call us back at (555) 000-1111");
    expect(h.patientTexts[1]).toMatchObject({ to: h.plan.levels[0].phone, from: LIVE.callerId });
    expect(h.cb.active()).toBe(0);
  });

  it("a provider who misses the bridge: the patient is told the doctor will call back, and the provider can tap again", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    const answer = await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    const doneUrl = /action="([^"]+)"/.exec(answer.body)![1].replace(/&amp;/g, "&");
    const done = await h.cb.bridgeDone(signed(doneUrl, { DialCallStatus: "no-answer" }));
    await flush();
    await flush();
    expect(done.body).toContain("the doctor could not join the call just now");
    expect(h.patientTexts).toHaveLength(1);
    expect(h.patientTexts[0].to).toBe(h.plan.levels[0].phone);
    expect(h.patientTexts[0].body).toContain(ON_CALL_CALL_PATIENT_PATH);
    // The row has dropped the numbers; memory still holds them for a second tap.
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("calling");
    await flush();
    expect(h.patientCalls).toHaveLength(2);
    expect(h.patientCalls[1].to).toBe(PATIENT);
  });

  it("Codex P1: when the patient text fails, the provider is told so, not that nothing else is needed", async () => {
    const h = harness();
    const esc = await h.open();
    h.failPatientTextNow();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    for (let n = 1; n <= PATIENT_CALL_ATTEMPTS; n++) {
      await h.cb.status(signed(h.patientCalls[n - 1].statusCallback, { CallStatus: "no-answer" }));
      if (n < PATIENT_CALL_ATTEMPTS) await h.runTimers();
    }
    await flush();
    await flush();
    expect(h.patientTexts).toHaveLength(1);
    expect(h.patientTexts[0].to).toBe(h.plan.levels[0].phone);
    expect(h.patientTexts[0].body).toContain("FAILED");
    expect(h.patientTexts[0].body).not.toContain("Nothing else is needed");
  });

  it("Codex P2: a call whose webhooks never come back is ended by the guard and retried", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    expect(h.guards).toHaveLength(1);
    h.guards.splice(0).forEach((g) => g());
    await flush();
    expect(h.timers).toHaveLength(1);
    await h.runTimers();
    expect(h.patientCalls).toHaveLength(2);
    // A guard that fires after the call reported back moves nothing.
    await h.cb.status(signed(h.patientCalls[1].statusCallback, { CallStatus: "busy" }));
    h.guards.splice(0).forEach((g) => g());
    await flush();
    expect(h.timers).toHaveLength(1);
  });

  it("Codex P2: a repeat tap keeps the first tap's window, so the link expires", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    const answer = await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    const doneUrl = /action="([^"]+)"/.exec(answer.body)![1].replace(/&amp;/g, "&");
    await h.cb.bridgeDone(signed(doneUrl, { DialCallStatus: "no-answer" }));
    await flush();
    h.advance(PATIENT_SESSION_TTL_MS - 60_000);
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("calling");
    await flush();
    const again = await h.cb.answer(signed(h.patientCalls[1].url, { AnsweredBy: "human" }));
    const doneAgain = /action="([^"]+)"/.exec(again.body)![1].replace(/&amp;/g, "&");
    await h.cb.bridgeDone(signed(doneAgain, { DialCallStatus: "no-answer" }));
    await flush();
    h.advance(120_000);
    // Past two hours from the FIRST tap: the numbers are gone, nobody is called.
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("no_number");
    expect(h.patientCalls).toHaveLength(2);
  });

  it("Codex round 2: a late answer on an attempt the guard ended never rings the provider", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    h.guards.splice(0).forEach((g) => g());
    await flush();
    const late = await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    expect(late.body).not.toContain("<Dial");
  });

  it("Codex round 2: numbers are dropped on time with no further taps", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    await h.cb.status(signed(h.patientCalls[0].statusCallback, { CallStatus: "completed", AnsweredBy: "human" }));
    // (a person answered then hung up while holding: done)
    expect(h.prunes.length).toBeGreaterThan(0);
    h.advance(PATIENT_SESSION_TTL_MS + 5_000);
    h.prunes.splice(0).forEach((p) => p());
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("no_number");
  });

  it("Codex round 2: a Twilio error is logged by code, never by its message (which quotes the number)", async () => {
    const { errorCode } = await import("./patientCallback");
    const err = Object.assign(new Error(`The 'To' number ${PATIENT} is not valid`), { code: 21211, status: 400 });
    expect(errorCode(err)).toBe("code 21211, status 400");
    expect(errorCode(new Error(PATIENT))).not.toContain(PATIENT);
  });

  it("Codex round 3: stop() cancels a pending retry, and a stopped engine calls nobody", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    await h.cb.status(signed(h.patientCalls[0].statusCallback, { CallStatus: "no-answer" }));
    expect(h.timers).toHaveLength(1);
    h.cb.stop();
    await h.runTimers();
    expect(h.patientCalls).toHaveLength(1);
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("not_set_up");
  });

  it("Codex round 3: another level's provider is told it is taken, not that we will call them", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    expect(await h.cb.onCallPatient(esc.id, 1)).toBe("already_taken");
  });

  it("Codex round 3: a bridge whose webhooks are all lost is settled as missed and the provider is texted", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    h.guards.splice(0);
    await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    expect(h.guards).toHaveLength(1);
    h.guards.splice(0).forEach((g) => g());
    await flush();
    expect(h.patientTexts).toHaveLength(1);
    expect(h.patientTexts[0].to).toBe(h.plan.levels[0].phone);
    expect(h.cb.active()).toBe(0);
  });

  it("Codex round 5: a key press then a hang-up before the join is a missed bridge, not a connection", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    const answer = await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    const whisperUrl = /<Number url="([^"]+)"/.exec(answer.body)![1].replace(/&amp;/g, "&");
    const whisper = await h.cb.whisper(signed(whisperUrl, {}));
    const ackUrl = /action="([^"]+)"/.exec(whisper.body)![1].replace(/&amp;/g, "&");
    await h.cb.whisperAck(signed(ackUrl, { Digits: "1" }));
    const doneUrl = /action="([^"]+)"/.exec(answer.body)![1].replace(/&amp;/g, "&");
    await h.cb.bridgeDone(signed(doneUrl, { DialCallStatus: "completed", DialBridged: "false" }));
    await flush();
    expect(h.patientTexts).toHaveLength(1);
    expect(h.patientTexts[0].to).toBe(h.plan.levels[0].phone);
    expect(h.patientTexts[0].body).toContain("could not connect you");
  });

  it("Codex round 7: a late refused text's fallback carries the link for the level it went to", async () => {
    const h = harness();
    const esc = await h.open();
    const sms = [...h.store.attempts.values()].filter((x) => (x.kind === "sms" || x.kind === "nudge_sms") && x.levelIndex === 0 && x.smsSid).pop()!;
    const cur = (await h.store.getEscalation(esc.id))!;
    await h.store.updateEscalation(cur.id, cur.version, { levelIndex: 1 });
    const before = h.texts.length;
    await h.runner.onSmsStatus(sms.callSid, sms.smsSid!, "undelivered", "30019");
    const fallback = h.texts.slice(before).pop()!;
    const token = /call-patient\/(\S+)/.exec(fallback.body)![1];
    expect(readCallPatientToken(ENV, token)).toEqual({ escalationId: esc.id, levelIndex: 0 });
  });

  it("Codex round 7: a joined bridge Twilio never confirms is reported as unconfirmed, with the link", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    const answer = await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    const whisperUrl = /<Number url="([^"]+)"/.exec(answer.body)![1].replace(/&amp;/g, "&");
    const whisper = await h.cb.whisper(signed(whisperUrl, {}));
    const ackUrl = /action="([^"]+)"/.exec(whisper.body)![1].replace(/&amp;/g, "&");
    await h.cb.whisperAck(signed(ackUrl, { Digits: "1" }));
    h.guards.splice(0).forEach((g) => g()); // the provider guard: joined, so nothing
    await flush();
    expect(h.patientTexts).toHaveLength(0);
    h.prunes.splice(0).forEach((p) => p()); // includes the bridge guard
    await flush();
    expect(h.patientTexts).toHaveLength(1);
    expect(h.patientTexts[0].body).toContain("could not confirm you were connected");
    expect(h.patientTexts[0].body).toContain(ON_CALL_CALL_PATIENT_PATH);
  });

  it("Codex round 8: when Twilio refuses every call, the patient is not told we tried and the provider is told to call", async () => {
    const h = harness();
    const esc = await h.open();
    const refuse = vi.fn(async () => {
      throw Object.assign(new Error("refused"), { status: 400, code: 21211 });
    });
    const cb = createPatientCallback({
      env: ENV, host: HOST, clinicNumber: CLINIC, providerCallerId: LIVE.callerId, rotationMode: "live", testPhones: [],
      getEscalation: (id) => h.store.getEscalation(id),
      take: (id, level) => h.runner.onProviderTap(id, level),
      placeCall: refuse,
      sendSms: async (m) => {
        h.patientTexts.push(m);
        return { sid: "SMX" };
      },
      setTimer: (fn, ms) => {
        if (ms === PATIENT_RETRY_GAP_MS) setTimeout(fn, 0);
        return 0 as any;
      },
      log: () => {},
    });
    await cb.onCallPatient(esc.id, 0);
    for (let i = 0; i < 6; i++) await flush();
    expect(refuse).toHaveBeenCalledTimes(PATIENT_CALL_ATTEMPTS);
    expect(h.patientTexts).toHaveLength(1);
    expect(h.patientTexts[0].to).toBe(h.plan.levels[0].phone);
    expect(h.patientTexts[0].body).toContain("could not get any call through");
  });

  it("Codex round 9: three created calls that all end failed are our failure, not an unanswered patient", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    for (let n = 1; n <= PATIENT_CALL_ATTEMPTS; n++) {
      await h.cb.status(signed(h.patientCalls[n - 1].statusCallback, { CallStatus: "failed" }));
      if (n < PATIENT_CALL_ATTEMPTS) await h.runTimers();
    }
    expect(h.patientTexts).toHaveLength(1);
    expect(h.patientTexts[0].to).toBe(h.plan.levels[0].phone);
    expect(h.patientTexts[0].body).toContain("could not get any call through");
  });

  it("refuses unsigned webhooks and never moves on a duplicate status", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    const bad = { ...signed(h.patientCalls[0].url, { AnsweredBy: "human" }) };
    bad.headers = { ...bad.headers, "x-twilio-signature": "forged" };
    expect((await h.cb.answer(bad)).status).toBe(403);
    await h.cb.status(signed(h.patientCalls[0].statusCallback, { CallStatus: "busy" }));
    await h.cb.status(signed(h.patientCalls[0].statusCallback, { CallStatus: "busy" }));
    expect(h.timers).toHaveLength(1);
  });

  it("taken some other way: its owner is told to use the text's number, any other provider that it is taken", async () => {
    const h = harness();
    const esc = await h.open();
    expect(await h.runner.onProviderTap(esc.id, 0)).toBe("taken");
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("no_number");
    expect(await h.cb.onCallPatient(esc.id, 1)).not.toBe("no_number");
    expect(h.patientCalls).toHaveLength(0);
  });

  it("Codex round 4: a stopped engine's bridge guard sends nothing", async () => {
    const h = harness();
    const esc = await h.open();
    await h.cb.onCallPatient(esc.id, 0);
    await flush();
    h.guards.splice(0);
    await h.cb.answer(signed(h.patientCalls[0].url, { AnsweredBy: "human" }));
    h.cb.stop();
    h.guards.splice(0).forEach((g) => g());
    await flush();
    expect(h.patientTexts).toHaveLength(0);
  });

  it("test mode never calls a number outside the test list", async () => {
    const plan = planAt(WED_NIGHT, syntheticRotation());
    const TEST: OnCallConfig = { mode: "test", testPhones: [plan.levels[0].phone!], callerId: "+15550000000", requireKept: false };
    const h = harness(TEST);
    const esc = await h.open();
    expect(await h.cb.onCallPatient(esc.id, 0)).toBe("outside_test_list");
    expect(h.patientCalls).toHaveLength(0);
    expect((await h.store.getEscalation(esc.id))!.status).toBe("active");
  });

  it("machine detection: a person or an undecided answer is put through; a machine or fax is not", () => {
    expect(answeredByAPerson("human")).toBe(true);
    expect(answeredByAPerson("unknown")).toBe(true);
    for (const m of ["machine_start", "machine_end_beep", "machine_end_silence", "machine_end_other", "fax"]) {
      expect(answeredByAPerson(m)).toBe(false);
    }
  });

  it("the retry gap is the documented one", () => {
    expect(PATIENT_RETRY_GAP_MS).toBe(120_000);
    expect(PATIENT_STATUS_PATH).toContain("/voice/on-call/");
    expect(PATIENT_ANSWER_PATH).toContain("/voice/on-call/");
  });
});
