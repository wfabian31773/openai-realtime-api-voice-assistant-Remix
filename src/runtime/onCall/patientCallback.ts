/**
 * "CALL PATIENT": ONE TAP IN THE ON-CALL TEXT CALLS THE PATIENT FROM A CLINIC
 * NUMBER, AND RINGS THE PROVIDER ONLY ONCE THE PATIENT IS ON THE LINE.
 *
 * Wayne asked for a second button beside "Taken" so a provider can return an
 * after-hours call without their own number reaching the patient's caller ID.
 * His order, and the rules this file keeps:
 *
 *   1. The tap takes the patient exactly as "Taken" does (runner.onProviderTap):
 *      the chain closes, other calls still ringing are hung up, and no further
 *      text or call goes to any level.
 *   2. We call the PATIENT first, from ON_CALL_PATIENT_CALLER_ID, with
 *      answering-machine detection.
 *   3. Only when a person answers do they hear a short hold line, and only then
 *      is the provider dialled (from the rotation's own caller ID, the number
 *      their on-call calls already come from). The provider hears a whisper and
 *      presses a key to join, so a provider's voicemail is never connected to
 *      the patient. The patient's caller ID only ever shows the clinic number.
 *   4. A voicemail, no answer, busy or failed call is retried, 3 calls in all,
 *      PATIENT_RETRY_GAP_MS apart. The provider is never rung for those.
 *   5. After the last failed call the patient is texted that we have used our
 *      attempts and can be called back on the clinic number, and the provider
 *      is texted that we could not reach them.
 *   6. A provider who misses the bridge: the patient is told politely that the
 *      doctor will call back, and the provider is texted with the link again.
 *
 * Nothing here is written to a log but ids, counts and Twilio statuses. The
 * two phone numbers are held in memory only, for PATIENT_SESSION_TTL_MS, so a
 * second tap after a provider missed the bridge can start again (the
 * escalation row drops its numbers when it closes). A restart forgets them;
 * the text still carries the callback number, so the provider can always dial.
 *
 * The button is only offered when ON_CALL_PATIENT_CALLER_ID is set: which
 * clinic number a patient sees is Wayne's call.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { preferredCallbackNumber } from "../../services/handoffPolicy";
import { e164 } from "./config";
import { linkPage, type TakePageResponse, type TapResult } from "./providerTakeLink";
import { field, gate } from "./providerCall";
import type { ChainLevel } from "./rotation";
import type { EscalationRow, OnCallMode } from "./store";
import { twimlResponse, xmlEscape, type WebhookRequest, type WebhookResponse } from "../voiceWebhook";

type Env = Record<string, string | undefined>;

export const ON_CALL_CALL_PATIENT_PATH = "/voice/on-call/call-patient";
export const PATIENT_ANSWER_PATH = "/voice/on-call/patient/answer";
export const PATIENT_STATUS_PATH = "/voice/on-call/patient/status";
export const PATIENT_BRIDGE_DONE_PATH = "/voice/on-call/patient/bridged";
export const PROVIDER_WHISPER_PATH = "/voice/on-call/patient/whisper";
export const PROVIDER_WHISPER_ACK_PATH = "/voice/on-call/patient/whisper-ack";

/** Calls to the patient in all, the first one included (Wayne: "retry twice more"). */
export const PATIENT_CALL_ATTEMPTS = 3;
/** The wait between the end of one patient call and the next. */
export const PATIENT_RETRY_GAP_MS = 120_000;
/** How long the patient's phone rings each time. */
export const PATIENT_RING_SECONDS = 30;
/** How long the provider's phone rings once the patient is holding. */
export const PROVIDER_BRIDGE_RING_SECONDS = 30;
/** The longest a bridged call may run. */
export const BRIDGE_CALL_LIMIT_SECONDS = 3600;
/** How long the numbers stay in memory so a second tap can start again. Counted from the first tap. */
export const PATIENT_SESSION_TTL_MS = 2 * 3_600_000;
/**
 * A patient call whose answer or status never comes back is ended as failed
 * this long after it was placed (ring, machine detection and slack), so a lost
 * webhook cannot leave a callback running for good (Codex review).
 */
export const PATIENT_CALL_GUARD_MS = (PATIENT_RING_SECONDS + 150) * 1000;
/** A provider leg that neither presses the whisper key nor ends the bridge by then has missed it. */
export const PROVIDER_BRIDGE_GUARD_MS = (PROVIDER_BRIDGE_RING_SECONDS + 120) * 1000;
/** How long after the patient's call ends a joined bridge waits for its own webhook. */
export const BRIDGE_RECONCILE_MS = 60_000;
/** A bridged call that never reports its end is forgotten after its time limit and slack. */
export const BRIDGE_GUARD_MS = (BRIDGE_CALL_LIMIT_SECONDS + 300) * 1000;

const VOICE = "Polly.Joanna";
const say = (line: string) => `<Say voice="${VOICE}">${xmlEscape(line)}</Say>`;

// ── The link ────────────────────────────────────────────────────────────────

function keyFrom(env: Env): string | null {
  const k = (env.ON_CALL_LINK_SECRET ?? "").trim() || (env.TWILIO_AUTH_TOKEN ?? "").trim();
  return k || null;
}

/** A different label from the Taken link's, so one token can never be used as the other. */
function mac(key: string, escalationId: number, levelIndex: number): string {
  return createHmac("sha256", key).update(`on-call-call-patient:${escalationId}:${levelIndex}`).digest("base64url").slice(0, 22);
}

/** The clinic number patients see, or null when Wayne has not picked one. */
export function patientCallerId(env: Env): string | null {
  const n = e164(env.ON_CALL_PATIENT_CALLER_ID) ?? null;
  // Never the Wayne Operator Line, the same rule as the rotation's caller ID.
  if (n && n === e164(env.OPERATOR_LINE_FROM_NUMBER)) return null;
  return n;
}

export function callPatientToken(env: Env, escalationId: number, levelIndex: number): string | null {
  const key = keyFrom(env);
  return key ? `${escalationId}.${levelIndex}.${mac(key, escalationId, levelIndex)}` : null;
}

/** The link a text carries: null with no key, no host or no clinic number. */
export function callPatientLink(env: Env, host: string | undefined, escalationId: number, levelIndex: number): string | null {
  if (!patientCallerId(env)) return null;
  const token = callPatientToken(env, escalationId, levelIndex);
  return token && host ? `https://${host}${ON_CALL_CALL_PATIENT_PATH}/${token}` : null;
}

export function readCallPatientToken(env: Env, token: string): { escalationId: number; levelIndex: number } | null {
  const key = keyFrom(env);
  const m = /^(\d{1,12})\.(\d{1,2})\.([A-Za-z0-9_-]{22})$/.exec(token ?? "");
  if (!key || !m) return null;
  const escalationId = Number(m[1]);
  const levelIndex = Number(m[2]);
  const want = Buffer.from(mac(key, escalationId, levelIndex));
  const got = Buffer.from(m[3]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return { escalationId, levelIndex };
}

// ── The page ────────────────────────────────────────────────────────────────

export type CallPatientResult =
  | "calling"
  | "already_calling"
  | "already_taken"
  | "closed"
  | "no_number"
  | "not_set_up"
  | "outside_test_list";

const NOT_FOUND = () =>
  linkPage("Link not valid", `<h1>This link is not valid.</h1><p>Use the link in the latest on-call text.</p>`, 404);

/** GET: one button. Opening the link calls nobody (link previews open links on their own). */
export function callPatientPageGet(env: Env, token: string): TakePageResponse {
  if (!readCallPatientToken(env, token)) return NOT_FOUND();
  return linkPage(
    "Call this patient",
    `<h1>Call this patient through the clinic line?</h1>` +
      `<p>We call the patient from the clinic number, so your own number never shows. ` +
      `When the patient answers, we call you and connect you. If they don't answer, we try twice more.</p>` +
      `<p>This also takes the patient: no other provider is paged.</p>` +
      `<form method="post"><button type="submit">Call patient</button></form>`,
  );
}

const RESULT: Record<CallPatientResult, [string, string]> = {
  calling: [
    "Calling the patient",
    "<h1>Calling the patient now.</h1><p>Keep your phone close. When they answer, we call you from the on-call line: press any key to be connected. No other provider will be paged.</p>",
  ],
  already_calling: ["Already calling", "<h1>We are already calling this patient.</h1><p>We will call you when they answer.</p>"],
  already_taken: ["Already taken", "<h1>Another provider already took this patient.</h1><p>You don't need to call. Thank you.</p>"],
  closed: [
    "Request closed",
    "<h1>This request is closed.</h1><p>If you still want to reach the patient, use the callback number in the text.</p>",
  ],
  no_number: [
    "No number to call",
    "<h1>We have no callback number for this patient anymore.</h1><p>Use the number in the text or the ticket. No other provider will be paged.</p>",
  ],
  not_set_up: ["Not available", "<h1>Calling through the clinic line is not set up.</h1><p>Please call the patient from the number in the text.</p>"],
  outside_test_list: [
    "Test mode",
    "<h1>Test mode: this number is not on the test list.</h1><p>Nobody was called.</p>",
  ],
};

export async function callPatientPagePost(
  env: Env,
  token: string,
  onCallPatient: ((escalationId: number, levelIndex: number) => Promise<CallPatientResult>) | undefined,
  log: (line: string) => void = (l) => console.log(l),
): Promise<TakePageResponse> {
  const named = readCallPatientToken(env, token);
  if (!named) return NOT_FOUND();
  if (!onCallPatient) return linkPage(...RESULT.not_set_up);
  try {
    return linkPage(...RESULT[await onCallPatient(named.escalationId, named.levelIndex)]);
  } catch (e) {
    log(`[ON-CALL] call-patient link for escalation ${named.escalationId} failed: ${(e as Error)?.message ?? e}`);
    return linkPage(
      "Try again",
      `<h1>We could not start the call.</h1><p>Please tap again in a moment, or call the patient from the number in the text.</p>`,
      503,
    );
  }
}

// ── The calls ───────────────────────────────────────────────────────────────

/** The lines the patient and provider hear. Exported so tests pin them. */
export const PATIENT_HOLD_LINE = (who: string) =>
  `Hello, this is Azul Vision returning your call. Please hold while we connect you with ${who}.`;
export const PATIENT_PROVIDER_MISSED_LINE =
  "We're sorry, the doctor could not join the call just now. The doctor will call you back shortly. Thank you, goodbye.";
export const PATIENT_UNKNOWN_SESSION_LINE =
  "This is Azul Vision returning your call. We're sorry, we could not connect you just now. The on-call doctor has your number. Goodbye.";
export const PROVIDER_WHISPER_LINE =
  "Azul Vision on-call. Your urgent patient answered and is holding. Press any key to be connected.";
export const PROVIDER_WHISPER_MISSED_LINE = "No key was pressed, so you were not connected. Goodbye.";

export function patientExhaustedSms(clinicNumber: string, callsThatRang = PATIENT_CALL_ATTEMPTS): string {
  const times = callsThatRang === 1 ? "once" : callsThatRang === 2 ? "twice" : `${callsThatRang} times`;
  return (
    `Azul Vision: We tried to call you back ${times} about your after-hours call and could not reach you. ` +
    `If you still need help, please call us back at ${prettyPhone(clinicNumber)}.`
  );
}
export function providerExhaustedSms(mode: OnCallMode, patientTexted = true, failedOnOurSide = 0): string {
  const t =
    `ON-CALL UPDATE: we called the patient ${PATIENT_CALL_ATTEMPTS} times from the clinic line and could not reach them ` +
    (failedOnOurSide > 0
      ? `(${failedOnOurSide} of the calls failed on our side, so please also try them yourself from the number in the first text). `
      : `(no answer or voicemail). `) +
    (patientTexted
      ? `We sent them a text asking them to call back if they still need help.`
      : `Our text to the patient FAILED, so they have not heard from us. Please try them again from the number in the first text.`);
  return mode === "test" ? `[TEST MODE] ${t}` : t;
}
export function providerMissedSms(mode: OnCallMode, link: string | null): string {
  const t =
    `ON-CALL UPDATE: the patient answered but we could not connect you (the bridge did not complete or they hung up while holding).` +
    (link ? ` Tap to have us call them again: ${link}` : ` Please call them back from the number in the first text.`);
  return mode === "test" ? `[TEST MODE] ${t}` : t;
}

export function providerNotPlacedSms(mode: OnCallMode): string {
  const t =
    `ON-CALL UPDATE: our phone system could not get any call through to the patient. ` +
    `Please call them back yourself from the number in the first text.`;
  return mode === "test" ? `[TEST MODE] ${t}` : t;
}

export function providerUnconfirmedSms(mode: OnCallMode, link: string | null): string {
  const t =
    `ON-CALL UPDATE: we could not confirm you were connected to the patient.` +
    (link ? ` If you did not speak with them, tap to have us call them again: ${link}` : ` If you did not speak with them, please call them back from the number in the first text.`);
  return mode === "test" ? `[TEST MODE] ${t}` : t;
}

function prettyPhone(p: string): string {
  const d = p.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p;
}

/** Twilio's AnsweredBy: a person, or nothing it could tell. A machine or fax is not. */
export function answeredByAPerson(answeredBy: string): boolean {
  const a = answeredBy.trim().toLowerCase();
  // Twilio answers "unknown" when it could not tell in time, most often a
  // person who said nothing yet. They get the hold line; the provider's
  // whisper still has to be answered with a key before anyone is connected.
  return a === "" || a === "human" || a === "unknown";
}

export type PatientCallOutcome = "connected" | "unconfirmed" | "provider_missed" | "voicemail" | "no_answer" | "busy" | "failed";

interface Attempt {
  n: number;
  callSid: string | null;
  answeredBy: string | null;
  /** A person answered and was sent to the bridge. */
  human: boolean;
  /** The provider pressed the whisper's key. */
  providerJoined: boolean;
  outcome: PatientCallOutcome | null;
}

interface Session {
  id: string;
  escalationId: number;
  levelIndex: number;
  mode: OnCallMode;
  callSid: string;
  patientPhone: string;
  providerPhone: string;
  providerName: string | null;
  attempts: Attempt[];
  state: "calling" | "waiting" | "bridging" | "done";
  timer: ReturnType<typeof setTimeout> | null;
  /** The first tap: a repeat tap keeps it, so the link cannot extend the window (Codex review). */
  createdAt: number;
  /** When the callback last moved; a session idle past BRIDGE_GUARD_MS is stale. */
  lastMoveAt: number;
}

export interface PatientCallbackDeps {
  env: Env;
  host: string;
  /** What the patient sees: ON_CALL_PATIENT_CALLER_ID. */
  clinicNumber: string;
  /** What the provider sees: the rotation's own caller ID. */
  providerCallerId: string;
  rotationMode: OnCallMode | "off";
  testPhones: readonly string[];
  getEscalation(id: number): Promise<EscalationRow | null>;
  /** Takes the patient as the Taken button does. */
  take(escalationId: number, levelIndex: number): Promise<TapResult>;
  placeCall(input: {
    to: string;
    from: string;
    url: string;
    statusCallback: string;
    timeout: number;
    timeLimit: number;
    machineDetection: "Enable";
  }): Promise<{ sid: string }>;
  sendSms(input: { to: string; from: string; body: string }): Promise<{ sid: string }>;
  /** PHI-free fact for on_call_call_events. Optional. */
  logEvent?(e: { callSid: string; escalationId: number; eventType: string; detail: Record<string, unknown> }): Promise<void>;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
  log?: (line: string) => void;
}

export interface PatientCallback {
  onCallPatient(escalationId: number, levelIndex: number): Promise<CallPatientResult>;
  answer(req: WebhookRequest): Promise<WebhookResponse>;
  status(req: WebhookRequest): Promise<WebhookResponse>;
  bridgeDone(req: WebhookRequest): Promise<WebhookResponse>;
  whisper(req: WebhookRequest): Promise<WebhookResponse>;
  whisperAck(req: WebhookRequest): Promise<WebhookResponse>;
  /** For tests and health: how many callbacks are still running. */
  active(): number;
  /** Cancel every pending retry and end every callback (a re-mount or shutdown). */
  stop(): void;
}

function query(originalUrl: string): URLSearchParams {
  const q = originalUrl.indexOf("?");
  return new URLSearchParams(q < 0 ? "" : originalUrl.slice(q + 1));
}

/**
 * A Twilio error as its code and HTTP status only: Twilio's messages quote
 * the phone number, which must not reach the log (Codex review).
 */
export function errorCode(err: unknown): string {
  const e = (err ?? {}) as { code?: unknown; status?: unknown };
  const parts = [e.code !== undefined ? `code ${String(e.code)}` : "", e.status !== undefined ? `status ${String(e.status)}` : ""].filter(Boolean);
  return parts.length ? parts.join(", ") : "no error code";
}

const isPhone = (p: unknown): p is string => typeof p === "string" && /^\+\d{10,15}$/.test(p);

export function createPatientCallback(deps: PatientCallbackDeps): PatientCallback {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((l: string) => console.log(l));
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t));
  const sessions = new Map<string, Session>();
  let stopped = false;
  const byEscalation = new Map<number, string>();

  const url = (path: string, s: Session, n: number) => `https://${deps.host}${path}?s=${s.id}&n=${n}`;
  const okEmpty: WebhookResponse = { status: 200, contentType: "text/plain", body: "" };

  function prune() {
    const t = now();
    for (const [id, s] of sessions) {
      // Done and past the window, or still "running" past anything a real call
      // could take (every webhook lost): either way the numbers are dropped.
      const stale = s.createdAt < t - PATIENT_SESSION_TTL_MS && (s.state === "done" || s.lastMoveAt < t - BRIDGE_GUARD_MS);
      if (stale) {
        if (s.timer) clearTimer(s.timer);
        sessions.delete(id);
        if (byEscalation.get(s.escalationId) === id) byEscalation.delete(s.escalationId);
      }
    }
  }

  function find(req: WebhookRequest): { s: Session; a: Attempt } | null {
    const p = query(req.originalUrl);
    const s = sessions.get(p.get("s") ?? "");
    const n = Number(p.get("n"));
    const a = s?.attempts.find((x) => x.n === n);
    return s && a ? { s, a } : null;
  }

  async function event(s: Session, eventType: string, detail: Record<string, unknown>) {
    try {
      await deps.logEvent?.({ callSid: s.callSid, escalationId: s.escalationId, eventType, detail });
    } catch {
      /* best effort: the log line below is the record */
    }
  }

  async function sms(s: Session, to: string, from: string, body: string, what: string): Promise<boolean> {
    try {
      const sent = await deps.sendSms({ to, from, body });
      log(`[ON-CALL] escalation ${s.escalationId}: ${what} text sent (${sent.sid})`);
      return true;
    } catch (err) {
      log(`[ON-CALL] escalation ${s.escalationId}: ${what} text failed: ${errorCode(err)}`);
      return false;
    }
  }

  async function dial(s: Session) {
    if (stopped || s.state === "done") return;
    const n = s.attempts.length + 1;
    const a: Attempt = { n, callSid: null, answeredBy: null, human: false, providerJoined: false, outcome: null };
    s.attempts.push(a);
    s.state = "calling";
    try {
      const call = await deps.placeCall({
        to: s.patientPhone,
        from: deps.clinicNumber,
        url: url(PATIENT_ANSWER_PATH, s, n),
        statusCallback: url(PATIENT_STATUS_PATH, s, n),
        timeout: PATIENT_RING_SECONDS,
        timeLimit: BRIDGE_CALL_LIMIT_SECONDS,
        machineDetection: "Enable",
      });
      a.callSid = call.sid;
      s.lastMoveAt = now();
      // The stall guard: no answer webhook and no status by then ends it failed.
      // ended() ignores it once the call has an outcome or a person answered.
      setTimer(() => {
        if (!a.outcome && !a.human) {
          log(`[ON-CALL] escalation ${s.escalationId}: patient call ${n} never reported back; treated as failed`);
          void ended(s, a, "failed").catch(() => undefined);
        }
      }, PATIENT_CALL_GUARD_MS);
      log(`[ON-CALL] escalation ${s.escalationId}: patient call ${n} of ${PATIENT_CALL_ATTEMPTS} placed (${call.sid})`);
      void event(s, "patient_call_placed", { attempt: n, patientCallSid: call.sid });
    } catch (err) {
      log(`[ON-CALL] escalation ${s.escalationId}: patient call ${n} could not be placed: ${errorCode(err)}`);
      await ended(s, a, "failed");
    }
  }

  /** One patient call is over without a person reaching the provider: retry, or stop and text. */
  async function ended(s: Session, a: Attempt, outcome: PatientCallOutcome) {
    if (a.outcome || stopped) return; // a late or duplicate webhook, or a stopped engine, moves nothing
    a.outcome = outcome;
    s.lastMoveAt = now();
    void event(s, "patient_call_ended", { attempt: a.n, outcome, answeredBy: a.answeredBy });
    log(`[ON-CALL] escalation ${s.escalationId}: patient call ${a.n} ended ${outcome}`);
    // Stopped while the event was written: send nothing more (Codex review).
    if (stopped) return;
    if (outcome === "connected") {
      s.state = "done";
      return;
    }
    if (outcome === "unconfirmed") {
      s.state = "done";
      await sms(s, s.providerPhone, deps.providerCallerId, providerUnconfirmedSms(s.mode, linkForSession(s)), "provider-unconfirmed");
      return;
    }
    if (outcome === "provider_missed") {
      s.state = "done";
      await sms(s, s.providerPhone, deps.providerCallerId, providerMissedSms(s.mode, linkForSession(s)), "provider-missed");
      return;
    }
    if (s.attempts.length < PATIENT_CALL_ATTEMPTS) {
      s.state = "waiting";
      s.timer = setTimer(() => {
        s.timer = null;
        void dial(s).catch((err) => log(`[ON-CALL] escalation ${s.escalationId}: retry failed: ${errorCode(err)}`));
      }, PATIENT_RETRY_GAP_MS);
      return;
    }
    s.state = "done";
    void event(s, "patient_callback_exhausted", { attempts: s.attempts.length });
    if (stopped) return;
    // Judged by how each call ended, not by whether Twilio created it: a call
    // that "failed" (refused, or never reached the phone) is our failure, not
    // the patient not answering (Codex review).
    const failed = s.attempts.filter((x) => x.outcome === "failed").length;
    if (failed === s.attempts.length) {
      // No call reached the patient's phone: they are not told we tried, and
      // the provider is told to call them.
      await sms(s, s.providerPhone, deps.providerCallerId, providerNotPlacedSms(s.mode), "provider calls-not-placed");
      return;
    }
    const patientTexted = await sms(s, s.patientPhone, deps.clinicNumber, patientExhaustedSms(deps.clinicNumber, s.attempts.length - failed), "patient attempts-exhausted");
    if (stopped) return;
    // Codex P1: a provider is never told the patient was texted when that text failed.
    await sms(s, s.providerPhone, deps.providerCallerId, providerExhaustedSms(s.mode, patientTexted, failed), "provider attempts-exhausted");
  }

  function linkForSession(s: Session): string | null {
    // Past the window a tap could no longer call anyone, so no link (Codex review).
    if (now() - s.createdAt >= PATIENT_SESSION_TTL_MS) return null;
    const token = callPatientToken(deps.env, s.escalationId, s.levelIndex);
    return token ? `https://${deps.host}${ON_CALL_CALL_PATIENT_PATH}/${token}` : null;
  }

  const outsideTestList = (mode: OnCallMode, phones: string[]) =>
    (mode === "test" || deps.rotationMode === "test") && phones.some((p) => !deps.testPhones.includes(p));

  function start(
    base: Omit<Session, "id" | "attempts" | "state" | "timer" | "createdAt" | "lastMoveAt">,
    createdAt = now(),
  ): CallPatientResult {
    const s: Session = {
      ...base,
      id: randomBytes(16).toString("base64url"),
      attempts: [],
      state: "calling",
      timer: null,
      createdAt,
      lastMoveAt: now(),
    };
    sessions.set(s.id, s);
    byEscalation.set(s.escalationId, s.id);
    // The numbers are dropped on time even if nobody taps again (Codex review).
    setTimer(() => prune(), Math.max(0, createdAt + PATIENT_SESSION_TTL_MS - now()) + 1000);
    setTimer(() => prune(), Math.max(0, createdAt + PATIENT_SESSION_TTL_MS - now()) + BRIDGE_GUARD_MS + 1000);
    void dial(s).catch((err) => log(`[ON-CALL] escalation ${s.escalationId}: first patient call failed: ${errorCode(err)}`));
    return "calling";
  }

  return {
    async onCallPatient(escalationId, levelIndex) {
      if (stopped) return "not_set_up";
      prune();
      // A callback already started for this escalation: still running, or over
      // and started again from the numbers kept in memory (a provider who
      // missed the bridge taps the link again).
      const prior = sessions.get(byEscalation.get(escalationId) ?? "");
      if (prior) {
        // Another level's provider is never told we will call them (Codex review).
        if (prior.levelIndex !== levelIndex) return "already_taken";
        if (prior.state !== "done") return "already_calling";
        const { id: _i, attempts: _a, state: _s, timer: _t, createdAt, lastMoveAt: _m, ...again } = prior;
        sessions.delete(prior.id);
        log(`[ON-CALL] escalation ${escalationId}: the provider asked us to call the patient again`);
        return start(again, createdAt);
      }

      const e = await deps.getEscalation(escalationId);
      if (!e) return "closed";
      const level: ChainLevel | undefined = e.plan.levels[levelIndex];
      if (!level || levelIndex > e.levelIndex) return "closed";
      if (e.status !== "active") {
        // The row drops its numbers when it closes, so a patient taken some
        // other way (Taken, a key press) cannot be dialled from here.
        // Whose it is comes from the row (the runner answers that without
        // writing anything): only the provider who has it is told to use the
        // text's number; any other is told it is taken (Codex review).
        if (e.status !== "accepted") return "closed";
        return (await deps.take(escalationId, levelIndex)) === "already_yours" ? "no_number" : "already_taken";
      }
      // Read before the take: closing the row clears its numbers.
      const patientPhone = preferredCallbackNumber({ collected: e.details?.callbackNumber, callerId: e.callerNumber }) ?? null;
      const providerPhone = level.phone;
      if (!isPhone(patientPhone) || !isPhone(providerPhone)) {
        // Nothing to dial: still take the patient, so the chain stops paging,
        // and tell the provider to use the text's number.
        const t = await deps.take(escalationId, levelIndex);
        return t === "taken" || t === "already_yours" ? "no_number" : t === "already_taken" ? "already_taken" : "closed";
      }
      if (outsideTestList(e.mode, [patientPhone, providerPhone])) return "outside_test_list";

      const t = await deps.take(escalationId, levelIndex);
      if (t === "already_taken") return "already_taken";
      if (t === "closed") return "closed";
      // Stopped while the take was written: the patient is this provider's, but
      // nobody will call them, so say so (Codex review).
      if (stopped) return "no_number";
      // Two taps in the same instant: only one starts the calls.
      if (byEscalation.has(escalationId)) return "already_calling";
      log(`[ON-CALL] escalation ${escalationId}: level ${levelIndex} tapped Call patient; the chain is closed and the patient is being called`);
      return start({
        escalationId,
        levelIndex,
        mode: e.mode,
        callSid: e.callSid,
        patientPhone,
        providerPhone,
        providerName: level.name ?? null,
      });
    },

    async answer(req) {
      const refused = gate(req, deps.env);
      if (refused) return refused;
      const found = find(req);
      if (!found) return twimlResponse(200, `${say(PATIENT_UNKNOWN_SESSION_LINE)}<Hangup/>`);
      const { s, a } = found;
      // An attempt already ended (the stall guard, a status) or superseded by a
      // later one never rings the provider (Codex review).
      if (a.outcome || a !== s.attempts[s.attempts.length - 1] || s.state === "done") {
        return twimlResponse(200, `${say(PATIENT_UNKNOWN_SESSION_LINE)}<Hangup/>`);
      }
      a.answeredBy = field(req.body as Record<string, unknown>, "AnsweredBy").trim().toLowerCase() || null;
      if (!answeredByAPerson(a.answeredBy ?? "")) {
        // A voicemail or fax: nothing is said, so nothing about the call is
        // left on a recording, and the status callback retries.
        return twimlResponse(200, "<Hangup/>");
      }
      a.human = true;
      s.state = "bridging";
      s.lastMoveAt = now();
      // The bridge guard: if neither the whisper key nor the bridge's end ever
      // comes back, the provider missed it (and is texted), or a joined call is
      // settled once its time limit has passed (Codex review).
      setTimer(() => {
        if (!a.outcome && !a.providerJoined) {
          log(`[ON-CALL] escalation ${s.escalationId}: the bridge for patient call ${a.n} never reported back; treated as missed`);
          s.state = "done";
      void ended(s, a, "provider_missed").catch(() => undefined);
        }
      }, PROVIDER_BRIDGE_GUARD_MS);
      setTimer(() => {
        // Twilio never said the calls were joined: the provider is asked to
        // check, not told it worked (Codex review).
        if (!a.outcome) void ended(s, a, "unconfirmed").catch(() => undefined);
      }, BRIDGE_GUARD_MS);
      const who = s.providerName ? s.providerName : "the on-call doctor";
      const dial =
        `<Dial callerId="${xmlEscape(deps.providerCallerId)}" timeout="${PROVIDER_BRIDGE_RING_SECONDS}" ` +
        `timeLimit="${BRIDGE_CALL_LIMIT_SECONDS}" action="${xmlEscape(url(PATIENT_BRIDGE_DONE_PATH, s, a.n))}" method="POST">` +
        `<Number url="${xmlEscape(url(PROVIDER_WHISPER_PATH, s, a.n))}" method="POST">${xmlEscape(s.providerPhone)}</Number></Dial>`;
      // Best effort, never awaited: the TwiML must not wait on the database (Codex review).
      void event(s, "patient_answered", { attempt: a.n, answeredBy: a.answeredBy });
      return twimlResponse(200, `${say(PATIENT_HOLD_LINE(who))}${dial}`);
    },

    async whisper(req) {
      const refused = gate(req, deps.env);
      if (refused) return refused;
      const found = find(req);
      if (!found) return twimlResponse(200, "<Hangup/>");
      const { s, a } = found;
      const gather =
        `<Gather input="dtmf" numDigits="1" finishOnKey="" timeout="8" action="${xmlEscape(url(PROVIDER_WHISPER_ACK_PATH, s, a.n))}" method="POST">` +
        `${say(PROVIDER_WHISPER_LINE)}${say(PROVIDER_WHISPER_LINE)}</Gather>`;
      return twimlResponse(200, `${gather}${say(PROVIDER_WHISPER_MISSED_LINE)}<Hangup/>`);
    },

    async whisperAck(req) {
      const refused = gate(req, deps.env);
      if (refused) return refused;
      const found = find(req);
      const digits = field(req.body as Record<string, unknown>, "Digits").trim();
      if (!found || !digits) return twimlResponse(200, `${say(PROVIDER_WHISPER_MISSED_LINE)}<Hangup/>`);
      found.a.providerJoined = true;
      void event(found.s, "provider_joined", { attempt: found.a.n });
      // An empty reply ends the whisper and Twilio joins the two calls at once.
      return twimlResponse(200, "");
    },

    async bridgeDone(req) {
      const refused = gate(req, deps.env);
      if (refused) return refused;
      const found = find(req);
      if (!found) return twimlResponse(200, "<Hangup/>");
      const { s, a } = found;
      const dialStatus = field(req.body as Record<string, unknown>, "DialCallStatus").trim().toLowerCase();
      const bridged = field(req.body as Record<string, unknown>, "DialBridged").trim().toLowerCase();
      // Connected only when Twilio says the two calls were joined: a key
      // press followed by a hang-up before the join is a missed bridge
      // (Codex review). Twilio's DialBridged says so; without it, completed.
      if (a.providerJoined && (bridged ? bridged === "true" : dialStatus === "completed")) {
        await ended(s, a, "connected");
        return twimlResponse(200, "<Hangup/>");
      }
      log(`[ON-CALL] escalation ${s.escalationId}: the provider did not join the bridge (${dialStatus || "no status"})`);
      // The patient's goodbye is answered at once; the texts go after (Codex review).
      void ended(s, a, "provider_missed").catch(() => undefined);
      return twimlResponse(200, `${say(PATIENT_PROVIDER_MISSED_LINE)}<Hangup/>`);
    },

    async status(req) {
      const refused = gate(req, deps.env);
      if (refused) return refused;
      const found = find(req);
      if (!found) return okEmpty;
      const { s, a } = found;
      const status = field(req.body as Record<string, unknown>, "CallStatus").trim().toLowerCase();
      const by = field(req.body as Record<string, unknown>, "AnsweredBy").trim().toLowerCase();
      if (by && !a.answeredBy) a.answeredBy = by;
      if (!["completed", "no-answer", "busy", "failed", "canceled"].includes(status)) return okEmpty;
      if (a.outcome) return okEmpty;
      if (a.human) {
        // A person answered: the bridge's own webhook settles it. A patient who
        // hung up while holding, before the provider joined, lands here.
        // Only the bridge's own webhook can say the calls were joined. A
        // provider who pressed the key is left to it (or to the bridge guard),
        // since this status can arrive first (Codex review).
        if (a.providerJoined) {
          // Twilio can skip the Dial action when the patient hangs up: settle
          // it shortly after instead of waiting an hour, as unconfirmed, so the
          // provider is asked to check (Codex review).
          setTimer(() => {
            if (!a.outcome) void ended(s, a, "unconfirmed").catch(() => undefined);
          }, BRIDGE_RECONCILE_MS);
          return okEmpty;
        }
        // Acknowledged at once; the texts go after (Codex review).
        void ended(s, a, "provider_missed").catch(() => undefined);
        return okEmpty;
      }
      const outcome: PatientCallOutcome =
        status === "completed" ? "voicemail" : status === "no-answer" ? "no_answer" : status === "busy" ? "busy" : "failed";
      void ended(s, a, outcome).catch(() => undefined);
      return okEmpty;
    },

    stop() {
      stopped = true;
      for (const s of sessions.values()) {
        if (s.timer) clearTimer(s.timer);
        s.timer = null;
        s.state = "done";
      }
    },

    active() {
      let n = 0;
      for (const s of sessions.values()) if (s.state !== "done") n++;
      return n;
    },
  };
}

/** For the text: the line that carries the link. Never cut. */
export function callPatientLine(link: string): string {
  return `Call patient from clinic line? Tap: ${link}`;
}

