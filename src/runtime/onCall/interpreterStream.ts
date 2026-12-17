/**
 * The interpreter's media stream: Twilio audio in, the model's interpretation
 * out, and the words kept for the record. Nothing else: no silence prompts, no
 * nudges, no tools (see interpreter.ts for why it is not the caller bridge).
 */
import { parseTwilioInboundFrame } from "../twilioFrames";
import {
  INTERPRETER_MAX_MS,
  INTERPRETER_SLUG,
  interpreterDesk,
  interpreterInstructions,
  interpreterOpening,
  type InterpreterDesk,
  type InterpreterLine,
} from "./interpreter";

/** The part of a model session the interpreter uses. */
export interface InterpreterSession {
  appendAudio(base64Audio: string): void;
  speak(text: string, opts?: { interruptible?: boolean }): void;
  close(): void;
}

export interface InterpreterSessionHandlers {
  onConfigured(): void;
  onAudioDelta(base64Audio: string): void;
  /** What the line heard: the doctor or the patient. */
  onHeard(text: string): void;
  /** What the interpreter said. */
  onSaid(text: string): void;
  onClosed(): void;
}

export type OpenInterpreterSession = (
  handlers: InterpreterSessionHandlers,
  opts?: { language?: string },
) => Promise<InterpreterSession>;

/** The socket surface used: `ws`'s WebSocket satisfies it. */
export interface InterpreterSocket {
  on(event: "message", cb: (data: unknown) => void): unknown;
  on(event: "close", cb: () => void): unknown;
  send(data: string): void;
  close(): void;
}

export interface InterpreterStreamDeps {
  openSession: OpenInterpreterSession;
  deliver: (callerCallSid: string, lines: InterpreterLine[]) => Promise<unknown>;
  desk?: InterpreterDesk;
  maxMs?: number;
  /** How long an unclaimed socket may stay open. */
  claimMs?: number;
  log?: (line: string) => void;
}

/** Up to 10 s of 20 ms frames held while the voice session opens. */
export const INTERPRETER_EARLY_FRAMES = 500;

/** Runs one interpreter socket to its end. */
export function runInterpreterStream(ws: InterpreterSocket, deps: InterpreterStreamDeps): void {
  const log = deps.log ?? ((l: string) => console.log(l));
  const desk = deps.desk ?? interpreterDesk;
  const lines: InterpreterLine[] = [];
  let streamSid: string | null = null;
  let callerCallSid: string | null = null;
  let session: InterpreterSession | null = null;
  // Audio that arrives while the voice session is still opening, kept in
  // order so the first thing the doctor or patient says is not lost.
  const early: string[] = [];
  let ended = false;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let claimTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    claimTimer = null;
    if (!callerCallSid) ws.close();
  }, deps.claimMs ?? 10_000);

  const finish = () => {
    if (ended) return;
    ended = true;
    if (claimTimer) clearTimeout(claimTimer);
    if (maxTimer) clearTimeout(maxTimer);
    try {
      session?.close();
    } catch {
      /* already closed */
    }
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    if (callerCallSid) {
      const sid = callerCallSid;
      log(`[ON-CALL] ${sid}: interpreter left the call (${lines.filter((l) => l.kind === "said").length} interpretations)`);
      void deps.deliver(sid, lines).catch(() => undefined);
    }
  };

  ws.on("close", finish);
  ws.on("message", (data) => {
    if (ended) return;
    const frame = parseTwilioInboundFrame(String(data));
    if (!frame) return;
    if (frame.event === "start") {
      const req = desk.takeToken(frame.start.customParameters?.token ?? "");
      if (!req) {
        log("[ON-CALL] interpreter stream refused: unknown or used token");
        finish();
        return;
      }
      if (claimTimer) clearTimeout(claimTimer);
      claimTimer = null;
      streamSid = frame.start.streamSid;
      callerCallSid = req.callerCallSid;
      maxTimer = setTimeout(finish, deps.maxMs ?? INTERPRETER_MAX_MS);
      const opening = interpreterOpening(req.language);
      deps
        .openSession({
          onConfigured: () => session?.speak(opening, { interruptible: false }),
          onAudioDelta: (payload) => {
            if (!ended && streamSid) ws.send(JSON.stringify({ event: "media", streamSid, media: { payload } }));
          },
          onHeard: (text) => lines.push({ kind: "heard", text }),
          onSaid: (text) => {
            if (text.trim() && text.trim() !== opening) lines.push({ kind: "said", text });
          },
          onClosed: finish,
        }, req.language ? { language: req.language } : undefined)
        .then((s) => {
          session = s;
          if (ended) {
            s.close();
            return;
          }
          for (const payload of early.splice(0)) s.appendAudio(payload);
        })
        .catch((e) => {
          log(`[ON-CALL] ${req.callerCallSid}: interpreter session could not open: ${(e as Error)?.message ?? e}`);
          finish();
        });
      return;
    }
    if (frame.event === "media") {
      if (session) session.appendAudio(frame.media.payload);
      else if (callerCallSid) {
        early.push(frame.media.payload);
        // Bounded: a session that takes this long to open drops its oldest audio.
        if (early.length > INTERPRETER_EARLY_FRAMES) early.shift();
      }
      return;
    }
    if (frame.event === "stop") finish();
  });
}

/** The production session: the same xAI voice the lanes use, with no tools. */
export function grokInterpreterSession(env: Record<string, string | undefined>): OpenInterpreterSession {
  return async (handlers, opts) => {
    const [{ GrokVoiceSession, WebSocketGrokTransport, buildSessionConfig }, { loadGrokRuntimeVoiceConfig }] =
      await Promise.all([import("../grokSession"), import("../config")]);
    const voice = loadGrokRuntimeVoiceConfig(env, INTERPRETER_SLUG);
    const transport = new WebSocketGrokTransport(voice.apiKey, voice.model);
    await transport.connect();
    // No language hint: the line hears both languages.
    const config = buildSessionConfig({ ...voice, languageExplicit: false, language: "en" }, interpreterInstructions("phone", opts?.language), []);
    const session = new GrokVoiceSession(transport, config, {
      onToolCall: () => {},
      onConfigured: handlers.onConfigured,
      onAudioDelta: handlers.onAudioDelta,
      onCallerTranscript: (t) => handlers.onHeard(t),
      onAudioDone: (t) => {
        if (t) handlers.onSaid(t);
      },
      onClosed: handlers.onClosed,
      onError: () => handlers.onClosed(),
    });
    transport.commitBuffered();
    return session;
  };
}
