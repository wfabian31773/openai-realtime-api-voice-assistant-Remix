/**
 * THE ON-CALL DOCTOR'S SUMMARY, SPOKEN AFTER THE PATIENT HANGS UP.
 *
 * Wayne, 2026-12-12 (card "Yes, dictation step", VA-97207): when the on-call
 * doctor takes a patient live, the ticket the call files should say what the
 * DOCTOR decided, kept apart from what the patient said. So the doctor stays on
 * the line after the patient hangs up and speaks a short summary; it is
 * transcribed and added to the call's ticket under its own heading.
 *
 * How the call does it. The doctor's leg joins the conference through
 * `<Dial><Conference>`. When the patient hangs up, the patient's
 * `endConferenceOnExit` ends the conference, the doctor's `<Dial>` completes,
 * and the doctor's TwiML carries on to the verbs after it: one prompt and a
 * `<Record>`. When the DOCTOR hangs up first, there is no leg left to run
 * them, so nothing is recorded and nothing changes. A doctor who has nothing
 * to add just hangs up.
 *
 * Where the summary goes. The ticketing app's update-call-data endpoint takes
 * the call's transcript and, with `refreshSummary`, rebuilds the ticket's call
 * summary from it. The doctor's words are appended to the call's own record
 * (`call_logs.transcript`) under PROVIDER_SUMMARY_HEADER, after the patient
 * conversation, and the ticket is sent that transcript. The post-call sync
 * reads the same row, so a later sync carries the summary too.
 *
 * PHI: the recording and its words go only to OpenAI's transcription (the
 * account every grader already uses) and to the ticket. Logs carry SIDs,
 * durations and outcomes, never the words.
 */
import { checkTwilioSignature, twimlResponse, xmlEscape, type WebhookRequest, type WebhookResponse } from "../voiceWebhook";

export const DICTATION_DONE_PATH = "/voice/on-call/dictation-done";
export const DICTATION_RECORDING_PATH = "/voice/on-call/dictation";

const VOICE = "Polly.Joanna";

export const DICTATION_PROMPT =
  "The patient has hung up. If staff need to do anything for this patient, " +
  "please say it after the tone, then hang up. If nothing is needed, you can hang up now.";
export const DICTATION_THANKS = "Thank you. Your summary will be added to the ticket. Goodbye.";
/** The longest summary we keep, in seconds. */
export const DICTATION_MAX_SECONDS = 120;
/** A recording shorter than this is a hang-up, not a summary. */
export const DICTATION_MIN_SECONDS = 2;

export const PROVIDER_SUMMARY_HEADER =
  "=== PROVIDER SUMMARY (spoken by the on-call doctor after the patient hung up) ===";
export const PATIENT_CONVERSATION_HEADER = "=== PATIENT CONVERSATION ===";

const CALL_SID = /^CA[0-9a-f]{32}$/i;

/** On unless ON_CALL_PROVIDER_DICTATION=off: the off switch, needing no deploy. */
export function providerDictationOn(env: Record<string, string | undefined>): boolean {
  return (env.ON_CALL_PROVIDER_DICTATION ?? "").trim().toLowerCase() !== "off";
}

function say(line: string): string {
  return `<Say voice="${VOICE}">${xmlEscape(line)}</Say>`;
}

/** The signed URL a dictation's recording reports to, naming the patient's call. */
export function dictationRecordingUrl(domain: string, callerCallSid: string): string {
  return `https://${domain}${DICTATION_RECORDING_PATH}?caller=${encodeURIComponent(callerCallSid)}`;
}

/**
 * The verbs the doctor's leg runs after its conference ends. `finishOnKey=""`
 * so a key pressed by habit does not cut the summary short; the doctor ends it
 * by hanging up, or by five seconds of silence.
 */
export function dictationTwimlAfterDial(domain: string, callerCallSid: string): string {
  const action = xmlEscape(`https://${domain}${DICTATION_DONE_PATH}`);
  const status = xmlEscape(dictationRecordingUrl(domain, callerCallSid));
  return (
    say(DICTATION_PROMPT) +
    `<Record maxLength="${DICTATION_MAX_SECONDS}" timeout="5" playBeep="true" finishOnKey="" trim="trim-silence"` +
    ` action="${action}" method="POST"` +
    ` recordingStatusCallback="${status}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed"/>` +
    `<Hangup/>`
  );
}

/** The patient's call SID from a dictation URL, or null. */
export function callerCallSidFrom(originalUrl: string): string | null {
  const q = originalUrl.indexOf("?");
  if (q < 0) return null;
  const sid = new URLSearchParams(originalUrl.slice(q + 1)).get("caller") ?? "";
  return CALL_SID.test(sid) ? sid : null;
}

function refused(req: WebhookRequest, env: Record<string, string | undefined>): WebhookResponse | null {
  const sig = checkTwilioSignature(req, env);
  if (sig === "no_auth_token") return twimlResponse(200, "<Hangup/>");
  if (sig === "invalid") return { status: 403, contentType: "text/plain", body: "invalid signature" };
  return null;
}

/** The `<Record>` finished (silence, the length cap, or the doctor hung up). */
export function handleDictationDone(req: WebhookRequest, env: Record<string, string | undefined>): WebhookResponse {
  return refused(req, env) ?? twimlResponse(200, `${say(DICTATION_THANKS)}<Hangup/>`);
}

export interface DictationRecording {
  callerCallSid: string;
  recordingUrl: string;
  recordingSid: string;
  durationSeconds: number;
}

/**
 * The recording is ready. Answers at once (Twilio does not wait on us) and
 * hands the recording to `deliver`, which never throws.
 */
export function handleDictationRecording(
  req: WebhookRequest,
  deps: {
    env: Record<string, string | undefined>;
    deliver: (rec: DictationRecording) => Promise<unknown>;
    log?: (line: string) => void;
  },
): WebhookResponse {
  const log = deps.log ?? ((line: string) => console.log(line));
  const no = refused(req, deps.env);
  if (no) return no;
  const callerCallSid = callerCallSidFrom(req.originalUrl);
  const status = String(req.body.RecordingStatus ?? "").trim();
  const recordingUrl = String(req.body.RecordingUrl ?? "").trim();
  const recordingSid = String(req.body.RecordingSid ?? "").trim();
  const durationSeconds = Number(req.body.RecordingDuration ?? 0) || 0;
  if (!callerCallSid || status !== "completed" || !recordingUrl.startsWith("https://")) {
    log(`[ON-CALL] dictation callback ignored (status ${status || "none"})`);
    return { status: 200, contentType: "text/plain", body: "" };
  }
  if (durationSeconds < DICTATION_MIN_SECONDS) {
    log(`[ON-CALL] ${callerCallSid}: no provider summary (recording ${durationSeconds}s)`);
    return { status: 200, contentType: "text/plain", body: "" };
  }
  void deps.deliver({ callerCallSid, recordingUrl, recordingSid, durationSeconds }).catch(() => undefined);
  return { status: 200, contentType: "text/plain", body: "" };
}

/**
 * The call's transcript with the doctor's summary after it, each under its own
 * heading. A transcript that already holds a summary keeps it and gets the new
 * one after it (a second dictation is never expected, but never lost).
 */
export function withProviderSummary(transcript: string | null | undefined, summary: string, recordingSid?: string): string {
  const said = summary.trim();
  const tag = recordingSid ? `\n(recording ${recordingSid})` : "";
  const base = (transcript ?? "").trimEnd();
  const conversation = !base
    ? `${PATIENT_CONVERSATION_HEADER}\n(no transcript of the patient conversation)`
    : base.startsWith(PATIENT_CONVERSATION_HEADER)
      ? base
      : `${PATIENT_CONVERSATION_HEADER}\n${base}`;
  return `${conversation}\n\n${PROVIDER_SUMMARY_HEADER}${tag}\n${said}`;
}

export interface CallRow {
  transcript: string | null;
  ticketNumber: string | null;
  ended: boolean;
}

export interface DeliveryDeps {
  fetchAudio: (recordingUrl: string) => Promise<Uint8Array>;
  transcribe: (audio: Uint8Array) => Promise<string>;
  readCall: (callerCallSid: string) => Promise<CallRow | null>;
  /** Writes the transcript only if the row still holds `expected` (no lost update). */
  writeTranscript: (callerCallSid: string, expected: string | null, next: string) => Promise<boolean>;
  sendToTicket: (p: { callSid: string; ticketNumber?: string; transcript: string }) => Promise<{ success: boolean }>;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export type DeliveryOutcome = "added" | "duplicate" | "empty" | "no_call" | "not_written" | "ticket_failed" | "error";

/**
 * How long to wait for the patient's call to finish writing its own record:
 * up to five minutes. Teardown writes within seconds of the hang-up, so a row
 * still open after that is a call whose teardown never ran, and nothing is
 * left to overwrite the summary (#588 review).
 */
const WAIT_FOR_END = { tries: 30, ms: 10_000 };

/** A transcript that already holds this recording's summary (a repeated callback). */
function alreadyHolds(transcript: string | null, recordingSid: string): boolean {
  return Boolean(recordingSid && transcript?.includes(`(recording ${recordingSid})`));
}

export async function deliverProviderSummary(rec: DictationRecording, deps: DeliveryDeps): Promise<DeliveryOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sid = rec.callerCallSid;
  const resend = async (r: CallRow) => {
    if (!r.transcript) return;
    await deps.sendToTicket({ callSid: sid, ...(r.ticketNumber ? { ticketNumber: r.ticketNumber } : {}), transcript: r.transcript });
  };
  try {
    const words = (await deps.transcribe(await deps.fetchAudio(rec.recordingUrl))).trim();
    if (words.split(/\s+/).filter(Boolean).length < 2) {
      log(`[ON-CALL] ${sid}: provider summary was empty (${rec.durationSeconds}s)`);
      return "empty";
    }
    // The patient's call writes its transcript when it ends; appending before
    // that would be overwritten. Wait for the row to say the call ended.
    let row = await deps.readCall(sid);
    for (let i = 0; row && !row.ended && i < WAIT_FOR_END.tries; i++) {
      await sleep(WAIT_FOR_END.ms);
      row = await deps.readCall(sid);
    }
    if (!row) {
      log(`[ON-CALL] ${sid}: no call record for the provider summary`);
      return "no_call";
    }
    // #588 review: Twilio can repeat a callback; one recording is added once.
    // The ticket is still sent the record as it stands, so a repeat retries a
    // ticket update that failed the first time (the update is idempotent).
    if (alreadyHolds(row.transcript, rec.recordingSid)) {
      log(`[ON-CALL] ${sid}: provider summary ${rec.recordingSid} already on the call record; re-sending to the ticket`);
      await resend(row);
      return "duplicate";
    }
    let next = withProviderSummary(row.transcript, words, rec.recordingSid);
    if (!(await deps.writeTranscript(sid, row.transcript, next))) {
      // Something wrote the row in between: read it again once.
      const again = await deps.readCall(sid);
      if (!again) return "no_call";
      if (alreadyHolds(again.transcript, rec.recordingSid)) {
        await resend(again);
        return "duplicate";
      }
      next = withProviderSummary(again.transcript, words, rec.recordingSid);
      if (!(await deps.writeTranscript(sid, again.transcript, next))) {
        log(`[ON-CALL] ${sid}: provider summary could not be written to the call record`);
        return "not_written";
      }
      row = again;
    }
    const sent = await deps.sendToTicket({
      callSid: sid,
      ...(row.ticketNumber ? { ticketNumber: row.ticketNumber } : {}),
      transcript: next,
    });
    log(`[ON-CALL] ${sid}: provider summary ${sent.success ? "added to the ticket" : "saved; ticket update failed (the post-call sync carries it)"}`);
    return sent.success ? "added" : "ticket_failed";
  } catch (e) {
    log(`[ON-CALL] ${sid}: provider summary failed: ${(e as Error)?.name ?? "error"}`);
    return "error";
  }
}

export const DICTATION_TRANSCRIBE_MODEL = "gpt-4o-mini-transcribe";

/** The production wiring: Twilio audio, OpenAI transcription, the Hub's call_logs, the ticketing app. */
export function productionDeliveryDeps(env: Record<string, string | undefined>): DeliveryDeps {
  return {
    async fetchAudio(recordingUrl) {
      const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID ?? ""}:${env.TWILIO_AUTH_TOKEN ?? ""}`).toString("base64");
      const res = await fetch(`${recordingUrl}.mp3`, { headers: { Authorization: `Basic ${auth}` } });
      if (!res.ok) throw new Error(`recording fetch ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    async transcribe(audio) {
      const key = env.OPENAI_API_KEY;
      if (!key) throw new Error("no OPENAI_API_KEY");
      const { default: OpenAI, toFile } = await import("openai");
      const client = new OpenAI({ apiKey: key, timeout: 60_000, maxRetries: 1 });
      const out = await client.audio.transcriptions.create({
        file: await toFile(Buffer.from(audio), "provider-summary.mp3"),
        model: DICTATION_TRANSCRIBE_MODEL,
      });
      return out.text ?? "";
    },
    async readCall(sid) {
      const [{ db }, { callLogs }, { eq }] = await Promise.all([
        import("../../../server/db"),
        import("../../../shared/schema"),
        import("drizzle-orm"),
      ]);
      const rows = await db
        .select({ transcript: callLogs.transcript, ticketNumber: callLogs.ticketNumber, endTime: callLogs.endTime })
        .from(callLogs)
        .where(eq(callLogs.callSid, sid))
        .limit(1);
      const r = rows[0];
      return r ? { transcript: r.transcript, ticketNumber: r.ticketNumber, ended: r.endTime != null } : null;
    },
    async writeTranscript(sid, expected, next) {
      const [{ db }, { callLogs }, { and, eq, isNull }] = await Promise.all([
        import("../../../server/db"),
        import("../../../shared/schema"),
        import("drizzle-orm"),
      ]);
      const done = await db
        .update(callLogs)
        .set({ transcript: next })
        .where(and(eq(callLogs.callSid, sid), expected === null ? isNull(callLogs.transcript) : eq(callLogs.transcript, expected)))
        .returning({ id: callLogs.id });
      return done.length > 0;
    },
    async sendToTicket(p) {
      const { ticketingApiClient } = await import("../../../server/services/ticketingApiClient");
      return ticketingApiClient.updateTicketCallData({ ...p, refreshSummary: true });
    },
  };
}
