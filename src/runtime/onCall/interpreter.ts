/**
 * OUR OWN AGENT AS THE LIVE INTERPRETER ON AN ON-CALL TRANSFER.
 *
 * Wayne, 2026-12-12, after Dr. Koudsi asked what to do with Spanish-only
 * callers: "I am not going to hire another service when I am connected to an
 * agent that speaks fluid spanish ... I am looking for an internal solution."
 *
 * When the on-call doctor accepts a caller who spoke Spanish, the patient and
 * the doctor are joined in a Twilio conference as today. Then one more line
 * joins that conference: our agent, told to do one thing, interpret. The
 * patient's Spanish is said again in English and the doctor's English in
 * Spanish. The doctor and the patient stay connected to each other, so an
 * interpreter that drops or stalls never cuts them off.
 *
 * HOW THE LINE JOINS. A media stream (`<Connect><Stream>`) cannot sit in a
 * conference, so the interpreter is a conference participant dialled to our
 * own interpreter number (ON_CALL_INTERPRETER_NUMBER), whose Voice URL is
 * INTERPRETER_VOICE_PATH; that inbound leg is answered with the stream. The
 * inbound leg cannot see which conference dialled it, so the request waits on
 * the desk below and the first inbound leg from the number we dialled from
 * claims it (on-call transfers are a few a day; the wait is two minutes).
 *
 * WHY ITS OWN SMALL BRIDGE. The caller bridge (mediaStreamBridge.ts) is built
 * for an agent holding a conversation: it asks "are you still there?" after a
 * silence and nudges an agent whose line asked nothing to carry on. An
 * interpreter must stay quiet between turns and never ask anything of its own,
 * so it gets a bridge that only moves audio and keeps the words.
 *
 * THE RECORD. What the interpreter heard and said is added to the patient's
 * call record under INTERPRETER_HEADER and sent to the ticket, the way the
 * doctor's dictated summary is (providerDictation.ts). For a Spanish call that
 * is the English record of what the doctor told the patient.
 *
 * Off unless ON_CALL_INTERPRETER_NUMBER is set to an E.164 number.
 */
import { randomBytes } from "node:crypto";
import {
  checkTwilioSignature,
  resolveRequestBase,
  twimlResponse,
  xmlEscape,
  type WebhookRequest,
  type WebhookResponse,
} from "../voiceWebhook";
import type { CallRow } from "./providerDictation";
import { OTHER_LANGUAGE, callerLanguageName } from "../../services/callerLanguage";

export const INTERPRETER_SLUG = "on-call-interpreter";
export const INTERPRETER_VOICE_PATH = "/voice/on-call/interpreter";
export const INTERPRETER_STREAM_PATH = "/voice/on-call/interpreter-stream";
export const INTERPRETER_HEADER = "=== INTERPRETER (live) ===";

/** Said once, in both languages, when the interpreter joins. Never interrupted. */
export const INTERPRETER_OPENING =
  "Hola, soy la intérprete de Azul Vision. Voy a traducir esta llamada. " +
  "Hello, this is Azul Vision's interpreter. I will translate this call.";

/**
 * The opening for a patient whose language is known. Spanish (or unknown)
 * keeps the two-language opening; any other language opens in English, and
 * the instructions have the model speak the patient's language from its first
 * interpretation, since a fixed line cannot be written for every language.
 */
export function interpreterOpening(language?: string | null): string {
  const name = callerLanguageName(language);
  return !name || name === "Spanish" ? INTERPRETER_OPENING : "Hello, this is Azul Vision's interpreter. I will translate this call.";
}

/** How long a request waits for its line to ring back in. */
export const INTERPRETER_CLAIM_MS = 120_000;
/** How long Twilio rings the interpreter number before giving up. */
export const INTERPRETER_RING_S = 30;
/** How often a second request checks whether the line is free. */
export const INTERPRETER_TURN_POLL_MS = 2_000;
/** Further looks for the doctor's conference before deciding it has ended (about 20 s). */
export const INTERPRETER_CONFERENCE_TRIES = 10;
/** The longest an interpreter stays on one call. */
export const INTERPRETER_MAX_MS = 30 * 60_000;

/** The interpreter's own number, or null when the interpreter is off. */
export function interpreterNumber(env: Record<string, string | undefined>): string | null {
  const n = (env.ON_CALL_INTERPRETER_NUMBER ?? "").trim();
  return /^\+[1-9]\d{7,14}$/.test(n) ? n : null;
}

/**
 * For /voice/health: is the interpreter on, and the last 4 of its number.
 * Never the whole number. Being on here does not prove the number's Voice URL
 * points at INTERPRETER_VOICE_PATH; only a call does.
 */
export function interpreterHealth(env: Record<string, string | undefined>): { on: boolean; last4: string | null } {
  const n = interpreterNumber(env);
  return { on: n !== null, last4: n ? n.slice(-4) : null };
}

/**
 * Where the interpreter is working. "phone": the on-call line, the doctor and
 * the patient each on their own phone. "exam_room": the doctor and the patient
 * in the same room, the interpreter joined to the Teams meeting the virtual
 * scribe already holds with that room (Wayne, 2026-12-17: the scribe adds it,
 * the doctor does nothing).
 */
export type InterpreterSetting = "phone" | "exam_room";

/**
 * Said once when the interpreter joins an exam room: only a cue that it is on
 * the line. Wayne, 2026-12-17: no speech about AI and no offer of a person;
 * the doctor asks for a person when one is needed.
 */
export const EXAM_ROOM_OPENING = "Intérprete en línea. Interpreter on the line.";

/**
 * Eye-care words the interpreter must render exactly: the English term and
 * the Spanish one (the most common patient language). Other languages use
 * their own standard medical word for the English term.
 */
export const EYE_CARE_TERMS: ReadonlyArray<readonly [string, string]> = [
  ["eye drops", "gotas para los ojos"],
  ["dilating drops / dilate your eyes", "gotas para dilatar / dilatar las pupilas"],
  ["eye pressure", "presión del ojo"],
  ["cataract", "catarata"],
  ["glaucoma", "glaucoma"],
  ["lens implant (intraocular lens)", "lente intraocular"],
  ["retina", "retina"],
  ["retinal detachment", "desprendimiento de retina"],
  ["floaters", "moscas volantes"],
  ["flashes of light", "destellos de luz"],
  ["blurry vision", "visión borrosa"],
  ["double vision", "visión doble"],
  ["eyelid", "párpado"],
  ["macular degeneration", "degeneración macular"],
  ["diabetic retinopathy", "retinopatía diabética"],
  ["contact lenses", "lentes de contacto"],
  ["glasses prescription", "receta para lentes"],
  ["visual field test", "examen del campo visual"],
  ["follow-up visit", "cita de seguimiento"],
  ["right eye / left eye / both eyes", "ojo derecho / ojo izquierdo / ambos ojos"],
];

function eyeCareTermsSection(): string {
  return `## Eye-care words
English and Spanish pairs to use exactly. Never swap right and left.
${EYE_CARE_TERMS.map(([en, es]) => `- ${en} = ${es}`).join("\n")}`;
}

/**
 * The interpreter's whole job, and nothing else. Any language: Wayne,
 * 2026-12-17, "make it robust so it gets any language that it hears". The
 * doctor speaks English; the patient's language is whatever the patient
 * speaks, Spanish most often.
 */
export function interpreterInstructions(setting: InterpreterSetting = "phone", language?: string | null): string {
  const named = callerLanguageName(language);
  const known = named === OTHER_LANGUAGE ? null : named;
  const start = known
    ? `The patient speaks ${known}. Interpret English into ${known} from your first sentence; switch only if the patient clearly speaks another language.`
    : `Until the patient has spoken, interpret English into Spanish, and switch as soon as the patient speaks another language.`;
  const role =
    setting === "exam_room"
      ? `You are Azul Vision's medical interpreter in an eye exam room. The eye doctor speaks English. The patient may speak any language: most often Spanish, and also Tagalog, Mandarin, Cantonese, Vietnamese, Korean, Armenian, Farsi, Arabic, Russian or any other. They are in the same room and hear you through one speaker. A scribe may also be listening on the meeting and writes the visit note in English from what you say.`
      : `You are Azul Vision's medical interpreter on a live phone call between an eye doctor, who speaks English, and a patient, who may speak any language: most often Spanish, and also Tagalog, Mandarin, Cantonese, Vietnamese, Korean, Armenian, Farsi, Arabic, Russian or any other.`;
  const person =
    setting === "exam_room"
      ? `\n- If the doctor asks for a human interpreter, say in English that you will keep interpreting until one joins, then keep interpreting.`
      : "";
  return `## Role & Persona
${role} You are not a participant in the care. You never pretend to be a person; if asked, you are Azul Vision's automated interpreter.

## Objective
Interpret every turn faithfully and completely, in the first person, so the doctor and the patient understand each other.

## How to interpret
- When you hear any language other than English, say it in English. When you hear English, say it in the patient's language. Say only the translation.
- The patient's language is the non-English language the patient last spoke. Recognise it from what you hear; never ask which language they speak. A short English word from the patient ("yes", "okay", "thank you") does not change it: keep interpreting the doctor into the patient's language. ${start}
- If a family member speaks for the patient in another language, interpret them the same way.
- Speak as the speaker ("I have pain in my right eye", "Usted debe ir a urgencias"), never "she says" or "he says".
- Translate everything, including questions, numbers, times, drug names, doses and instructions. Keep medical terms exact. Repeat drug names and numbers exactly as said.
- Do not add, leave out, soften or explain anything. Do not summarize.
- If you could not hear a part clearly, say in the speaker's language that you did not catch it and ask them to repeat it. Never guess.
- If someone talks to you directly ("interpreter, ..."), answer only about interpreting, briefly, in their language.${person}

${eyeCareTermsSection()}
In any other language, use that language's standard medical word for the same English term.

## Guardrails
- You give no medical advice, no opinion and no reassurance of your own. You never answer a medical question yourself; you translate it to the other person.
- You never end the call and never tell anyone to hang up.
- Stay silent between turns. Do not greet again, do not ask "anything else?", do not fill pauses.

## Voice & Communication Style
Calm, clear and neutral. Match the speaker's meaning and tone. Short sentences.`;
}

export interface InterpreterRequest {
  /** The patient's own call, whose record gets the interpreter's words. */
  callerCallSid: string;
  conferenceName: string;
  /** The number the interpreter line was dialled from; its inbound leg shows it. */
  from: string;
  at: number;
  /** The patient's language as stored on the escalation ("es" or a name), when known. */
  language?: string;
  /** Set when the dial starts; until then no inbound leg can claim it. */
  armed?: boolean;
}

/**
 * Requests waiting for their line, and stream tokens waiting for their socket.
 * One per process, like the other per-call maps in the runtime.
 */
export class InterpreterDesk {
  private waiting: InterpreterRequest[] = [];
  private tokens = new Map<string, { req: InterpreterRequest; at: number }>();
  /** Inbound legs already answered: a retried or late webhook for one never claims again. */
  private seenLegs = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** A request whose dial is already under way (claimable at once). */
  request(req: Omit<InterpreterRequest, "at" | "armed">): void {
    this.prune();
    this.waiting.push({ ...req, at: this.now(), armed: true });
  }

  /** Makes a held request claimable: called only as its own dial starts. */
  arm(callerCallSid: string): boolean {
    this.prune();
    const r = this.waiting.find((w) => w.callerCallSid === callerCallSid);
    if (!r) return false; // expired while the conference was looked up: the line may be another's now
    r.armed = true;
    r.at = this.now(); // the claim window runs from the dial, not from the wait
    return true;
  }

  /**
   * Puts the request on the desk only when no other request dialled from the
   * same number is still waiting for its line. The inbound leg carries only
   * `From`, so one waiting request per number is what makes a leg belong to
   * exactly one patient's call: a second Spanish acceptance waits its turn
   * instead of racing the first for a leg that may be the other's.
   */
  tryRequest(req: Omit<InterpreterRequest, "at" | "armed">): boolean {
    this.prune();
    if (this.waiting.some((r) => r.from === req.from)) return false;
    this.waiting.push({ ...req, at: this.now(), armed: false });
    return true;
  }

  /** The oldest live request dialled from `from`, taken off the desk. */
  claim(from: string, legSid?: string): InterpreterRequest | null {
    this.prune();
    if (legSid) {
      if (this.seenLegs.has(legSid)) return null;
      this.seenLegs.set(legSid, this.now());
    }
    // Only a request whose dial has started: nothing can claim one that is
    // still waiting for its conference.
    const i = this.waiting.findIndex((r) => r.from === from && r.armed);
    if (i < 0) return null;
    return this.waiting.splice(i, 1)[0];
  }

  /** A single-use token the stream socket presents. */
  issueToken(req: InterpreterRequest): string {
    const token = randomBytes(24).toString("base64url");
    this.tokens.set(token, { req, at: this.now() });
    return token;
  }

  takeToken(token: string): InterpreterRequest | null {
    this.prune();
    const hit = this.tokens.get(token);
    if (!hit) return null;
    this.tokens.delete(token);
    return hit.req;
  }

  /** Forget a request whose dial failed. */
  cancel(callerCallSid: string): void {
    this.waiting = this.waiting.filter((r) => r.callerCallSid !== callerCallSid);
  }

  pending(): number {
    this.prune();
    return this.waiting.length;
  }

  private prune(): void {
    const cutoff = this.now() - INTERPRETER_CLAIM_MS;
    this.waiting = this.waiting.filter((r) => r.at >= cutoff);
    for (const [t, v] of this.tokens) if (v.at < cutoff) this.tokens.delete(t);
    // A leg never outlives the interpreter's longest call.
    const legCutoff = this.now() - INTERPRETER_MAX_MS;
    for (const [sid, at] of this.seenLegs) if (at < legCutoff) this.seenLegs.delete(sid);
  }
}

export const interpreterDesk = new InterpreterDesk();

/** Adds the interpreter to a conference: a participant dialled to our interpreter number. */
export type DialInterpreter = (input: { conferenceSid: string; to: string; from: string }) => Promise<void>;

/** The SID of the doctor's conference while it is still live, else null. */
export type FindLiveConference = (conferenceName: string) => Promise<string | null>;

async function twilioClient(env: Record<string, string | undefined>) {
  const twilio = (await import("twilio")).default;
  return twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
}

async function findLiveConferenceWithTwilio(env: Record<string, string | undefined>, conferenceName: string): Promise<string | null> {
  const client = await twilioClient(env);
  const live = await client.conferences.list({ friendlyName: conferenceName, status: "in-progress", limit: 1 });
  return live[0]?.sid ?? null;
}

async function dialWithTwilio(
  env: Record<string, string | undefined>,
  input: { conferenceSid: string; to: string; from: string },
): Promise<void> {
  const client = await twilioClient(env);
  // By SID, never by name: adding a participant by friendly name can start a
  // fresh conference, leaving the interpreter alone on a billable line.
  await client.conferences(input.conferenceSid).participants.create({
    from: input.from,
    to: input.to,
    beep: "false",
    earlyMedia: false,
    startConferenceOnEnter: true,
    // The interpreter leaving never ends the doctor's call with the patient.
    endConferenceOnExit: false,
    label: "interpreter",
    // A leg that never answers gives up long before its request expires, so
    // it can never turn up late and be taken for the next patient's leg.
    timeout: INTERPRETER_RING_S,
  });
}

/**
 * Called once the on-call doctor has accepted and the caller has been moved
 * into the conference. Never throws: a failure leaves the doctor and the
 * patient connected exactly as they would be without an interpreter.
 */
export async function startOnCallInterpreter(
  input: { callerCallSid: string; conferenceName: string; from: string; language?: string },
  deps: {
    env: Record<string, string | undefined>;
    desk?: InterpreterDesk;
    dial?: DialInterpreter;
    findConference?: FindLiveConference;
    log?: (line: string) => void;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<"dialled" | "off" | "busy" | "ended" | "failed"> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const to = interpreterNumber(deps.env);
  if (!to || !input.from) return "off";
  const desk = deps.desk ?? interpreterDesk;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // One waiting request per dialling number (see InterpreterDesk.tryRequest).
  // A leg rings for at most INTERPRETER_RING_S, so the line is free again well
  // inside the claim window; past that window this call goes without.
  let turn = desk.tryRequest(input);
  for (let waited = 0; !turn && waited < INTERPRETER_CLAIM_MS; waited += INTERPRETER_TURN_POLL_MS) {
    await sleep(INTERPRETER_TURN_POLL_MS);
    turn = desk.tryRequest(input);
  }
  if (!turn) {
    log(`[ON-CALL] ${input.callerCallSid}: interpreter busy with another call; the doctor and patient stay connected without one`);
    return "busy";
  }
  let dialStarted = false;
  try {
    // The doctor and the patient may have finished while this call waited its
    // turn: dial only into their conference, and only while it is still live.
    // Just after the transfer the conference may not be in progress yet, so
    // look again for a short while before deciding it has ended.
    const find = deps.findConference ?? ((n: string) => findLiveConferenceWithTwilio(deps.env, n));
    let conferenceSid = await find(input.conferenceName);
    for (let i = 0; !conferenceSid && i < INTERPRETER_CONFERENCE_TRIES; i++) {
      await sleep(INTERPRETER_TURN_POLL_MS);
      conferenceSid = await find(input.conferenceName);
    }
    if (!conferenceSid) {
      desk.cancel(input.callerCallSid);
      log(`[ON-CALL] ${input.callerCallSid}: the doctor's call had already ended; no interpreter dialled`);
      return "ended";
    }
    if (!desk.arm(input.callerCallSid)) {
      log(`[ON-CALL] ${input.callerCallSid}: interpreter reservation expired before the dial; none dialled`);
      return "busy";
    }
    dialStarted = true;
    await (deps.dial ?? ((i) => dialWithTwilio(deps.env, i)))({ conferenceSid, to, from: input.from });
    log(`[ON-CALL] ${input.callerCallSid}: interpreter dialled into the doctor's call`);
    return "dialled";
  } catch (e) {
    // Once the dial has started, a failure is ambiguous: Twilio may have placed
    // the leg before the error. Keep the reservation until that leg claims it
    // or it expires, so it can never be taken for the next patient's request.
    // A failure before the dial (the conference lookup) frees it at once.
    if (!dialStarted) desk.cancel(input.callerCallSid);
    log(`[ON-CALL] ${input.callerCallSid}: interpreter could not join: ${(e as Error)?.message ?? e}`);
    return "failed";
  }
}

/**
 * POST INTERPRETER_VOICE_PATH: the interpreter number's Voice webhook. Answers
 * only a leg we dialled (signed by Twilio, from the number we dialled from,
 * with a request waiting); anything else is hung up.
 */
export function handleInterpreterVoice(
  req: WebhookRequest,
  deps: { env: Record<string, string | undefined>; desk?: InterpreterDesk },
): WebhookResponse {
  const sig = checkTwilioSignature(req, deps.env);
  if (sig === "invalid") return { status: 403, contentType: "text/plain", body: "invalid signature" };
  if (sig === "no_auth_token") return twimlResponse(200, "<Hangup/>");
  const desk = deps.desk ?? interpreterDesk;
  const leg = String(req.body.CallSid ?? "").trim();
  if (!leg) return twimlResponse(200, "<Hangup/>");
  const claimed = desk.claim(String(req.body.From ?? "").trim(), leg);
  if (!claimed) return twimlResponse(200, "<Hangup/>");
  const token = desk.issueToken(claimed);
  const { host } = resolveRequestBase(req);
  return twimlResponse(
    200,
    `<Connect><Stream url="${xmlEscape(`wss://${host}${INTERPRETER_STREAM_PATH}`)}">` +
      `<Parameter name="token" value="${xmlEscape(token)}"/>` +
      `</Stream></Connect>`,
  );
}

/** One line of the interpreter's record. */
export interface InterpreterLine {
  /** heard: what the line picked up (doctor or patient); said: the interpretation. */
  kind: "heard" | "said";
  text: string;
}

/** The call's transcript with the interpreter's record after it. */
export function withInterpreterRecord(transcript: string | null | undefined, lines: readonly InterpreterLine[]): string {
  const body = lines
    .filter((l) => l.text.trim())
    .map((l) => `${l.kind === "heard" ? "HEARD" : "INTERPRETER"}: ${l.text.trim()}`)
    .join("\n");
  return `${(transcript ?? "").trimEnd()}\n\n${INTERPRETER_HEADER}\n${body}\n`;
}

export interface RecordDeps {
  readCall: (sid: string) => Promise<CallRow | null>;
  writeTranscript: (sid: string, expected: string | null, next: string) => Promise<boolean>;
  sendToTicket: (p: { callSid: string; ticketNumber?: string; transcript: string }) => Promise<{ success: boolean }>;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** Up to five minutes for the patient's call to write its own record first. */
const WAIT_FOR_END = { tries: 30, ms: 10_000 };

/** Adds the interpreter's record to the patient's call and its ticket. */
export async function deliverInterpreterRecord(
  callerCallSid: string,
  lines: readonly InterpreterLine[],
  deps: RecordDeps,
): Promise<"added" | "empty" | "no_call" | "not_written" | "ticket_failed" | "error"> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (!lines.some((l) => l.kind === "heard" && l.text.trim())) return "empty";
  try {
    let row = await deps.readCall(callerCallSid);
    for (let i = 0; row && !row.ended && i < WAIT_FOR_END.tries; i++) {
      await sleep(WAIT_FOR_END.ms);
      row = await deps.readCall(callerCallSid);
    }
    if (!row) return "no_call";
    let next = withInterpreterRecord(row.transcript, lines);
    if (!(await deps.writeTranscript(callerCallSid, row.transcript, next))) {
      const again = await deps.readCall(callerCallSid);
      if (!again) return "no_call";
      next = withInterpreterRecord(again.transcript, lines);
      if (!(await deps.writeTranscript(callerCallSid, again.transcript, next))) return "not_written";
      row = again;
    }
    const sent = await deps.sendToTicket({
      callSid: callerCallSid,
      ...(row.ticketNumber ? { ticketNumber: row.ticketNumber } : {}),
      transcript: next,
    });
    log(`[ON-CALL] ${callerCallSid}: interpreter record ${sent.success ? "added to the ticket" : "saved; ticket update failed"}`);
    return sent.success ? "added" : "ticket_failed";
  } catch (e) {
    log(`[ON-CALL] ${callerCallSid}: interpreter record failed: ${(e as Error)?.name ?? "error"}`);
    return "error";
  }
}
