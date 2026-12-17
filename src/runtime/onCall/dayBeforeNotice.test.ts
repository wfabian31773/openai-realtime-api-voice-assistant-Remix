import { describe, expect, it, vi } from "vitest";
import {
  ACTIVE_CLAIM_SECONDS,
  createDayBeforeNoticeJob,
  definiteSendFailure,
  errorText,
  formatShiftStart,
  formatUsPhone,
  MAX_FAILED_TRIES,
  nextShiftStartFor,
  noticeEmail,
  noticeHealth,
  noticeKey,
  noticeSms,
  onCallServiceVCard,
  pacificWallInstant,
  readNoticeConfig,
  channelKey,
  sendShiftNotice,
  shiftStartsFor,
  shiftsStartingOn,
  type NoticeConfig,
  type NoticeSenders,
} from "./dayBeforeNotice";
import { createFakeNoticeStore } from "./noticeStore.fake";
import { isGsm7, smsSegments } from "./onCallText";
import { patientCallerId } from "./patientCallback";
import type { OnCallProvider, RotationData } from "./rotation";

// Synthetic providers and 555 numbers only.
const CALLER = "+15555550199";
const TEST_PHONE = "+15555550150";
const prov = (id: number, name: string, extra: Partial<OnCallProvider> = {}): OnCallProvider => ({
  id,
  fullName: name,
  npi: null,
  phone: `+1555555${String(100 + id).padStart(4, "0")}`,
  email: `provider${id}@example.com`,
  region: "Inland Empire",
  rotationOrder: id,
  active: true,
  ...extra,
});

function rotation(over: Partial<RotationData> = {}): RotationData {
  return {
    providers: [prov(1, "Dr. Test Alpha"), prov(2, "Dr. Test Beta"), prov(3, "Dr. Test Gamma", { active: false }), prov(4, "Test Delta")],
    schedule: new Map([
      ["2026-12-01", 1],
      ["2026-12-08", 2],
      ["2026-12-15", 3],
    ]),
    overrides: [],
    directors: new Map(),
    ...over,
  };
}

const ENV = { TWILIO_PHONE_NUMBER: CALLER, ON_CALL_TEST_PHONES: `${TEST_PHONE},+15555550151` };

function fakeSenders(opts: { smsFails?: boolean; emailFails?: boolean } = {}) {
  const sms: Array<{ to: string; from: string; body: string }> = [];
  const email: Array<{ to: string; subject: string; text: string; attachments: unknown[] }> = [];
  const senders: NoticeSenders = {
    async sendSms(i) {
      if (opts.smsFails) throw Object.assign(new Error("twilio refused"), { status: 400 });
      sms.push(i);
      return { sid: `SM${sms.length}` };
    },
    async sendEmail(i) {
      if (opts.emailFails) throw Object.assign(new Error("smtp refused"), { responseCode: 550 });
      email.push(i);
      return { messageId: `<m${email.length}@example.com>` };
    },
  };
  return { senders, sms, email };
}

// Mon Nov 30 2026: 10:30 AM Pacific (PST, UTC-8).
const MON_1030 = new Date("2026-11-30T18:30:00Z");
const MON_0959 = new Date("2026-11-30T17:59:00Z");

describe("config", () => {
  it("is off by default and when the mode is not one it knows", () => {
    expect(readNoticeConfig(ENV).mode).toBe("off");
    expect(readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "on" })).toMatchObject({ mode: "off", disabledBecause: expect.stringMatching(/not off, test or live/) });
  });

  it("uses the rotation's own caller ID for calls and texts", () => {
    const live = readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live" });
    expect(live).toMatchObject({ mode: "live", callNumber: CALLER, textNumber: CALLER });
    const own = readNoticeConfig({ ...ENV, ON_CALL_CALLER_ID: "555-555-0177", ON_CALL_NOTICE_MODE: "live" });
    expect(own.callNumber).toBe("+15555550177");
  });

  it("refuses a caller ID it cannot use, as the rotation does", () => {
    expect(readNoticeConfig({ ON_CALL_NOTICE_MODE: "live" }).disabledBecause).toMatch(/no caller ID/);
    expect(readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live", OPERATOR_LINE_FROM_NUMBER: CALLER }).disabledBecause).toMatch(/Operator Line/);
    expect(readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live", ON_CALL_CALLER_ID: "not a number" }).mode).toBe("off");
  });

  it("test mode needs a usable test phone that is not the caller ID, and a usable test email", () => {
    expect(readNoticeConfig({ TWILIO_PHONE_NUMBER: CALLER, ON_CALL_NOTICE_MODE: "test" }).disabledBecause).toMatch(/ON_CALL_TEST_PHONES/);
    expect(readNoticeConfig({ TWILIO_PHONE_NUMBER: CALLER, ON_CALL_TEST_PHONES: "abc", ON_CALL_NOTICE_MODE: "test" }).mode).toBe("off");
    expect(readNoticeConfig({ TWILIO_PHONE_NUMBER: CALLER, ON_CALL_TEST_PHONES: CALLER, ON_CALL_NOTICE_MODE: "test" }).disabledBecause).toMatch(/own caller ID/);
    expect(readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "test", ON_CALL_NOTICE_TEST_EMAIL: "nope" }).disabledBecause).toMatch(/TEST_EMAIL/);
    const t = readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "test" });
    expect(t).toMatchObject({ mode: "test", testPhone: TEST_PHONE, testEmail: "wfabian@azulvision.com" });
  });

  it("reads the send hour and the contact, defaulting with a warning", () => {
    expect(readNoticeConfig(ENV)).toMatchObject({ sendHourPt: 10, contactName: "Wayne Fabian", contactPhone: "+18455317471", warnings: [] });
    const c = readNoticeConfig({ ...ENV, ON_CALL_NOTICE_SEND_HOUR_PT: "24", ON_CALL_NOTICE_CONTACT_PHONE: "xyz" });
    expect(c.sendHourPt).toBe(10);
    expect(c.contactPhone).toBe("+18455317471");
    expect(c.warnings).toHaveLength(2);
    expect(readNoticeConfig({ ...ENV, ON_CALL_NOTICE_SEND_HOUR_PT: "7", ON_CALL_NOTICE_CONTACT_NAME: "Ops Test", ON_CALL_NOTICE_CONTACT_PHONE: "555-555-0188" })).toMatchObject({
      sendHourPt: 7,
      contactName: "Ops Test",
      contactPhone: "+15555550188",
    });
  });

  it("health names no whole number", () => {
    const h = noticeHealth(readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "test" }));
    expect(h).toEqual({ mode: "test", sendHourPt: 10, callNumberLast4: "0199", warnings: [] });
    expect(JSON.stringify(h)).not.toContain(CALLER);
  });
});

describe("who starts tomorrow", () => {
  it("picks the week that starts that Tuesday at 5:00 PM Pacific, and nothing on other days", () => {
    const sel = shiftsStartingOn("2026-12-01", rotation());
    expect(sel.shifts).toHaveLength(1);
    expect(sel.shifts[0]).toMatchObject({ source: "schedule", weekStartsOn: "2026-12-01" });
    expect(sel.shifts[0].provider.id).toBe(1);
    expect(sel.shifts[0].startsAt.toISOString()).toBe("2026-12-02T01:00:00.000Z");
    for (const d of ["2026-11-30", "2026-12-02", "2026-12-07", "2026-12-09"]) expect(shiftsStartingOn(d, rotation()).shifts).toEqual([]);
  });

  it("keeps DST right: a PDT week starts at 00:00Z, a PST week at 01:00Z", () => {
    const r = rotation({ schedule: new Map([["2027-03-16", 1], ["2026-11-03", 2]]) });
    expect(shiftsStartingOn("2027-03-16", r).shifts[0].startsAt.toISOString()).toBe("2027-03-17T00:00:00.000Z");
    expect(shiftsStartingOn("2026-11-03", r).shifts[0].startsAt.toISOString()).toBe("2026-11-04T01:00:00.000Z");
    expect(pacificWallInstant("2027-03-14", 2 * 60 + 30).toISOString()).toBe("2027-03-14T10:30:00.000Z");
  });

  it("an override covering the week's start wins over the scheduled provider", () => {
    const r = rotation({
      overrides: [{ id: 9, startsAt: new Date("2026-12-01T20:00:00Z"), endsAt: new Date("2026-12-03T16:00:00Z"), providerId: 2 }],
    });
    const sel = shiftsStartingOn("2026-12-01", r);
    expect(sel.shifts.map((s) => s.provider.id)).toEqual([2]);
    // The cover starts Tue at noon, which is weekday daytime (not on call), so
    // its first on-call moment is 5:00 PM, the week's start: one notice, at 5 PM.
    expect(sel.shifts[0]).toMatchObject({ source: "override", overrideId: 9, weekStartsOn: "2026-12-01" });
    expect(sel.shifts[0].startsAt.toISOString()).toBe("2026-12-02T01:00:00.000Z");
  });

  it("a cover that ends that evening hands the night back: the scheduled provider is notified of the handoff", () => {
    // Wed Dec 9, a cover 5-7 PM PST for provider 4; provider 2 holds the week.
    const r = rotation({
      overrides: [{ id: 7, startsAt: new Date("2026-12-10T01:00:00Z"), endsAt: new Date("2026-12-10T03:00:00Z"), providerId: 4 }],
    });
    const sel = shiftsStartingOn("2026-12-09", r);
    expect(sel.shifts.map((s) => [s.provider.id, s.startsAt.toISOString(), s.source])).toEqual([
      [4, "2026-12-10T01:00:00.000Z", "override"],
      [2, "2026-12-10T03:00:00.000Z", "schedule"],
    ]);
    expect(formatShiftStart(sel.shifts[1].startsAt)).toBe("Wed Dec 9, 7:00 PM PT");
  });

  it("a cover ending in weekday daytime hands over at 5:00 PM, when the provider is first rung", () => {
    // Cover Wed 5 PM to Thu 10 AM PST for provider 4; Thu Dec 10's handoff back to provider 2 is at 5 PM.
    const r = rotation({
      overrides: [{ id: 8, startsAt: new Date("2026-12-10T01:00:00Z"), endsAt: new Date("2026-12-10T18:00:00Z"), providerId: 4 }],
    });
    const thu = shiftsStartingOn("2026-12-10", r);
    expect(thu.shifts.map((s) => [s.provider.id, s.startsAt.toISOString()])).toEqual([[2, "2026-12-11T01:00:00.000Z"]]);
    // A cover ending at 8 AM Friday (the next day) gives Friday's notice, not Thursday's.
    const fri = rotation({ overrides: [{ id: 4, startsAt: new Date("2026-12-11T01:00:00Z"), endsAt: new Date("2026-12-11T16:00:00Z"), providerId: 4 }] });
    expect(shiftsStartingOn("2026-12-11", fri).shifts.map((s) => [s.provider.id, s.startsAt.toISOString()])).toEqual([[2, "2026-12-12T01:00:00.000Z"]]);
  });

  it("notifies the Tuesday cover at 5 PM and the incoming scheduled provider at the cover's end", () => {
    const r = rotation({ overrides: [{ id: 7, startsAt: new Date("2026-12-02T01:00:00Z"), endsAt: new Date("2026-12-02T03:00:00Z"), providerId: 4 }] });
    expect(shiftsStartingOn("2026-12-01", r).shifts.map((s) => [s.provider.id, s.startsAt.toISOString()])).toEqual([
      [4, "2026-12-02T01:00:00.000Z"],
      [1, "2026-12-02T03:00:00.000Z"],
    ]);
  });

  it("resolves overlapping covers at both edges, ignoring a shadowed start and keeping each provider's earliest start", () => {
    const r = rotation({ overrides: [
      { id: 1, startsAt: new Date("2026-12-09T02:00:00Z"), endsAt: new Date("2026-12-10T07:00:00Z"), providerId: 4 },
      { id: 2, startsAt: new Date("2026-12-10T03:00:00Z"), endsAt: new Date("2026-12-10T05:00:00Z"), providerId: 1 },
      { id: 3, startsAt: new Date("2026-12-10T03:00:00Z"), endsAt: new Date("2026-12-10T04:00:00Z"), providerId: 2 },
      { id: 4, startsAt: new Date("2026-12-10T06:00:00Z"), endsAt: new Date("2026-12-10T06:30:00Z"), providerId: 1 },
    ] });
    expect(shiftsStartingOn("2026-12-09", r).shifts.map((s) => [s.provider.id, s.startsAt.toISOString(), s.overrideId])).toEqual([
      [2, "2026-12-10T03:00:00.000Z", 3],
      [1, "2026-12-10T04:00:00.000Z", 2],
      [4, "2026-12-10T05:00:00.000Z", 1],
    ]);
  });

  it("does not notify a cover wholly inside weekday daytime, or a false handoff back from it", () => {
    const r = rotation({ overrides: [{ id: 1, startsAt: new Date("2026-12-09T18:00:00Z"), endsAt: new Date("2026-12-09T20:00:00Z"), providerId: 4 }] });
    expect(shiftsStartingOn("2026-12-09", r).shifts).toEqual([]);
  });

  it.each(["2026-12-25", "2026-12-26"])("keeps a daytime handoff on %s at its real time (closed holiday or weekend)", (date) => {
    const start = pacificWallInstant(date, 7 * 60);
    const end = pacificWallInstant(date, 10 * 60);
    const r = rotation({ schedule: new Map([["2026-12-22", 2]]), overrides: [{ id: 1, startsAt: start, endsAt: end, providerId: 4 }] });
    expect(shiftsStartingOn(date, r).shifts.map((s) => [s.provider.id, s.startsAt])).toEqual([[4, start], [2, end]]);
  });

  it("compares the holder immediately before a handoff, including covers shorter than a minute", () => {
    const start = new Date("2026-12-10T03:00:15Z");
    const end = new Date("2026-12-10T03:00:45Z");
    const r = rotation({ overrides: [{ id: 1, startsAt: start, endsAt: end, providerId: 4 }] });
    expect(shiftsStartingOn("2026-12-09", r).shifts.map((s) => [s.provider.id, s.startsAt])).toEqual([[4, start], [2, end]]);
  });

  it("an override for the provider already on call is not a handoff", () => {
    const r = rotation({ overrides: [{ id: 3, startsAt: new Date("2026-12-10T01:00:00Z"), endsAt: new Date("2026-12-10T03:00:00Z"), providerId: 2 }] });
    expect(shiftsStartingOn("2026-12-09", r).shifts).toEqual([]);
  });

  it("the admin page's shift starts include a handoff at a cover's end", () => {
    const r = rotation({
      overrides: [{ id: 7, startsAt: new Date("2026-12-10T01:00:00Z"), endsAt: new Date("2026-12-10T03:00:00Z"), providerId: 4 }],
    });
    expect(shiftStartsFor(2, r, MON_1030, 60).map((s) => s.startsAt.toISOString())).toEqual(["2026-12-09T01:00:00.000Z", "2026-12-10T03:00:00.000Z"]);
    expect(shiftStartsFor(2, r, MON_1030, 5)).toEqual([]);
  });

  it("a cover that starts tomorrow is notified with its own start", () => {
    const start = new Date("2026-12-11T01:00:00Z"); // Thu Dec 10, 5:00 PM PST
    const r = rotation({ overrides: [{ id: 4, startsAt: start, endsAt: new Date("2026-12-11T16:00:00Z"), providerId: 4 }] });
    const sel = shiftsStartingOn("2026-12-10", r);
    expect(sel.shifts).toHaveLength(1);
    expect(sel.shifts[0]).toMatchObject({ source: "override", overrideId: 4, startsAt: start });
    expect(sel.shifts[0].provider.id).toBe(4);
  });

  it("de-duplicates a provider named by both the week and a cover starting at the same moment", () => {
    const start = pacificWallInstant("2026-12-01", 17 * 60);
    const r = rotation({ overrides: [{ id: 5, startsAt: start, endsAt: new Date("2026-12-02T16:00:00Z"), providerId: 1 }] });
    expect(shiftsStartingOn("2026-12-01", r).shifts).toHaveLength(1);
  });

  it("skips an inactive provider and says so", () => {
    const sel = shiftsStartingOn("2026-12-15", rotation());
    expect(sel.shifts).toEqual([]);
    expect(sel.skipped).toEqual([{ providerId: 3, name: "Dr. Test Gamma", reason: "provider_inactive" }]);
    const cover = rotation({ overrides: [{ id: 6, startsAt: new Date("2026-12-11T01:00:00Z"), endsAt: new Date("2026-12-11T16:00:00Z"), providerId: 3 }] });
    expect(shiftsStartingOn("2026-12-10", cover).skipped[0]).toMatchObject({ providerId: 3, reason: "override_provider_inactive" });
  });

  it("finds a provider's next shift for the admin page", () => {
    expect(nextShiftStartFor(2, rotation(), MON_1030)?.startsAt.toISOString()).toBe("2026-12-09T01:00:00.000Z");
    expect(nextShiftStartFor(1, rotation(), MON_1030)?.weekStartsOn).toBe("2026-12-01");
    expect(nextShiftStartFor(1, rotation(), new Date("2026-12-03T00:00:00Z"))).toBeNull();
  });
});

describe("the words", () => {
  const content = {
    providerName: "Dr. Test Alpha",
    startsAt: new Date("2026-12-02T01:00:00Z"),
    callNumber: CALLER,
    textNumber: CALLER,
    contactName: "Wayne Fabian",
    contactPhone: "+18455317471",
    test: false,
  };

  it("formats the start and the numbers", () => {
    expect(formatShiftStart(content.startsAt)).toBe("Tue Dec 1, 5:00 PM PT");
    expect(formatUsPhone(CALLER)).toBe("(555) 555-0199");
  });

  it("the text says when, the number to save as On Call Service, how it works, and Wayne's number, and nothing else", () => {
    expect(noticeSms(content)).toBe(
      'Azul Vision On-Call: Hi Dr. Test Alpha, you\'re on call starting Tue Dec 1, 5:00 PM PT. Calls and texts from the on-call service will come from (555) 555-0199. Please save it as a contact named "On Call Service". How it works: we text the patient details, then call you. Press any key on our call to take the patient. Need anything? Wayne Fabian: (845) 531-7471.',
    );
    expect(noticeSms({ ...content, providerName: "Test Delta" })).toContain("Hi Dr. Test Delta,");
    expect(noticeSms({ ...content, test: true })).toMatch(/^\[TEST\] /);
    expect(noticeSms({ ...content, textNumber: "+15555550198" })).toContain("Calls from the on-call service will come from (555) 555-0199 and texts from (555) 555-0198. Please save both");
  });

  it("the vCard is 3.0 with FN On Call Service and the number", () => {
    const v = onCallServiceVCard(content);
    const lines = v.split("\r\n");
    expect(lines[0]).toBe("BEGIN:VCARD");
    expect(lines[1]).toBe("VERSION:3.0");
    expect(lines).toContain("FN:On Call Service");
    expect(lines).toContain(`TEL;TYPE=CELL,VOICE,TEXT:${CALLER}`);
    expect(lines).toContain("END:VCARD");
    expect(v).not.toContain("8455317471");
    const two = onCallServiceVCard({ callNumber: CALLER, textNumber: "+15555550198" }).split("\r\n");
    expect(two.filter((l) => l.startsWith("TEL"))).toHaveLength(2);
  });

  it("the email carries the facts, Wayne, and the card", () => {
    const e = noticeEmail(content);
    expect(e.subject).toBe('You\'re on call starting Tue Dec 1, 5:00 PM PT: save "On Call Service"');
    expect(e.text).toContain("(555) 555-0199");
    expect(e.text).toContain("Wayne Fabian: (845) 531-7471");
    expect(e.html).toContain("On Call Service");
    expect(e.attachments).toEqual([{ filename: "On-Call-Service.vcf", content: onCallServiceVCard(content), contentType: "text/vcard; charset=utf-8" }]);
    expect(noticeEmail({ ...content, test: true }).subject).toMatch(/^\[TEST\] /);
  });
});

describe("sending once", () => {
  const live = () => readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live" });
  const test = () => readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "test" });
  const shift = () => shiftsStartingOn("2026-12-01", rotation()).shifts[0];

  it("live: the provider's own phone and email, from the caller ID, claimed before sent, per channel", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const out = await sendShiftNotice(shift(), { config: live(), store, senders: f.senders, trigger: "daily", log: () => {} });
    expect(out.status).toBe("sent");
    expect(f.sms).toEqual([{ to: "+15555550101", from: CALLER, body: expect.stringContaining("Dr. Test Alpha") }]);
    expect(f.email.map((e) => e.to)).toEqual(["provider1@example.com"]);
    const key = noticeKey(1, shift().startsAt, "live");
    expect(store.rows.map((r) => [r.action, r.entityId])).toEqual([
      ["notice.claimed", channelKey(key, "sms")],
      ["notice.sent", channelKey(key, "sms")],
      ["notice.claimed", channelKey(key, "email")],
      ["notice.sent", channelKey(key, "email")],
    ]);
    expect(store.rows[1]).toMatchObject({ actorEmail: "system (on-call notice)" });
    expect(store.rows[1].after).toMatchObject({ trigger: "daily", channel: "sms", result: { status: "sent", to: "…0101", sid: "SM1" } });
    expect(store.rows[3].after).toMatchObject({ channel: "email", result: { status: "sent", to: "p***@example.com" } });
    expect(JSON.stringify(store.rows)).not.toContain("+15555550101");
  });

  it("each channel's claim is committed right before its own send, not before the other's", async () => {
    const store = createFakeNoticeStore(rotation());
    const seenAtSend: string[][] = [];
    const senders: NoticeSenders = {
      async sendSms() {
        seenAtSend.push(store.rows.map((r) => r.action));
        return { sid: "SM1" };
      },
      async sendEmail() {
        seenAtSend.push(store.rows.map((r) => r.action));
        return { messageId: "<m1@example.com>" };
      },
    };
    await sendShiftNotice(shift(), { config: live(), store, senders, trigger: "daily", log: () => {} });
    expect(seenAtSend[0]).toEqual(["notice.claimed"]);
    expect(seenAtSend[1]).toEqual(["notice.claimed", "notice.sent", "notice.claimed"]);
  });

  it("sends nothing if the claim transaction fails, and can retry after rollback", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const withKeyLock = store.withKeyLock.bind(store);
    store.withKeyLock = (key, fn) => withKeyLock(key, async (tx) => {
      await fn(tx);
      throw new Error("claim transaction rolled back");
    });
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log: () => {} };
    await expect(sendShiftNotice(shift(), o)).rejects.toThrow("claim transaction rolled back");
    expect(store.rows).toEqual([]);
    expect(f.sms).toEqual([]);
    expect(f.email).toEqual([]);
    store.withKeyLock = withKeyLock;
    expect((await sendShiftNotice(shift(), o)).status).toBe("sent");
  });

  it("never auto-resends a committed claim with no outcome; admin Resend overrides it", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const log = vi.fn();
    const o = { config: live(), store, senders: f.senders, log };
    const key = noticeKey(1, shift().startsAt, "live");
    // Simulate a process dying after COMMIT, before it can record any outcome.
    await store.withKeyLock(key, async (tx) => {
      for (const channel of ["sms", "email"] as const) {
        await tx.record({ actorUserId: null, actorEmail: "system (on-call notice)", action: "notice.claimed", entityId: channelKey(key, channel), after: { channel, result: { status: "claimed" } }, reason: "claimed" });
      }
    });
    for (const trigger of ["daily", "admin"] as const) {
      expect((await sendShiftNotice(shift(), { ...o, trigger })).status).toBe("uncertain");
    }
    // A daily caller cannot activate the admin-only override.
    expect((await sendShiftNotice(shift(), { ...o, trigger: "daily", resend: true })).status).toBe("uncertain");
    expect(store.rows).toHaveLength(2);
    expect(f.sms).toEqual([]);
    expect(f.email).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("uncertain"));
    // A fresh claim may still be in flight: even Resend waits it out.
    const early = await sendShiftNotice(shift(), { ...o, trigger: "admin", resend: true });
    expect(early).toMatchObject({ status: "uncertain", sms: { status: "uncertain", error: expect.stringContaining("may still be in flight") } });
    expect(f.sms).toEqual([]);
    const t0 = store.clock();
    store.clock = () => t0 + (ACTIVE_CLAIM_SECONDS + 1) * 1000;
    expect((await sendShiftNotice(shift(), { ...o, trigger: "admin", resend: true })).status).toBe("sent");
    expect((await sendShiftNotice(shift(), { ...o, trigger: "daily" })).status).toBe("already_sent");
    expect(f.sms).toHaveLength(1);
    expect(f.email).toHaveLength(1);
  });

  it.each([false, true])("keeps the claim uncertain if the outcome write fails (sender failed: %s)", async (senderFailed) => {
    const store = createFakeNoticeStore(rotation());
    store.recordFails = true;
    const f = fakeSenders({ smsFails: senderFailed, emailFails: senderFailed });
    const sms = vi.spyOn(f.senders, "sendSms");
    const email = vi.spyOn(f.senders, "sendEmail");
    const log = vi.fn();
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log };
    expect((await sendShiftNotice(shift(), o)).status).toBe("uncertain");
    expect(store.rows.map((r) => r.action)).toEqual(["notice.claimed", "notice.claimed"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("its claim stands"));
    store.recordFails = false;
    for (let i = 0; i < MAX_FAILED_TRIES + 1; i++) {
      expect((await sendShiftNotice(shift(), o)).status).toBe("uncertain");
    }
    expect(sms).toHaveBeenCalledTimes(1);
    expect(email).toHaveBeenCalledTimes(1);
  });

  it("test: everything goes to the test phone and test address, never the provider", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    await sendShiftNotice(shift(), { config: test(), store, senders: f.senders, trigger: "daily", log: () => {} });
    expect(f.sms.map((s) => s.to)).toEqual([TEST_PHONE]);
    expect(f.sms[0].body).toMatch(/^\[TEST\] .*Dr\. Test Alpha.*Tue Dec 1, 5:00 PM PT/);
    expect(f.email.map((e) => e.to)).toEqual(["wfabian@azulvision.com"]);
    expect(f.email[0].subject).toMatch(/^\[TEST\]/);
    expect(store.rows.map((r) => r.entityId)).toEqual([
      channelKey(noticeKey(1, shift().startsAt, "test"), "sms"),
      channelKey(noticeKey(1, shift().startsAt, "test"), "sms"),
      channelKey(noticeKey(1, shift().startsAt, "test"), "email"),
      channelKey(noticeKey(1, shift().startsAt, "test"), "email"),
    ]);
  });

  it("off sends nothing", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const out = await sendShiftNotice(shift(), { config: readNoticeConfig(ENV), store, senders: f.senders, trigger: "admin" });
    expect(out.status).toBe("off");
    expect(f.sms.length + f.email.length + store.rows.length).toBe(0);
  });

  it("refuses without the audit table", async () => {
    const store = createFakeNoticeStore(rotation());
    store.auditPresent = false;
    const f = fakeSenders();
    const out = await sendShiftNotice(shift(), { config: live(), store, senders: f.senders, trigger: "daily", log: () => {} });
    expect(out.status).toBe("no_audit_table");
    expect(f.sms).toHaveLength(0);
  });

  it("never sends one key twice, even when two sends race; resend is the admin's override", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const o = { config: live(), store, senders: f.senders, log: () => {} };
    // Keep the first send in flight: the second caller must observe its
    // committed claim without waiting for the network request to finish.
    const originalSms = f.senders.sendSms;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let sending!: () => void;
    const started = new Promise<void>((resolve) => { sending = resolve; });
    f.senders.sendSms = async (input) => {
      sending();
      await held;
      return originalSms(input);
    };
    const first = sendShiftNotice(shift(), { ...o, trigger: "daily" });
    await started;
    try {
      // The text in flight is claimed and not sent again; the email is not
      // claimed until its own turn, so the racing caller sends it (once).
      const daily = await sendShiftNotice(shift(), { ...o, trigger: "daily" });
      expect(daily).toMatchObject({ sms: { status: "uncertain" }, email: { status: "sent" } });
      const admin = await sendShiftNotice(shift(), { ...o, trigger: "admin" });
      expect(admin).toMatchObject({ status: "uncertain", sms: { status: "uncertain" }, email: { status: "already_sent" } });
    } finally {
      release();
    }
    expect(await first).toMatchObject({ status: "sent", sms: { status: "sent" }, email: { status: "already_sent" } });
    expect(f.email).toHaveLength(1);
    expect((await sendShiftNotice(shift(), { ...o, trigger: "admin" })).status).toBe("already_sent");
    expect(f.sms).toHaveLength(1);
    const again = await sendShiftNotice(shift(), { ...o, trigger: "admin", resend: true, actor: { userId: "u1", email: "admin@example.test" }, adminReason: "lost the text" });
    expect(again.status).toBe("sent");
    expect(f.sms).toHaveLength(2);
    const resent = store.rows.filter((r) => r.after.resend);
    expect(resent).toHaveLength(4);
    for (const r of resent) {
      expect(r).toMatchObject({ actorUserId: "u1", actorEmail: "admin@example.test", after: expect.objectContaining({ trigger: "admin", resend: true }) });
      expect(r.reason).toContain("lost the text");
    }
  });

  it("a test-mode send does not block the live one (the mode is in the key)", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    await sendShiftNotice(shift(), { config: test(), store, senders: f.senders, trigger: "admin", log: () => {} });
    expect((await sendShiftNotice(shift(), { config: live(), store, senders: f.senders, trigger: "daily", log: () => {} })).status).toBe("sent");
  });

  it.each(["sms", "email"] as const)("retries only the failed %s channel, then stops once both are sent", async (failed) => {
    const store = createFakeNoticeStore(rotation());
    const opts = { smsFails: failed === "sms", emailFails: failed === "email" };
    const f = fakeSenders(opts);
    const sms = vi.spyOn(f.senders, "sendSms");
    const email = vi.spyOn(f.senders, "sendEmail");
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log: () => {} };
    const out = await sendShiftNotice(shift(), o);
    expect(out.status).toBe("sent");
    const successful = failed === "sms" ? "email" : "sms";
    expect(out[failed]?.status).toBe("failed");
    expect(out[successful]?.status).toBe("sent");
    expect(store.rows.filter((r) => r.action === "notice.failed")).toEqual([
      expect.objectContaining({ entityId: channelKey(out.key!, failed), after: expect.objectContaining({ channel: failed, result: expect.objectContaining({ status: "failed" }) }) }),
    ]);
    opts.smsFails = false;
    opts.emailFails = false;
    const retry = await sendShiftNotice(shift(), o);
    expect(retry[failed]?.status).toBe("sent");
    expect(retry[successful]?.status).toBe("already_sent");
    expect((await sendShiftNotice(shift(), o)).status).toBe("already_sent");
    expect(sms).toHaveBeenCalledTimes(failed === "sms" ? 2 : 1);
    expect(email).toHaveBeenCalledTimes(failed === "email" ? 2 : 1);
    expect(store.rows.filter((r) => r.action === "notice.sent")).toHaveLength(2);
  });

  it("all channels failing is notice.failed; the daily job gives up after the cap", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders({ smsFails: true, emailFails: true });
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log: () => {} };
    for (let i = 0; i < MAX_FAILED_TRIES; i++) expect((await sendShiftNotice(shift(), o)).status).toBe("failed");
    expect((await sendShiftNotice(shift(), o)).status).toBe("gave_up");
    for (const channel of ["sms", "email"] as const) {
      expect(store.rows.filter((r) => r.action === "notice.failed" && r.after.channel === channel)).toHaveLength(MAX_FAILED_TRIES);
      expect(store.rows.filter((r) => r.action === "notice.claimed" && r.after.channel === channel)).toHaveLength(MAX_FAILED_TRIES);
    }
  });

  it.each(["sms", "email"] as const)("caps retries for %s while preserving the other channel's successful send; the admin can resend", async (failed) => {
    const store = createFakeNoticeStore(rotation());
    const opts = { smsFails: failed === "sms", emailFails: failed === "email" };
    const f = fakeSenders(opts);
    const sms = vi.spyOn(f.senders, "sendSms");
    const email = vi.spyOn(f.senders, "sendEmail");
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log: () => {} };
    for (let i = 0; i < MAX_FAILED_TRIES; i++) await sendShiftNotice(shift(), o);
    expect((await sendShiftNotice(shift(), o))[failed]?.status).toBe("gave_up");
    expect(sms).toHaveBeenCalledTimes(failed === "sms" ? MAX_FAILED_TRIES : 1);
    expect(email).toHaveBeenCalledTimes(failed === "email" ? MAX_FAILED_TRIES : 1);
    opts.smsFails = false;
    opts.emailFails = false;
    expect((await sendShiftNotice(shift(), { ...o, trigger: "admin", resend: true })).status).toBe("sent");
    expect((await sendShiftNotice(shift(), o)).status).toBe("already_sent");
  });

  it("no phone: email only; no email: text only; neither: skipped", async () => {
    const p = rotation().providers[0];
    const mk = (over: Partial<OnCallProvider>) => ({ ...shift(), provider: { ...p, ...over } });
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log: () => {} };
    expect((await sendShiftNotice(mk({ phone: "" }), o)).sms?.status).toBe("skipped");
    expect(f.email).toHaveLength(1);
    const noEmail = await sendShiftNotice({ ...mk({ email: null }), startsAt: new Date("2026-12-09T01:00:00Z") }, o);
    expect(noEmail.email).toMatchObject({ status: "skipped", error: "no email on file" });
    const none = await sendShiftNotice({ ...mk({ phone: "", email: null }), startsAt: new Date("2026-12-16T01:00:00Z") }, o);
    expect(none.status).toBe("skipped");
    expect(store.rows[store.rows.length - 1]?.action).toBe("notice.skipped");
  });
});

describe("the daily job", () => {
  const cfg = (): NoticeConfig => readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live" });

  it("does nothing before the send hour, sends at or after it, and does not send again on a later tick", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    let now = MON_0959;
    const job = createDayBeforeNoticeJob({ config: cfg(), store, senders: f.senders, now: () => now, log: () => {} });
    expect((await job.tick()).status).toBe("before_send_hour");
    expect(f.sms).toHaveLength(0);
    now = MON_1030;
    const t = await job.tick();
    expect(t).toMatchObject({ status: "ran", date: "2026-12-01" });
    expect(f.sms).toHaveLength(1);
    now = new Date("2026-12-01T03:00:00Z"); // Mon 7:00 PM: a late catch-up tick, same day
    await job.tick();
    expect(f.sms).toHaveLength(1);
  });

  it("catches up late the same day (a deploy at 11 AM still sends)", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const job = createDayBeforeNoticeJob({ config: cfg(), store, senders: f.senders, now: () => new Date("2026-11-30T19:00:00Z"), log: () => {} });
    await job.tick();
    expect(f.sms).toHaveLength(1);
  });

  it("is off when the mode is off and sends nothing on a day nothing starts tomorrow", async () => {
    const f = fakeSenders();
    const off = createDayBeforeNoticeJob({ config: readNoticeConfig(ENV), store: createFakeNoticeStore(rotation()), senders: f.senders, now: () => MON_1030 });
    expect((await off.tick()).status).toBe("off");
    const quiet = createDayBeforeNoticeJob({ config: cfg(), store: createFakeNoticeStore(rotation()), senders: f.senders, now: () => new Date("2026-12-01T18:30:00Z"), log: () => {} });
    expect(await quiet.tick()).toMatchObject({ status: "ran", date: "2026-12-02", results: [] });
    expect(f.sms).toHaveLength(0);
  });

  it("an admin send-now first means the daily job sends nothing more", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const s = shiftsStartingOn("2026-12-01", rotation()).shifts[0];
    await sendShiftNotice(s, { config: cfg(), store, senders: f.senders, trigger: "admin", log: () => {} });
    const job = createDayBeforeNoticeJob({ config: cfg(), store, senders: f.senders, now: () => MON_1030, log: () => {} });
    const t = await job.tick();
    expect(t.results?.[0].status).toBe("already_sent");
    expect(f.sms).toHaveLength(1);
  });
});

describe("sender errors (review of #539, round 2)", () => {
  const live = () => readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live" });
  const shift = () => shiftsStartingOn("2026-12-01", rotation()).shifts[0];

  it("only a refusal that proves nothing went out is a retryable failure", () => {
    expect(definiteSendFailure(Object.assign(new Error("bad To"), { status: 400 }))).toBe(true);
    expect(definiteSendFailure(Object.assign(new Error("mailbox unavailable"), { responseCode: 550 }))).toBe(true);
    expect(definiteSendFailure(Object.assign(new Error("auth"), { code: "EAUTH" }))).toBe(true);
    expect(definiteSendFailure(new Error("SMTP_PASSWORD environment variable is not set"))).toBe(true);
    expect(definiteSendFailure(Object.assign(new Error("the Twilio client could not start"), { code: "ESETUP" }))).toBe(true);
    expect(definiteSendFailure(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))).toBe(false);
    expect(definiteSendFailure(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT", command: "CONN" }))).toBe(true);
    expect(definiteSendFailure(Object.assign(new Error("Greeting never received"), { code: "ETIMEDOUT", command: "CONN" }))).toBe(true);
    expect(definiteSendFailure(Object.assign(new Error("timeout"), { code: "ETIMEDOUT", command: "RCPT TO" }))).toBe(true);
    expect(definiteSendFailure(Object.assign(new Error("timeout after message"), { code: "ETIMEDOUT", command: "DATA" }))).toBe(false);
    expect(definiteSendFailure(Object.assign(new Error("Timeout"), { code: "ETIMEDOUT", command: "CONN" }))).toBe(false);
    expect(definiteSendFailure(Object.assign(new Error("twilio 503"), { status: 503 }))).toBe(false);
    expect(definiteSendFailure(new Error("socket hang up"))).toBe(false);
    expect(definiteSendFailure("weird")).toBe(false);
  });

  it("an ambiguous error is uncertain: kept claimed and never resent by the daily job", async () => {
    const store = createFakeNoticeStore(rotation());
    let smsCalls = 0;
    const senders: NoticeSenders = {
      async sendSms() {
        smsCalls++;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
      async sendEmail() {
        return { messageId: "<m1@example.com>" };
      },
    };
    const o = { config: live(), store, senders, trigger: "daily" as const, log: () => {} };
    const out = await sendShiftNotice(shift(), o);
    expect(out.sms).toMatchObject({ status: "uncertain" });
    expect(out.email).toMatchObject({ status: "sent" });
    expect(store.rows.map((r) => r.action)).toEqual(["notice.claimed", "notice.uncertain", "notice.claimed", "notice.sent"]);
    const again = await sendShiftNotice(shift(), o);
    expect(again.sms).toMatchObject({ status: "uncertain" });
    expect(again.email).toMatchObject({ status: "already_sent" });
    expect(smsCalls).toBe(1);
  });

  it("strips addresses and numbers from sender errors before they are stored, logged or returned", async () => {
    expect(errorText(new Error("550 5.1.1 <provider1@example.com>: recipient rejected"))).toBe("550 5.1.1 <[email]>: recipient rejected");
    expect(errorText(new Error("The 'To' number +15555550101 is not a valid phone number."))).toBe("The 'To' number [number] is not a valid phone number.");
    expect(errorText(new Error("blocked (555) 555-0101"))).toBe("blocked [number]");
    const store = createFakeNoticeStore(rotation());
    const lines: string[] = [];
    const senders: NoticeSenders = {
      async sendSms() {
        throw Object.assign(new Error("The 'To' number +15555550101 is not a valid phone number."), { status: 400 });
      },
      async sendEmail() {
        throw Object.assign(new Error("550 <provider1@example.com> rejected"), { responseCode: 550 });
      },
    };
    const out = await sendShiftNotice(shift(), { config: live(), store, senders, trigger: "daily", log: (l) => lines.push(l) });
    const everything = JSON.stringify([out, store.rows, lines]);
    expect(everything).not.toContain("5555550101");
    expect(everything).not.toContain("provider1@example.com");
    expect(out.sms).toMatchObject({ status: "failed" });
    expect(out.email).toMatchObject({ status: "failed" });
  });
});

describe("review of #539, round 4", () => {
  const live = () => readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live" });

  it("a channel skipped for a missing email sends on the next tick once the email is fixed", async () => {
    const noEmail = rotation({ providers: [prov(1, "Dr. Test Alpha", { email: null })] });
    const store = createFakeNoticeStore(noEmail);
    const f = fakeSenders();
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log: () => {} };
    const first = await sendShiftNotice(shiftsStartingOn("2026-12-01", noEmail).shifts[0], o);
    expect(first.email).toMatchObject({ status: "skipped" });
    const again = await sendShiftNotice(shiftsStartingOn("2026-12-01", noEmail).shifts[0], o);
    expect(again.email).toMatchObject({ status: "skipped" });
    expect(store.rows.filter((r) => r.action === "notice.skipped")).toHaveLength(1);
    const fixed = rotation();
    const after = await sendShiftNotice(shiftsStartingOn("2026-12-01", fixed).shifts[0], o);
    expect(after.email).toMatchObject({ status: "sent" });
    expect(after.sms).toMatchObject({ status: "already_sent" });
    expect(f.email).toHaveLength(1);
  });

  it("a cover running through the week's start is one shift: no second notice at Tuesday 5 PM", () => {
    // Provider 2 covers from Mon Nov 30 5 PM PT to Wed Dec 2 8 AM PT, across week 1's start.
    const cover = rotation({ overrides: [{ id: 7, startsAt: new Date("2026-12-01T01:00:00Z"), endsAt: new Date("2026-12-02T16:00:00Z"), providerId: 2 }] });
    expect(shiftsStartingOn("2026-12-01", cover).shifts).toEqual([]);
    // The cover's own start is the day before.
    expect(shiftsStartingOn("2026-11-30", cover).shifts.map((s) => s.provider.id)).toEqual([2]);
  });

  it("overlapping covers for the same provider across the week's start are still one shift", () => {
    const cover = rotation({
      overrides: [
        { id: 7, startsAt: new Date("2026-12-01T01:00:00Z"), endsAt: new Date("2026-12-02T16:00:00Z"), providerId: 2 },
        { id: 9, startsAt: new Date("2026-12-01T20:00:00Z"), endsAt: new Date("2026-12-02T10:00:00Z"), providerId: 2 },
      ],
    });
    expect(shiftsStartingOn("2026-12-01", cover).shifts).toEqual([]);
  });

  it("a cover that starts exactly at the week's start still gets the week-start notice", () => {
    const cover = rotation({ overrides: [{ id: 8, startsAt: new Date("2026-12-02T01:00:00Z"), endsAt: new Date("2026-12-03T01:00:00Z"), providerId: 2 }] });
    expect(shiftsStartingOn("2026-12-01", cover).shifts.map((s) => s.provider.id)).toEqual([2]);
  });
});

describe("review of #539, round 6", () => {
  it("the daily job does not notify a provider twice for one date when a later change moves their start", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const lines: string[] = [];
    const job = createDayBeforeNoticeJob({
      config: readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live" }),
      store,
      senders: f.senders,
      now: () => MON_1030,
      log: (l) => lines.push(l),
    });
    await job.tick();
    expect(f.sms).toHaveLength(1);
    // Staff then add an earlier cover for the same provider on the same date.
    store.rotation = rotation({ overrides: [{ id: 5, startsAt: new Date("2026-12-01T11:00:00Z"), endsAt: new Date("2026-12-01T12:00:00Z"), providerId: 1 }] });
    const again = await job.tick();
    expect(again.status).toBe("ran");
    expect(again.results?.[0]).toMatchObject({ status: "already_sent", sms: { status: "already_sent" }, email: { status: "already_sent" } });
    expect(f.sms).toHaveLength(1);
    expect(f.email).toHaveLength(1);
    expect(noticeKey(1, new Date("2026-12-01T11:00:00Z"), "live")).toBe(noticeKey(1, new Date("2026-12-02T01:00:00Z"), "live"));
  });
});

describe("how it works (v333)", () => {
  const PATIENT_CALLER = "+15555550160";
  const content = {
    providerName: "Dr. Test Alpha",
    startsAt: new Date("2026-12-02T01:00:00Z"),
    callNumber: CALLER,
    textNumber: CALLER,
    contactName: "Wayne Fabian",
    contactPhone: "+18455317471",
    test: false,
  };
  const COMMON = [
    "press any key to take the patient",
    "any key counts, including # and *",
    "counts as declined",
    "the next provider is paged",
    "up to 2 minutes",
    'the text says "Caller speaks SPANISH"',
    "short backup text",
    "reads you the callback number after you press a key",
  ];

  it('with "Call patient" on, the email explains the Call patient link and never "Taken? Tap"', () => {
    const e = noticeEmail({ ...content, callPatient: true });
    expect(e.text).toContain("\n\nHow it works\n1. When a patient needs you,");
    expect(e.text).toContain('3. Texts after the first one (a reminder, or when a patient is passed on to you) carry a "Call patient" link.');
    expect(e.text).toContain("press any key to join");
    expect(e.text).toContain("Your own number is never shown to the patient.");
    expect(e.text).toContain("so you do not need to press a key on the call too");
    expect(e.html).toContain("<b>How it works</b>");
    expect(e.html).toContain("&quot;Call patient&quot; link");
    expect(e.html).toContain("press any key to join");
    for (const s of [e.text, e.html]) expect(s).not.toContain("Taken? Tap");
  });

  it.each([false, undefined])('with "Call patient" off (%s), the email explains the Taken? Tap link and never Call patient', (callPatient) => {
    const e = noticeEmail({ ...content, callPatient });
    expect(e.text).toContain('3. Texts after the first one carry a "Taken? Tap" link. If you call the patient back yourself, tap it so nobody else is paged.');
    expect(e.html).toContain("&quot;Taken? Tap&quot; link");
    for (const s of [e.text, e.html]) {
      expect(s).not.toContain("Call patient");
      expect(s).not.toContain("press any key to join");
    }
  });

  it.each([true, false])("both states carry the common items, in order, before Need anything? (callPatient %s)", (callPatient) => {
    const e = noticeEmail({ ...content, callPatient });
    for (const c of COMMON) {
      expect(e.text).toContain(c);
      expect(e.html).toContain(c.replace(/"/g, "&quot;"));
    }
    const at = (s: string) => e.text.indexOf(s);
    expect(at("Please save it")).toBeLessThan(at("How it works"));
    const items = [1, 2, 3, 4, 5, 6].map((i) => at(`\n${i}. `));
    expect(items[0]).toBeGreaterThan(at("How it works"));
    expect(items).toEqual([...items].sort((a, b) => a - b));
    expect(items[5]).toBeLessThan(at("Need anything?"));
    expect(e.text).not.toContain("\n7. ");
  });

  it.each([
    ["a very long name", `Test ${"Verylongname-".repeat(5)}Hyphenated Surname Example`],
    ["accents and a curly apostrophe", "José María O’Connor-Núñez"],
  ])("the text with %s is GSM-7, says how it works, and stays within 4 segments", (_label, providerName) => {
    expect(providerName.length >= 60 || /[^\x00-\x7f]/.test(providerName)).toBe(true);
    for (const test of [false, true]) {
      const sms = noticeSms({ ...content, providerName, test });
      expect(sms).toContain("Press any key on our call to take the patient.");
      expect(sms.indexOf("How it works:")).toBeLessThan(sms.indexOf("Need anything?"));
      expect(isGsm7(sms)).toBe(true);
      expect(smsSegments(sms)).toBeLessThanOrEqual(4);
      expect(sms.startsWith("[TEST] ")).toBe(test);
    }
    expect(noticeSms({ ...content, providerName: "José María O’Connor-Núñez" })).toContain("Hi Dr. Jose Maria O'Connor-Nunez,");
  });

  it("readNoticeConfig sets callPatient from ON_CALL_PATIENT_CALLER_ID in every mode, as patientCallerId reads it", () => {
    const envs = [ENV, { ...ENV, ON_CALL_NOTICE_MODE: "test" }, { ...ENV, ON_CALL_NOTICE_MODE: "live" }, { ON_CALL_NOTICE_MODE: "live" }];
    for (const env of envs) {
      expect(readNoticeConfig(env).callPatient).toBe(false);
      expect(readNoticeConfig({ ...env, ON_CALL_PATIENT_CALLER_ID: "555-555-0160" }).callPatient).toBe(true);
      expect(readNoticeConfig({ ...env, ON_CALL_PATIENT_CALLER_ID: "not a number" }).callPatient).toBe(false);
      const operator = { ...env, ON_CALL_PATIENT_CALLER_ID: PATIENT_CALLER, OPERATOR_LINE_FROM_NUMBER: PATIENT_CALLER };
      expect(readNoticeConfig(operator).callPatient).toBe(false);
      expect(patientCallerId(operator)).toBeNull();
    }
  });

  it.each([
    [true, { ON_CALL_PATIENT_CALLER_ID: PATIENT_CALLER }],
    [false, {}],
  ])("sendShiftNotice's email follows the config (callPatient %s)", async (callPatient, extra) => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const config = readNoticeConfig({ ...ENV, ON_CALL_NOTICE_MODE: "live", ...extra });
    expect(config.callPatient).toBe(callPatient);
    const shift = shiftsStartingOn("2026-12-01", rotation()).shifts[0];
    expect((await sendShiftNotice(shift, { config, store, senders: f.senders, trigger: "daily", log: () => {} })).status).toBe("sent");
    const sent = f.email[0] as unknown as { text: string; html: string };
    expect(sent.text).toContain(callPatient ? '"Call patient" link' : '"Taken? Tap" link');
    expect(sent.text).not.toContain(callPatient ? "Taken? Tap" : "Call patient");
    expect(sent.html).toContain("<b>How it works</b>");
    expect(f.sms[0].body).toContain("Press any key on our call to take the patient.");
  });
});
