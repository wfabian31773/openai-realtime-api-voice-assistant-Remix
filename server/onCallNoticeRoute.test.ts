import { describe, expect, it, vi } from "vitest";
import type { Express, RequestHandler } from "express";
import { requireAuth, requireRole } from "./auth";
import { mountOnCallAdmin, ON_CALL_API } from "./onCallAdmin";
import { emptyFakeState, FakeOnCallAdminStore, type FakeOptions } from "./onCallAdmin/store.fake";
import { createNoticeService } from "./services/onCallNotice";
import { createFakeNoticeStore } from "../src/runtime/onCall/noticeStore.fake";
import type { NoticeSenders } from "../src/runtime/onCall/dayBeforeNotice";
import type { OnCallProvider, RotationData } from "../src/runtime/onCall/rotation";

vi.mock("./db", () => ({ db: {} }));

// Mon Nov 30 2026, 10:30 AM Pacific. Synthetic providers and 555 numbers only.
const NOW = new Date("2026-11-30T18:30:00Z");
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
const rotation = (): RotationData => ({
  providers: [prov(1, "Dr. Test Alpha"), prov(2, "Dr. Test Beta"), prov(3, "Dr. Test Off", { active: false })],
  schedule: new Map([
    ["2026-12-01", 1],
    ["2026-12-08", 2],
  ]),
  overrides: [],
  directors: new Map(),
});

function senders() {
  const sms: Array<{ to: string; from: string; body: string }> = [];
  const email: Array<{ to: string; subject: string }> = [];
  const s: NoticeSenders = {
    async sendSms(i) {
      sms.push(i);
      return { sid: `SM${sms.length}` };
    },
    async sendEmail(i) {
      email.push(i);
      return { messageId: `<m${email.length}@example.com>` };
    },
  };
  return { s, sms, email };
}

function boot(mode: string, adminOpts: FakeOptions = {}) {
  const env = { TWILIO_PHONE_NUMBER: CALLER, ON_CALL_TEST_PHONES: TEST_PHONE, ON_CALL_NOTICE_MODE: mode };
  const noticeStore = createFakeNoticeStore(rotation());
  const send = senders();
  const notice = createNoticeService(env, { store: noticeStore, senders: send.s, now: () => NOW, log: () => {} });
  const adminStore = new FakeOnCallAdminStore(emptyFakeState(), adminOpts);
  const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handlers: RequestHandler[] }> = [];
  const reg = (method: string) => (path: string, ...handlers: RequestHandler[]) => {
    const keys: string[] = [];
    routes.push({ method, pattern: new RegExp(`^${path.replace(/:(\w+)/g, (_m, k) => (keys.push(k), "([^/]+)"))}$`), keys, handlers });
  };
  const app = { get: reg("GET"), post: reg("POST"), put: reg("PUT"), patch: reg("PATCH"), delete: reg("DELETE") } as unknown as Express;
  mountOnCallAdmin(app, {
    authenticate: requireAuth,
    admin: requireRole("admin"),
    store: () => adminStore,
    env,
    now: () => NOW,
    actor: async () => ({ userId: "staff-id", email: "admin@example.test" }),
    notice: () => notice,
  });
  async function request(method: string, path: string, role: string | null = "admin", body?: unknown) {
    const chain: RequestHandler[] = [];
    const params: Record<string, string> = {};
    for (const r of routes.filter((x) => x.method === method)) {
      const m = r.pattern.exec(path);
      if (!m) continue;
      r.keys.forEach((k, i) => (params[k] = m[i + 1]));
      chain.push(...r.handlers);
    }
    if (!chain.length) throw new Error(`no route ${method} ${path}`);
    const req = { session: role ? { userId: "staff-id", userRole: role } : {}, body, params, query: {}, headers: {} };
    const result = { status: 200, body: undefined as any };
    const res = {
      status(code: number) {
        result.status = code;
        return res;
      },
      json(v: unknown) {
        result.body = v;
        return res;
      },
      setHeader() {},
    };
    async function run(i: number): Promise<void> {
      const h = chain[i];
      if (!h) return;
      let next: Promise<void> | undefined;
      await h(req as never, res as never, () => {
        next = run(i + 1);
      });
      await next;
    }
    await run(0);
    return result;
  }
  return { request, send, noticeStore };
}

const PATH = (id: number) => `${ON_CALL_API}/providers/${id}/notice`;

describe("send the day-before notice now (admin page)", () => {
  it("is admin-only", async () => {
    const h = boot("test");
    expect((await h.request("POST", PATH(1), null, { reason: "x" })).status).toBe(401);
    expect((await h.request("POST", PATH(1), "manager", { reason: "x" })).status).toBe(403);
    expect(h.send.sms).toHaveLength(0);
  });

  it("test mode: sends the provider's next shift to the test phone and address only, audited as the admin", async () => {
    const h = boot("test");
    const r = await h.request("POST", PATH(1), "admin", { reason: "first shift Tue" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: "sent", mode: "test", shift: { providerName: "Dr. Test Alpha", startsAt: "2026-12-02T01:00:00.000Z" } });
    expect(h.send.sms.map((s) => s.to)).toEqual([TEST_PHONE]);
    expect(h.send.sms[0].body).toMatch(/^\[TEST\].*Dr\. Test Alpha.*Tue Dec 1, 5:00 PM PT/);
    expect(h.send.email.map((e) => e.to)).toEqual(["wfabian@azulvision.com"]);
    expect(h.noticeStore.rows.map((row) => row.action)).toEqual(["notice.claimed", "notice.sent", "notice.claimed", "notice.sent"]);
    for (const row of h.noticeStore.rows) {
      expect(row).toMatchObject({ actorEmail: "admin@example.test", actorUserId: "staff-id" });
    }
    expect(JSON.stringify(r.body)).not.toContain(TEST_PHONE);
  });

  it("refuses a second send for the same shift unless resend", async () => {
    const h = boot("live");
    expect((await h.request("POST", PATH(2), "admin", { reason: "x" })).status).toBe(200);
    const again = await h.request("POST", PATH(2), "admin", { reason: "x" });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ alreadySent: true, status: "already_sent", shift: { startsAt: expect.any(String) } });
    expect(h.send.sms).toHaveLength(1);
    // The page binds the resend to the exact shift the 409 named.
    const bound = await h.request("POST", PATH(2), "admin", { reason: "lost it", resend: true, startsAt: again.body.shift.startsAt });
    expect(bound).toMatchObject({ status: 200, body: { shift: { startsAt: again.body.shift.startsAt } } });
    expect(h.send.sms.map((s) => s.to)).toEqual(["+15555550102", "+15555550102"]);
  });

  it("refuses an uncertain claim until the admin explicitly chooses Resend", async () => {
    const h = boot("live");
    h.noticeStore.recordFails = true;
    const first = await h.request("POST", PATH(1), "admin", { reason: "x" });
    expect(first).toMatchObject({ status: 409, body: { status: "uncertain", needsResend: true, uncertain: true } });
    h.noticeStore.recordFails = false;
    expect((await h.request("POST", PATH(1), "admin", { reason: "x" })).body).toMatchObject({ status: "uncertain", needsResend: true });
    expect(h.send.sms).toHaveLength(1);
    // Inside the in-flight window even Resend is refused; after it, it sends.
    expect((await h.request("POST", PATH(1), "admin", { reason: "too soon", resend: true })).status).toBe(409);
    const t0 = h.noticeStore.clock();
    h.noticeStore.clock = () => t0 + 12 * 60_000 + 1_000;
    expect((await h.request("POST", PATH(1), "admin", { reason: "checked the audit log", resend: true })).status).toBe(200);
    expect(h.send.sms).toHaveLength(2);
  });

  it.each(["2026-12-01T17:00", "2026-12-02T01:00:00Z"])("accepts the provider's computed shift start (%s), using the default start's dedup key", async (startsAt) => {
    const h = boot("test");
    const r = await h.request("POST", PATH(1), "admin", { reason: "confirmed shift", startsAt });
    expect(r).toMatchObject({ status: 200, body: { status: "sent", shift: { startsAt: "2026-12-02T01:00:00.000Z" } } });
    expect((await h.request("POST", PATH(1), "admin", { reason: "x" })).status).toBe(409);
    expect(h.send.sms).toHaveLength(1);
  });

  it.each([
    "not a timestamp",
    "2026-12-01T17:01", // A one-minute typo.
    "2026-12-08T17:00", // Another provider's start.
    "2026-11-24T17:00", // A past start.
    "2026-11-30T09:00", // Earlier today.
  ])("rejects an invalid start (%s) with 400 before claiming or sending, even with Resend", async (startsAt) => {
    const h = boot("live");
    const r = await h.request("POST", PATH(1), "admin", { reason: "x", startsAt, resend: true });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/startsAt must be|not one of .*shift starts in the next 60 days/);
    expect(h.noticeStore.rows).toEqual([]);
    expect(h.send.sms).toEqual([]);
    expect(h.send.email).toEqual([]);
  });

  it("accepts a scheduled provider's start at a cover end, and refuses the covered week start", async () => {
    const h = boot("live");
    h.noticeStore.rotation = { ...rotation(), overrides: [{ id: 1, startsAt: new Date("2026-12-02T01:00:00Z"), endsAt: new Date("2026-12-02T03:00:00Z"), providerId: 2 }] };
    const covered = await h.request("POST", PATH(1), "admin", { reason: "x", startsAt: "2026-12-01T17:00" });
    expect(covered.status).toBe(400);
    const handoff = await h.request("POST", PATH(1), "admin", { reason: "x", startsAt: "2026-12-01T19:00" });
    expect(handoff).toMatchObject({ status: 200, body: { shift: { startsAt: "2026-12-02T03:00:00.000Z" } } });
    expect(h.send.sms[0].body).toContain("Tue Dec 1, 7:00 PM PT");
  });

  it("a handoff inside a minute matches the minute the page submits, and sends its exact instant", async () => {
    const h = boot("live");
    h.noticeStore.rotation = { ...rotation(), overrides: [{ id: 1, startsAt: new Date("2026-12-02T01:00:00Z"), endsAt: new Date("2026-12-02T03:00:30Z"), providerId: 2 }] };
    const handoff = await h.request("POST", PATH(1), "admin", { reason: "x", startsAt: "2026-12-01T19:00" });
    expect(handoff).toMatchObject({ status: 200, body: { shift: { startsAt: "2026-12-02T03:00:30.000Z" } } });
    expect(h.noticeStore.rows[0].after.shiftStartsAt).toBe("2026-12-02T03:00:30.000Z");
  });

  it("validates daytime cover ends against the actual 5 PM on-call start", async () => {
    const h = boot("live");
    h.noticeStore.rotation = { ...rotation(), overrides: [{ id: 1, startsAt: new Date("2026-12-03T01:00:00Z"), endsAt: new Date("2026-12-03T18:00:00Z"), providerId: 2 }] };
    expect((await h.request("POST", PATH(1), "admin", { reason: "x", startsAt: "2026-12-03T10:00" })).status).toBe(400);
    const actual = await h.request("POST", PATH(1), "admin", { reason: "x", startsAt: "2026-12-03T17:00" });
    expect(actual).toMatchObject({ status: 200, body: { shift: { startsAt: "2026-12-04T01:00:00.000Z" } } });
  });

  it("bounds supplied starts to 60 Pacific days while leaving the default as their next shift", async () => {
    const h = boot("live");
    h.noticeStore.rotation = { ...rotation(), schedule: new Map([["2027-02-02", 1]]) };
    const beyond = await h.request("POST", PATH(1), "admin", { reason: "x", startsAt: "2027-02-02T17:00" });
    expect(beyond.status).toBe(400);
    expect(beyond.body.error).toContain("next 60 days");
    expect(h.send.sms).toHaveLength(0);
    expect((await h.request("POST", PATH(1), "admin", { reason: "x" })).body).toMatchObject({ status: "sent", shift: { startsAt: "2027-02-03T01:00:00.000Z" } });
  });

  it("a Resend bound to the exact shift a 409 named works beyond 60 days, and an exact instant must match to the second", async () => {
    const h = boot("live");
    h.noticeStore.rotation = { ...rotation(), schedule: new Map([["2027-02-02", 1]]) };
    expect((await h.request("POST", PATH(1), "admin", { reason: "x" })).status).toBe(200);
    const refused = await h.request("POST", PATH(1), "admin", { reason: "x" });
    expect(refused).toMatchObject({ status: 409, body: { shift: { startsAt: "2027-02-03T01:00:00.000Z" } } });
    const bound = await h.request("POST", PATH(1), "admin", { reason: "x", resend: true, startsAt: refused.body.shift.startsAt });
    expect(bound).toMatchObject({ status: 200, body: { status: "sent", shift: { startsAt: "2027-02-03T01:00:00.000Z" } } });
    // The cover moved by seconds since the 409: the exact instant no longer matches.
    h.noticeStore.rotation = { ...rotation(), overrides: [{ id: 1, startsAt: new Date("2026-12-02T01:00:00Z"), endsAt: new Date("2026-12-02T03:00:45Z"), providerId: 2 }] };
    const moved = await h.request("POST", PATH(1), "admin", { reason: "x", resend: true, startsAt: "2026-12-02T03:00:05.000Z" });
    expect(moved.status).toBe(400);
  });

  it("requires a reason, refuses an inactive provider, and sends nothing when notices are off", async () => {
    const h = boot("live");
    expect((await h.request("POST", PATH(1), "admin", {})).status).toBe(400);
    expect((await h.request("POST", PATH(3), "admin", { reason: "x" })).status).toBe(400);
    const off = boot("off");
    const r = await off.request("POST", PATH(1), "admin", { reason: "x" });
    expect(r.status).toBe(409);
    expect(r.body.status).toBe("off");
    expect(off.send.sms).toHaveLength(0);
  });

  it("refuses until the audit table is applied", async () => {
    const h = boot("live", { adminTables: false });
    expect((await h.request("POST", PATH(1), "admin", { reason: "x" })).status).toBe(409);
    expect(h.send.sms).toHaveLength(0);
  });

  it("status reports the notice mode", async () => {
    const h = boot("test");
    const r = await h.request("GET", `${ON_CALL_API}/status`);
    expect(r.body.notice).toMatchObject({ mode: "test", sendHourPt: 10, callNumberLast4: "0199" });
  });
});
