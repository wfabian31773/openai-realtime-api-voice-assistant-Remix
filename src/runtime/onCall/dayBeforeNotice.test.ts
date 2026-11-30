import { describe, expect, it } from "vitest";
import {
  createDayBeforeNoticeJob,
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
  sendShiftNotice,
  shiftsStartingOn,
  type NoticeConfig,
  type NoticeSenders,
} from "./dayBeforeNotice";
import { createFakeNoticeStore } from "./noticeStore.fake";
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
      if (opts.smsFails) throw new Error("twilio refused");
      sms.push(i);
      return { sid: `SM${sms.length}` };
    },
    async sendEmail(i) {
      if (opts.emailFails) throw new Error("smtp down");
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
    // The cover started that day too; one notice, at the earliest start.
    expect(sel.shifts[0].startsAt.toISOString()).toBe("2026-12-01T20:00:00.000Z");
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

  it("the text says when, the number to save as On Call Service, and Wayne's number, and nothing else", () => {
    expect(noticeSms(content)).toBe(
      'Azul Vision On-Call: Hi Dr. Test Alpha, you\'re on call starting Tue Dec 1, 5:00 PM PT. Calls and texts from the on-call service will come from (555) 555-0199. Please save it as a contact named "On Call Service". Need anything? Wayne Fabian: (845) 531-7471.',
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

  it("live: the provider's own phone and email, from the caller ID, with an audit row", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    const out = await sendShiftNotice(shift(), { config: live(), store, senders: f.senders, trigger: "daily", log: () => {} });
    expect(out.status).toBe("sent");
    expect(f.sms).toEqual([{ to: "+15555550101", from: CALLER, body: expect.stringContaining("Dr. Test Alpha") }]);
    expect(f.email.map((e) => e.to)).toEqual(["provider1@example.com"]);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ action: "notice.sent", actorEmail: "system (on-call notice)", entityId: noticeKey(1, shift().startsAt, "live") });
    expect(store.rows[0].after).toMatchObject({ trigger: "daily", sms: { status: "sent", to: "…0101", sid: "SM1" }, email: { status: "sent", to: "p***@example.com" } });
    expect(JSON.stringify(store.rows[0].after)).not.toContain("+15555550101");
  });

  it("test: everything goes to the test phone and test address, never the provider", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    await sendShiftNotice(shift(), { config: test(), store, senders: f.senders, trigger: "daily", log: () => {} });
    expect(f.sms.map((s) => s.to)).toEqual([TEST_PHONE]);
    expect(f.sms[0].body).toMatch(/^\[TEST\] .*Dr\. Test Alpha.*Tue Dec 1, 5:00 PM PT/);
    expect(f.email.map((e) => e.to)).toEqual(["wfabian@azulvision.com"]);
    expect(f.email[0].subject).toMatch(/^\[TEST\]/);
    expect(store.rows[0].entityId).toMatch(/:test$/);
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
    const [a, b] = await Promise.all([sendShiftNotice(shift(), { ...o, trigger: "daily" }), sendShiftNotice(shift(), { ...o, trigger: "daily" })]);
    expect([a.status, b.status].sort()).toEqual(["already_sent", "sent"]);
    expect((await sendShiftNotice(shift(), { ...o, trigger: "admin" })).status).toBe("already_sent");
    expect(f.sms).toHaveLength(1);
    const again = await sendShiftNotice(shift(), { ...o, trigger: "admin", resend: true, actor: { userId: "u1", email: "admin@example.test" }, adminReason: "lost the text" });
    expect(again.status).toBe("sent");
    expect(f.sms).toHaveLength(2);
    expect(store.rows[1]).toMatchObject({ actorUserId: "u1", actorEmail: "admin@example.test", after: expect.objectContaining({ trigger: "admin", resend: true }) });
    expect(store.rows[1].reason).toContain("lost the text");
  });

  it("a test-mode send does not block the live one (the mode is in the key)", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders();
    await sendShiftNotice(shift(), { config: test(), store, senders: f.senders, trigger: "admin", log: () => {} });
    expect((await sendShiftNotice(shift(), { config: live(), store, senders: f.senders, trigger: "daily", log: () => {} })).status).toBe("sent");
  });

  it("one channel failing still records the notice as sent, with each channel's result", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders({ emailFails: true });
    const out = await sendShiftNotice(shift(), { config: live(), store, senders: f.senders, trigger: "daily", log: () => {} });
    expect(out.status).toBe("sent");
    expect(store.rows[0].after).toMatchObject({ sms: { status: "sent" }, email: { status: "failed", error: "smtp down" } });
  });

  it("all channels failing is notice.failed; the daily job gives up after the cap", async () => {
    const store = createFakeNoticeStore(rotation());
    const f = fakeSenders({ smsFails: true, emailFails: true });
    const o = { config: live(), store, senders: f.senders, trigger: "daily" as const, log: () => {} };
    for (let i = 0; i < MAX_FAILED_TRIES; i++) expect((await sendShiftNotice(shift(), o)).status).toBe("failed");
    expect((await sendShiftNotice(shift(), o)).status).toBe("gave_up");
    expect(store.rows.filter((r) => r.action === "notice.failed")).toHaveLength(MAX_FAILED_TRIES);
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
