/**
 * The exam room interpreter (Wayne, 2026-12-17): the room page and the
 * scribe page, signed links, words kept in memory only. Synthetic words only.
 */
import { describe, expect, it, vi } from "vitest";
import {
  EXAM_ROOM_KEEP_MS,
  EXAM_ROOM_MAX_ON_MS,
  EXAM_ROOM_HEARTBEAT_MS,
  EXAM_ROOM_SESSION_GAP_MS,
  ExamRoomStore,
  examRoomApiPost,
  examRoomFromToken,
  examRoomPageGet,
  examRoomToken,
  type MintVoiceKey,
} from "./examRoomInterpreter";

const ENV = { EXAM_ROOM_INTERPRETER_SECRET: "s".repeat(40), OPENAI_API_KEY: "sk-test-not-a-key" };
const room = (r = "encinitas-1") => examRoomToken(ENV, "room", r)!;
const scribe = (r = "encinitas-1") => examRoomToken(ENV, "scribe", r)!;

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("links", () => {
  it("a room link opens only that room, only as that role", () => {
    expect(examRoomFromToken(ENV, "room", room())).toBe("encinitas-1");
    expect(examRoomFromToken(ENV, "scribe", room())).toBeNull();
    expect(examRoomFromToken(ENV, "room", scribe())).toBeNull();
    const forged = room().replace("encinitas-1", "encinitas-2");
    expect(examRoomFromToken(ENV, "room", forged)).toBeNull();
    expect(examRoomFromToken({ ...ENV, EXAM_ROOM_INTERPRETER_SECRET: "t".repeat(40) }, "room", room())).toBeNull();
  });

  it("is off without a long secret or an OpenAI key, and refuses odd room names", () => {
    expect(examRoomToken({ EXAM_ROOM_INTERPRETER_SECRET: "short" }, "room", "a")).toBeNull();
    expect(examRoomToken(ENV, "room", "Room 1")).toBeNull();
    expect(examRoomPageGet({ EXAM_ROOM_INTERPRETER_SECRET: ENV.EXAM_ROOM_INTERPRETER_SECRET }, "room", room()).status).toBe(404);
  });

  it("serves the room and scribe pages to their links and 404 to anything else", () => {
    const r = examRoomPageGet(ENV, "room", room());
    expect(r.status).toBe(200);
    expect(r.body).toContain("Room: encinitas-1");
    expect(r.body).toContain("getUserMedia");
    const s = examRoomPageGet(ENV, "scribe", scribe());
    expect(s.status).toBe(200);
    expect(s.body).toContain("scribe view");
    expect(s.body).toContain("not saved");
    expect(examRoomPageGet(ENV, "scribe", room()).status).toBe(404);
    expect(examRoomPageGet(ENV, "admin", room()).status).toBe(404);
  });
});

describe("the scribe turns a room on, the room interprets, the scribe reads along", () => {
  it("runs a visit end to end", async () => {
    const c = clock();
    const store = new ExamRoomStore(c.now);
    const mint = vi.fn<MintVoiceKey>(async () => ({ value: "ek_test", expiresAt: 123 }));
    const call = (role: "room" | "scribe", body: unknown) =>
      examRoomApiPost(ENV, role, role === "room" ? room() : scribe(), Buffer.from(JSON.stringify(body)), { store, mint, log: () => {} });

    expect(JSON.parse((await call("room", { op: "session" })).body)).toEqual({ error: "off" });
    expect((await call("scribe", { op: "start" })).status).toBe(200);

    const s = await call("room", { op: "session" });
    expect(s.status).toBe(200);
    expect(JSON.parse(s.body)).toMatchObject({ key: "ek_test", model: "gpt-realtime" });
    const instructions = mint.mock.calls[0][0].instructions;
    expect(instructions).toMatch(/exam room/);
    expect(instructions).toMatch(/any language other than English, say it in English/);

    const v = JSON.parse(s.body).visit;
    expect(v).toBeGreaterThan(0);
    await call("room", { op: "line", kind: "heard", text: "Me arden los ojos", visit: v });
    await call("room", { op: "line", kind: "said", text: "My eyes burn", visit: v });
    const view = JSON.parse((await call("scribe", { op: "state", since: 0 })).body);
    expect(view.on).toBe(true);
    expect(view.lines.map((l: { text: string }) => l.text)).toEqual(["Me arden los ojos", "My eyes burn"]);
    const later = JSON.parse((await call("scribe", { op: "state", since: view.seq })).body);
    expect(later.lines).toEqual([]);

    expect((await call("scribe", { op: "line", kind: "said", text: "x" })).status).toBe(403);
    expect((await call("scribe", { op: "session" })).status).toBe(403);

    await call("scribe", { op: "stop" });
    expect(JSON.parse((await call("room", { op: "line", kind: "heard", text: "late", visit: v })).body)).toEqual({ kept: false });
    expect(JSON.parse((await call("scribe", { op: "state", since: 0 })).body).lines).toHaveLength(2);
    c.advance(EXAM_ROOM_KEEP_MS + 1);
    expect(JSON.parse((await call("scribe", { op: "state", since: 0 })).body).lines).toEqual([]);
  });

  it("a new visit starts with an empty page", () => {
    const store = new ExamRoomStore(clock().now);
    store.start("r1");
    store.add("r1", "heard", "uno", store.view("r1", 0).visit);
    store.stop("r1");
    store.start("r1");
    expect(store.view("r1", 0).lines).toEqual([]);
  });

  it("names the visit, so a page clears on a new patient or when the words expire", () => {
    const c = clock();
    const store = new ExamRoomStore(c.now);
    store.start("r1");
    const first = store.view("r1", 0).visit;
    expect(first).toBeGreaterThan(0);
    store.stop("r1");
    store.start("r1");
    const second = store.view("r1", 0).visit;
    expect(second).not.toBe(first);
    store.stop("r1");
    c.advance(EXAM_ROOM_KEEP_MS + 1);
    expect(store.view("r1", 0).visit).toBe(0);
  });

  it("tells the scribe whether the room computer is connected", async () => {
    const c = clock();
    const store = new ExamRoomStore(c.now);
    const call = (role: "room" | "scribe", body: unknown) =>
      examRoomApiPost(ENV, role, role === "room" ? room() : scribe(), body, { store, log: () => {} });
    const scribeSees = async () => JSON.parse((await call("scribe", { op: "state", since: 0 })).body).room;
    expect(await scribeSees()).toBe("absent");
    await call("scribe", { op: "start" });
    await call("room", { op: "state", since: 0, live: 0 });
    expect(await scribeSees()).toBe("waiting");
    const v = store.view("encinitas-1", 0).visit;
    await call("room", { op: "state", since: 0, live: v - 1 });
    expect(await scribeSees()).toBe("waiting");
    await call("room", { op: "state", since: 0, live: v });
    expect(await scribeSees()).toBe("live");
    // A new visit isn't live until the room connects again.
    await call("scribe", { op: "stop" });
    await call("scribe", { op: "start" });
    expect(await scribeSees()).toBe("waiting");
    await call("room", { op: "state", since: 0, live: v });
    expect(await scribeSees()).toBe("waiting");
    await call("room", { op: "state", since: 0, live: store.view("encinitas-1", 0).visit });
    expect(await scribeSees()).toBe("live");
    c.advance(EXAM_ROOM_HEARTBEAT_MS + 1);
    expect(await scribeSees()).toBe("absent");
  });

  it("Start names its visit, so an immediate Stop ends it", async () => {
    const store = new ExamRoomStore(clock().now);
    const call = (body: unknown) => examRoomApiPost(ENV, "scribe", scribe(), body, { store, log: () => {} });
    const started = JSON.parse((await call({ op: "start" })).body);
    expect(started.visit).toBeGreaterThan(0);
    expect(JSON.parse((await call({ op: "stop", visit: started.visit })).body)).toMatchObject({ on: false });
  });

  it("a Stop naming an old visit leaves the new one running", () => {
    const store = new ExamRoomStore(clock().now);
    store.start("r1");
    const old = store.view("r1", 0).visit;
    store.stop("r1");
    store.start("r1");
    store.stop("r1", old);
    expect(store.isOn("r1")).toBe(true);
    store.stop("r1", store.view("r1", 0).visit);
    expect(store.isOn("r1")).toBe(false);
  });

  it("no voice key is handed out if the room stopped while it was being made", async () => {
    const store = new ExamRoomStore(clock().now);
    store.start("encinitas-1");
    const r = await examRoomApiPost(ENV, "room", room(), { op: "session" }, {
      store,
      log: () => {},
      mint: async () => {
        store.stop("encinitas-1");
        return { value: "ek_x", expiresAt: 1 };
      },
    });
    expect(r.status).toBe(409);
    expect(r.body).not.toContain("ek_x");
  });

  it("visit ids don't repeat after a restart", () => {
    const c = clock();
    const before = new ExamRoomStore(c.now);
    before.start("r1");
    const old = before.view("r1", 0).visit;
    c.advance(1);
    const after = new ExamRoomStore(c.now);
    after.start("r1");
    expect(after.view("r1", 0).visit).not.toBe(old);
  });

  it("the room page holds a local Stop and checks the visit before going live", () => {
    const env = { EXAM_ROOM_INTERPRETER_SECRET: "x".repeat(40), OPENAI_API_KEY: "k" };
    const page = examRoomPageGet(env, "room", examRoomToken(env, "room", "r1")!).body;
    expect(page).toContain("if(on&&!held&&!pc)connect()");
    expect(page).toContain("if((pc||connecting)&&live!==visit)disconnect()");
    expect(page).toContain("v!==visit||held");
    expect(page).toContain("s.visit!==heldVisit");
    const scribePage = examRoomPageGet(env, "scribe", examRoomToken(env, "scribe", "r1")!).body;
    expect(scribePage).toContain("children.length>600");
    // Only the server's answer to Stop ends a pending Stop, never a poll.
    expect(scribePage).not.toMatch(/if\(stopping&&[^)]*!s\.on\)stopping=false/);
    expect(page).toContain("t.onended");
    expect(page).toContain('catch{$("micNote").hidden=false;return;}');
    // Stop names no visit (it means "off now") and retries only on no answer.
    for (const html of [page, scribePage]) {
      expect(html).toContain('inOrder({op:"stop"})');
      expect(html).not.toContain('op:"stop",visit');
      expect(html).toContain("const inOrder=");
      expect(html).toContain("else gaveUp()");
      expect(html).toContain("function sendStart(){stopTry++;");
    }
  });

  it("drops a late line from the last visit", () => {
    const store = new ExamRoomStore(clock().now);
    store.start("r1");
    const old = store.view("r1", 0).visit;
    store.stop("r1");
    store.start("r1");
    expect(store.add("r1", "heard", "late", old)).toBe(false);
    expect(store.add("r1", "heard", "now", store.view("r1", 0).visit)).toBe(true);
    expect(store.view("r1", 0).lines.map((l) => l.text)).toEqual(["now"]);
  });

  it("an abandoned visit expires from its cutoff, not from the next request", () => {
    const c = clock();
    const store = new ExamRoomStore(c.now);
    store.start("r1");
    store.add("r1", "heard", "uno", store.view("r1", 0).visit);
    c.advance(EXAM_ROOM_MAX_ON_MS + EXAM_ROOM_KEEP_MS + 1);
    expect(store.view("r1", 0)).toMatchObject({ on: false, visit: 0, lines: [] });
  });

  it("the pages clear on a visit change, keep one poll loop, and hang up without the server", () => {
    const env = { EXAM_ROOM_INTERPRETER_SECRET: "x".repeat(40), OPENAI_API_KEY: "k" };
    const room = examRoomPageGet(env, "room", examRoomToken(env, "room", "r1")!).body;
    expect(room).toContain("STALE_MS");
    expect(room).toContain("AbortSignal.timeout");
    expect(room).toContain("if(!polling){polling=true;tick();}");
    expect(room).not.toMatch(/onclick=\(\)=>post\(\{op:"start"\}\)\.then\(tick\)/);
    const scribe = examRoomPageGet(env, "scribe", examRoomToken(env, "scribe", "r1")!).body;
    expect(scribe).toContain("s.visit!==visit");
    // Both page scripts are valid JavaScript.
    for (const html of [room, scribe]) new Function(html.split("<script>")[1].split("</script>")[0]);
  });

  it("turns itself off after the longest visit, and paces new voice keys", () => {
    const c = clock();
    const store = new ExamRoomStore(c.now);
    store.start("r1");
    expect(store.takeSessionSlot("r1")).toBe(true);
    expect(store.takeSessionSlot("r1")).toBe(false);
    c.advance(EXAM_ROOM_SESSION_GAP_MS);
    expect(store.takeSessionSlot("r1")).toBe(true);
    c.advance(EXAM_ROOM_MAX_ON_MS + 1);
    expect(store.isOn("r1")).toBe(false);
  });

  it("never leaks the voice error, and says so in one line", async () => {
    const store = new ExamRoomStore(clock().now);
    store.start("encinitas-1");
    const lines: string[] = [];
    const r = await examRoomApiPost(ENV, "room", room(), { op: "session" }, {
      store,
      mint: async () => {
        throw new Error("OpenAI client secret 401");
      },
      log: (l) => lines.push(l),
    });
    expect(r.status).toBe(502);
    expect(r.body).not.toMatch(/401|OpenAI/);
    expect(lines.join("\n")).toMatch(/voice session failed/);
  });

  it("logs only the room and what happened, never the words", async () => {
    const store = new ExamRoomStore(clock().now);
    const lines: string[] = [];
    const call = (body: unknown) => examRoomApiPost(ENV, "room", room(), body, { store, log: (l) => lines.push(l) });
    await call({ op: "start" });
    const kept = await call({ op: "line", kind: "heard", text: "Me duele el ojo derecho", visit: store.view("encinitas-1", 0).visit });
    expect(JSON.parse(kept.body)).toEqual({ kept: true });
    expect(lines.join("\n")).not.toMatch(/duele/);
  });
});
