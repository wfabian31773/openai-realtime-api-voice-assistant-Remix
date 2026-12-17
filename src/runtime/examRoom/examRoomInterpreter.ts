/**
 * THE EXAM ROOM INTERPRETER (Wayne, 2026-12-17).
 *
 * Providers see non-English patients in the exam room with a virtual scribe
 * (Philippines) listening on a Teams meeting from the room's Windows computer
 * or an iPad. Neither the doctor nor the scribe speaks the patient's language,
 * and OCS is the only Spanish team. Wayne: the doctor does nothing, the scribe
 * at most one click, any language, no Microsoft licences.
 *
 * HOW. The room computer keeps one browser tab open: the room page. It talks
 * straight to the OpenAI realtime voice over WebRTC with the room's own
 * microphone and speaker, using a short-lived key this server mints, and with
 * the same interpreter instructions as the on-call line
 * (onCall/interpreter.ts, setting "exam_room"). The scribe's page turns a room
 * on and off and shows what was heard and said; the scribe also hears the
 * English through the Teams meeting they are already on. A person (OCS) is
 * brought into that Teams meeting the usual way; the interpreter keeps going.
 *
 * WHY NOT TEAMS ITSELF. A Teams account our code can answer needs a Teams
 * Phone service number and Teams Phone licences (Teams Phone extensibility),
 * and Azure Call Automation cannot join a Teams meeting with live audio.
 *
 * ACCESS. Each room has two links, one for the room and one for the scribe.
 * A link carries the room name and an HMAC of it under
 * EXAM_ROOM_INTERPRETER_SECRET, so the link is the credential (like the
 * on-call "Taken" link). Print them with `npx tsx scripts/interpreter-links.ts`.
 *
 * THE WORDS. What was heard and said is kept in this process's memory only,
 * for the scribe's page, and dropped EXAM_ROOM_KEEP_MS after the room is
 * turned off. Nothing is written to a database or a log (only room names and
 * counts are logged).
 *
 * Off unless EXAM_ROOM_INTERPRETER_SECRET (32+ characters) and OPENAI_API_KEY
 * are set.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { interpreterInstructions } from "../onCall/interpreter";
import { roomPageHtml, scribePageHtml } from "./examRoomPages";

export const EXAM_ROOM_PATH = "/voice/interpreter";
export type ExamRoomRole = "room" | "scribe";

/** The longest a room stays on without being turned on again. */
export const EXAM_ROOM_MAX_ON_MS = 2 * 60 * 60_000;
/** The room page polls every 1.5 s; silent this long, it counts as closed. */
export const EXAM_ROOM_HEARTBEAT_MS = 6_000;
/** How long the words stay for the scribe after the room is turned off. */
export const EXAM_ROOM_KEEP_MS = 15 * 60_000;
/** The most lines a room keeps; older ones drop first. */
export const EXAM_ROOM_MAX_LINES = 600;
/** The longest one line may be. */
export const EXAM_ROOM_MAX_LINE = 2_000;
/** A room may ask for a new voice key at most this often. */
export const EXAM_ROOM_SESSION_GAP_MS = 10_000;

export const DEFAULT_EXAM_ROOM_MODEL = "gpt-realtime";
export const DEFAULT_EXAM_ROOM_VOICE = "marin";

export interface ExamRoomResponse {
  status: number;
  contentType: string;
  body: string;
}

const ROOM_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The signing secret, or null when the exam room interpreter is off. */
export function examRoomSecret(env: Record<string, string | undefined>): string | null {
  const s = (env.EXAM_ROOM_INTERPRETER_SECRET ?? "").trim();
  return s.length >= 32 ? s : null;
}

export function examRoomEnabled(env: Record<string, string | undefined>): boolean {
  return examRoomSecret(env) !== null && !!(env.OPENAI_API_KEY ?? "").trim();
}

function sign(secret: string, role: ExamRoomRole, room: string): string {
  return createHmac("sha256", secret).update(`exam-room:${role}:${room}`).digest("base64url");
}

/** The token in a room's link for one role, or null for a bad room name or no secret. */
export function examRoomToken(env: Record<string, string | undefined>, role: ExamRoomRole, room: string): string | null {
  const secret = examRoomSecret(env);
  if (!secret || !ROOM_NAME.test(room)) return null;
  return `${room}.${sign(secret, role, room)}`;
}

/** The room a token opens for that role, or null. */
export function examRoomFromToken(env: Record<string, string | undefined>, role: ExamRoomRole, token: string): string | null {
  const secret = examRoomSecret(env);
  if (!secret) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const room = token.slice(0, dot);
  if (!ROOM_NAME.test(room)) return null;
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(sign(secret, role, room));
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  return room;
}

export interface ExamRoomLine {
  seq: number;
  kind: "heard" | "said";
  text: string;
  at: number;
}

interface RoomState {
  on: boolean;
  onAt: number;
  offAt: number;
  seq: number;
  /** The visit whose words are held; 0 when none are. Unique per process. */
  visit: number;
  lines: ExamRoomLine[];
  lastSessionAt: number;
  /** When the room page last polled, and whether its audio was connected. */
  roomSeenAt: number;
  roomLive: boolean;
}

/** One per process, like the on-call interpreter desk. */
export class ExamRoomStore {
  private rooms = new Map<string, RoomState>();
  private visits = 0;
  constructor(private readonly now: () => number = () => Date.now()) {}

  private get(room: string): RoomState {
    this.prune();
    let r = this.rooms.get(room);
    if (!r) {
      r = { on: false, onAt: 0, offAt: 0, seq: 0, visit: 0, lines: [], lastSessionAt: 0, roomSeenAt: 0, roomLive: false };
      this.rooms.set(room, r);
    }
    return r;
  }

  start(room: string): void {
    const r = this.get(room);
    if (!r.on) {
      // A new visit starts with an empty page.
      r.lines = [];
      r.onAt = this.now();
      // Clock-based, so ids don't repeat after a restart (a page left open
      // across one must never take a new patient's visit for the last one's).
      this.visits = Math.max(this.visits + 1, this.now());
      r.visit = this.visits;
      r.roomLive = false;
    }
    r.on = true;
  }

  /** Stops the room; with `visit`, only if that visit is still the current one. */
  stop(room: string, visit?: number): void {
    const r = this.get(room);
    if (visit !== undefined && visit !== r.visit) return;
    if (r.on) r.offAt = this.now();
    r.on = false;
  }

  isOn(room: string): boolean {
    return this.get(room).on;
  }

  /** Keeps a line only for the visit it was heard in, so a late line is dropped. */
  add(room: string, kind: "heard" | "said", text: string, visit: number): boolean {
    const r = this.get(room);
    const t = text.trim().slice(0, EXAM_ROOM_MAX_LINE);
    if (!r.on || !t || visit !== r.visit) return false;
    r.seq += 1;
    r.lines.push({ seq: r.seq, kind, text: t, at: this.now() });
    if (r.lines.length > EXAM_ROOM_MAX_LINES) r.lines.splice(0, r.lines.length - EXAM_ROOM_MAX_LINES);
    return true;
  }

  /**
   * `visit` changes when a new visit starts and drops to 0 when the words
   * expire, so a page showing another visit's words clears them.
   */
  view(room: string, since: number): { on: boolean; visit: number; seq: number; lines: ExamRoomLine[] } {
    const r = this.get(room);
    return { on: r.on, visit: r.visit, seq: r.seq, lines: r.lines.filter((l) => l.seq > since) };
  }

  /** The room page's heartbeat, sent with each of its polls. */
  roomHeartbeat(room: string, liveVisit: number): void {
    const r = this.get(room);
    r.roomSeenAt = this.now();
    // Live only for the current visit: an old patient's connection doesn't count.
    r.roomLive = r.on && liveVisit > 0 && liveVisit === r.visit;
  }

  /** What the scribe sees of the room page: connected, open but not connected, or not open. */
  roomStatus(room: string): "live" | "waiting" | "absent" {
    const r = this.get(room);
    if (this.now() - r.roomSeenAt > EXAM_ROOM_HEARTBEAT_MS) return "absent";
    return r.roomLive ? "live" : "waiting";
  }

  /** True when the room may mint a voice key now (and records it). */
  takeSessionSlot(room: string): boolean {
    const r = this.get(room);
    if (!r.on) return false;
    if (this.now() - r.lastSessionAt < EXAM_ROOM_SESSION_GAP_MS) return false;
    r.lastSessionAt = this.now();
    return true;
  }

  /** Runs on every request and on a timer (examRoomStore), so words expire unread. */
  prune(): void {
    const now = this.now();
    for (const [name, r] of this.rooms) {
      if (r.on && now - r.onAt > EXAM_ROOM_MAX_ON_MS) {
        r.on = false;
        // Off from the cutoff, not from whenever it was noticed.
        r.offAt = r.onAt + EXAM_ROOM_MAX_ON_MS;
      }
      if (!r.on && r.visit && now - r.offAt > EXAM_ROOM_KEEP_MS) {
        r.lines = [];
        r.visit = 0;
      }
      const idle = now - Math.max(r.offAt, r.roomSeenAt) > EXAM_ROOM_KEEP_MS;
      if (!r.on && !r.visit && idle) this.rooms.delete(name);
    }
  }
}

export const examRoomStore = new ExamRoomStore();
setInterval(() => examRoomStore.prune(), 60_000).unref();

const json = (status: number, body: unknown): ExamRoomResponse => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});
const NOT_FOUND: ExamRoomResponse = { status: 404, contentType: "text/plain", body: "Not found" };

/** GET EXAM_ROOM_PATH/:role/:token — the room or scribe page. */
export function examRoomPageGet(env: Record<string, string | undefined>, role: string, token: string): ExamRoomResponse {
  if (role !== "room" && role !== "scribe") return NOT_FOUND;
  if (!examRoomEnabled(env)) return NOT_FOUND;
  const room = examRoomFromToken(env, role, token);
  if (!room) return NOT_FOUND;
  const apiPath = `${EXAM_ROOM_PATH}/${role}/${encodeURIComponent(token)}`;
  return {
    status: 200,
    contentType: "text/html",
    body: role === "room" ? roomPageHtml(room, apiPath) : scribePageHtml(room, apiPath),
  };
}

/** Mints a short-lived OpenAI realtime key carrying the interpreter's instructions. */
export type MintVoiceKey = (input: {
  apiKey: string;
  model: string;
  voice: string;
  instructions: string;
}) => Promise<{ value: string; expiresAt: number | null }>;

export const mintOpenAiVoiceKey: MintVoiceKey = async ({ apiKey, model, voice, instructions }) => {
  const res = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      expires_after: { anchor: "created_at", seconds: 120 },
      session: {
        type: "realtime",
        model,
        instructions,
        audio: {
          input: {
            transcription: { model: "gpt-4o-transcribe" },
            turn_detection: { type: "server_vad", silence_duration_ms: 700 },
            noise_reduction: { type: "far_field" },
          },
          output: { voice },
        },
      },
    }),
  });
  if (!res.ok) throw new Error(`OpenAI client secret ${res.status}`);
  const body = (await res.json()) as { value?: string; expires_at?: number };
  if (!body.value) throw new Error("OpenAI client secret missing");
  return { value: body.value, expiresAt: body.expires_at ?? null };
};

function parseBody(raw: unknown): Record<string, unknown> {
  try {
    if (Buffer.isBuffer(raw)) return JSON.parse(raw.toString("utf8") || "{}");
    if (typeof raw === "string") return JSON.parse(raw || "{}");
    if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  return {};
}

/**
 * POST EXAM_ROOM_PATH/:role/:token — the pages' only API. `op`:
 *   state   {since, live?}  both roles: on/off and the lines after `since`;
 *                           the room names the visit its audio is live for, the
 *                           scribe hears back `room`: live | waiting | absent
 *   start / stop            both roles: turn the room's interpreter on or off
 *   line    {kind, text, visit}  room only: what was heard or said in that visit
 *   session                 room only, while on: a short-lived voice key and its visit
 */
export async function examRoomApiPost(
  env: Record<string, string | undefined>,
  role: string,
  token: string,
  rawBody: unknown,
  deps: { store?: ExamRoomStore; mint?: MintVoiceKey; log?: (l: string) => void } = {},
): Promise<ExamRoomResponse> {
  if (role !== "room" && role !== "scribe") return NOT_FOUND;
  if (!examRoomEnabled(env)) return NOT_FOUND;
  const room = examRoomFromToken(env, role, token);
  if (!room) return NOT_FOUND;
  const store = deps.store ?? examRoomStore;
  const log = deps.log ?? ((l: string) => console.log(l));
  const body = parseBody(rawBody);
  const op = String(body.op ?? "");
  switch (op) {
    case "state": {
      const since = Number(body.since);
      if (role === "room") store.roomHeartbeat(room, Number.isInteger(body.live) ? Number(body.live) : 0);
      const view = store.view(room, Number.isFinite(since) ? since : 0);
      return json(200, role === "scribe" ? { ...view, room: store.roomStatus(room) } : view);
    }
    case "start":
      store.start(room);
      log(`[EXAM-ROOM] ${room}: on (${role})`);
      return json(200, { on: true, visit: store.view(room, Infinity).visit });
    case "stop":
      // A retried Stop names its visit, so it can't end the next patient's.
      store.stop(room, Number.isInteger(body.visit) ? Number(body.visit) : undefined);
      log(`[EXAM-ROOM] ${room}: off (${role})`);
      return json(200, { on: store.isOn(room), visit: store.view(room, Infinity).visit });
    case "line": {
      if (role !== "room") return json(403, { error: "room only" });
      const kind = body.kind === "said" ? "said" : body.kind === "heard" ? "heard" : null;
      const visit = Number(body.visit);
      if (!kind || typeof body.text !== "string" || !Number.isInteger(visit)) {
        return json(400, { error: "kind, text and visit" });
      }
      return json(200, { kept: store.add(room, kind, body.text, visit) });
    }
    case "session": {
      if (role !== "room") return json(403, { error: "room only" });
      if (!store.isOn(room)) return json(409, { error: "off" });
      if (!store.takeSessionSlot(room)) return json(429, { error: "too soon" });
      const visitAtMint = store.view(room, Infinity).visit;
      const model = (env.EXAM_ROOM_INTERPRETER_MODEL ?? "").trim() || DEFAULT_EXAM_ROOM_MODEL;
      const voice = (env.EXAM_ROOM_INTERPRETER_VOICE ?? "").trim() || DEFAULT_EXAM_ROOM_VOICE;
      try {
        const key = await (deps.mint ?? mintOpenAiVoiceKey)({
          apiKey: String(env.OPENAI_API_KEY ?? "").trim(),
          model,
          voice,
          instructions: interpreterInstructions("exam_room"),
        });
        log(`[EXAM-ROOM] ${room}: voice session opened`);
        // Stopped, or a new visit, while the key was being made: don't hand it out.
        if (!store.isOn(room) || store.view(room, Infinity).visit !== visitAtMint) return json(409, { error: "off" });
        return json(200, { key: key.value, model, visit: visitAtMint, expiresAt: key.expiresAt });
      } catch (e) {
        log(`[EXAM-ROOM] ${room}: voice session failed: ${(e as Error)?.message ?? "error"}`);
        return json(502, { error: "voice unavailable" });
      }
    }
    default:
      return json(400, { error: "unknown op" });
  }
}
