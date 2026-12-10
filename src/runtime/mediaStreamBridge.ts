/**
 * src/runtime/mediaStreamBridge.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * The bridge between ONE Twilio Media Streams WebSocket and ONE
 * GrokVoiceSession running ONE bound agent. Pure plumbing: audio
 * pass-through, barge-in, tool dispatch, mark-gated hangup, dead-air
 * watchdog and exactly-once teardown.
 *
 * It speaks NO words of its own. There is not one caller-audible string in
 * this file — every word a caller hears on this transport comes from the
 * agent's own prompt through the model. That is the whole point of the
 * runtime: "same exact agent, different voice pipeline."
 *
 * Ported from the 5Star DRS telephony bridge, whose rules were each paid
 * for by a live call. They are restated here because the port is the only
 * thing standing between this runtime and paying for them again:
 *
 *   BARGE-IN = BOTH SIGNALS, ALWAYS TOGETHER. When the caller talks over
 *   playback (Grok's server VAD -> onSpeechStarted), the bridge (a) cancels
 *   the in-flight response AND (b) sends Twilio a `clear` to discard its
 *   buffered audio. Cancel without clear = the caller keeps hearing seconds
 *   of stale speech; clear without cancel = the model keeps generating (and
 *   billing) into a void.
 *
 *   MARK-GATED HANGUP. Twilio `mark` echoes are the ONLY ground truth that
 *   audio actually played to the caller. After the final utterance's audio
 *   is fully sent, the bridge sends a named mark and hangs up when that
 *   mark comes back — with a bounded fallback DERIVED from the audio
 *   actually sent (μ-law 8kHz = 8 bytes/ms) plus a fixed jitter grace.
 *   Never an arbitrary constant, never an unbounded wait.
 *
 *   EXACTLY-ONCE TEARDOWN. Caller hangup, session error, session close,
 *   final-mark completion, dead air and the max-duration ceiling all funnel
 *   into one guarded teardown that records exactly one outcome.
 *
 * TWO THINGS ARE GENUINELY DIFFERENT HERE, and both come from the same
 * fact: on this runtime the agent's words are written by the MODEL, not by
 * a renderer that knew them in advance.
 *
 *   1. AGENT TEXT COMES OFF THE WIRE — EXCEPT THE GREETING. The scheduling
 *      bridge held each utterance's text from the moment it was queued.
 *      Here the only source is the transcript stream, so the bridge
 *      accumulates `response.output_audio_transcript.delta` and commits on
 *      `...done` — which also means a line cut off mid-sentence still has
 *      the words the caller actually heard, recorded as "[interrupted]".
 *
 *      The greeting is `deps.greeting`, spoken verbatim: its words are known
 *      at the handshake, so its line waits for nothing and is written the
 *      moment its first audio goes out. That is not an optimisation. Every
 *      other line is committed on its Twilio mark echo, and for the greeting
 *      that echo lands long after the caller events the line has to be
 *      ordered against — while the lock below means it cannot borrow
 *      barge-in's habit of committing early either. Deferring a line whose
 *      text was never in doubt produced five distinct ordering defects in the
 *      opening exchange (PR #241), each fix deciding "before or after" at a
 *      different point in the event stream and exposing the next seam.
 *      Writing it where its audio began produces none, because there is
 *      nothing left to order.
 *
 *   2. STALE UTTERANCES ARE IDENTIFIED BY RESPONSE EPOCH, not by a queue
 *      sequence assigned at render time. The wire is ordered and responses
 *      are serial — every event of response N arrives before response
 *      N+1's `response.created` — so recording the epoch a barge-in
 *      cancelled is sufficient to ignore everything that response emits
 *      afterwards. Its late completion must not send a mark, must not
 *      disarm a watchdog it does not own, and must not arm a hangup for
 *      audio that never played.
 *
 *   Audio from a cancelled epoch is also DROPPED rather than forwarded.
 *   The scheduling bridge forwarded it (harmlessly, since it only
 *   overcounted a derived timer), but forwarding audio after a `clear` is
 *   the one thing a `clear` exists to prevent.
 *
 * TRANSPORT NOTE — TERMINATE_CALL. Every Remix agent's hangup tool ends the
 * call by POSTing to `api.openai.com/v1/realtime/calls/{id}/hangup`. That is
 * an OpenAI SIP mechanism: on this transport there is no OpenAI call, so the
 * tool cannot end anything and the caller would sit in silence until the
 * max-duration ceiling. The runtime supplies the hangup instead.
 *
 * But ONLY the hangup. The tool still RUNS, because the checks in front of
 * that POST are not about transport at all and replacing the tool wholesale
 * threw them away (Codex review, PR #227):
 *
 *   - `pcpAgent` refuses to terminate until the disposition is durably
 *     recorded. Bypassed, a PCP caller is disconnected before their request
 *     is saved.
 *   - `noIvrAgent` refuses while an escalation is in flight, after a live
 *     call on 2026-08-04 where the model escalated and called terminate one
 *     second later. Its own comment: "the same second would hang up on
 *     sudden vision loss."
 *
 * So the tool is dispatched like any other, and the hangup follows only if
 * the agent's own guards let it through. Distinguishing the two is generic,
 * not per-agent: in every one of these tools the business checks run BEFORE
 * the fetch, so a result carrying an HTTP `status` (or `success: true`) is
 * proof the guards passed and the transport step was reached. A refusal
 * never carries one — it returns early with an `error`, and that result is
 * handed back to the model verbatim, wording included, so the agent can act
 * on its own refusal.
 *
 * Where the signal is ambiguous the bridge does NOT hang up. The asymmetry
 * decides it: a call held open too long ends at the caller's hangup or the
 * ceiling, and is recorded either way; a call hung up too early loses the
 * patient's request, which is the exact thing those guards exist to
 * prevent.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { removeCardNumbers } from "../utils/cardNumber";
import type { BoundAgent } from "./agentBinding";
import { CallTranscriptLog, type TranscriptTurn } from "./transcriptLog";
import { noteSpokenDob } from "../tools/spokenDob";
import { notePatientStatus } from "../tools/spokenPatientStatus";
import { noteRecordsDelivery } from "../tools/spokenRecordsDelivery";
import { noteSpokenCallback } from "../tools/spokenCallback";
import { noteCallerTranscript } from "../services/symptomCorroboration";
import { noteCallLanguage, noteCallerLine } from "../services/callLanguage";
import { ghostCallRefusal } from "../services/ghostCallProtection";
import { callerConclusion, completesGoodbye, type CallerConclusion } from "./goodbye";
import { bothReadings, providerMarkupIndex, providerMarkupMayOpen, withoutAnyProviderMarkup, withoutProviderMarkup } from "./providerMarkup";
import {
  CallUsage,
  providerUsageMarker,
  usageSummaryMarker,
  type ProviderUsageSummary,
  type UsageTotals,
} from "./tokenUsage";
import type { TwilioInboundFrame, TwilioOutboundFrame } from "./twilioFrames";
import {
  ToolCallCeiling,
  ceilingRefusal,
  ceilingMarker,
  type CeilingLimits,
  ceilingReplay,
  successCeilingRefusal,
} from "./toolCeiling";

/**
 * A tool's answer as an object the wire layer can spread into its payload.
 *
 * `dispatch` hands back the exact JSON string a tool produced, because that
 * is the honest thing for a layer that must not interpret tool results. The
 * wire layer spreads its output into `{ok, …}`. Spreading a STRING yields
 * `{"0":"{","1":"\"", …}`, so the seam between them is here: parse once,
 * and give a non-object answer a name rather than scattering it into
 * characters. Never throws — an unanswered tool call stalls the turn.
 */
export function decodeToolOutput(output: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(output);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    // A tool that answered in plain prose still answered.
    return { result: output };
  }
}

/**
 * A request-reason id the tool named, or undefined.
 *
 * Reads `request_reason_id` / `requestReasonId` from the arguments first
 * (what the model passed to `file_*_ticket`) and then from the output
 * (`classify_*_request`). A number only — never the reason NAME, which is
 * caller-shaped text and does not belong on the event.
 */
export function requestReasonIdFromTool(
  args: Record<string, unknown>,
  output: unknown,
): number | undefined {
  const fromOutput =
    output !== null && typeof output === "object" && !Array.isArray(output)
      ? (output as Record<string, unknown>).request_reason_id ??
        (output as Record<string, unknown>).requestReasonId
      : undefined;
  const raw = args.request_reason_id ?? args.requestReasonId ?? fromOutput;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}

/**
 * Did the agent's own terminate tool let the hangup through?
 *
 * Generic across every agent rather than a per-agent error list, because
 * they all share one shape: the business checks return EARLY with an
 * `error` and nothing else, and only after passing them does the tool
 * attempt its HTTP call. So an HTTP `status` in the result — or an outright
 * `success` — proves the guards ran and allowed it. `missing_api_key` and
 * `missing_call_id` are counted the same way for the same structural
 * reason: in every one of these tools they are checked AFTER the business
 * guards, so reaching them is itself proof the guards passed. (Without
 * that, a deployment with no OpenAI key could never hang up at all.)
 *
 * Anything else — an unrecognised error, a shape we do not understand — is
 * treated as a refusal and the call stays up. See the asymmetry argument in
 * the module doc: too long is recoverable, too early is not.
 */
export function guardsAllowedTermination(output: Record<string, unknown>): boolean {
  if (output.success === true) return true;
  if (typeof output.status === "number") return true;
  const error = output.error;
  return error === "missing_api_key" || error === "missing_call_id";
}

/**
 * A TOOL ANSWER THE AGENT NEVER VOICED CANNOT END THE CALL (v56, task #147).
 *
 * On 2026-09-16, 38 of the 61 PCP calls the agent ended by tool ended with
 * the agent's own QUESTION as its last words: it asked, the caller answered,
 * and the model's next act was a tool chain ending in `terminate_call` with
 * no spoken turn between — on nine of them the appointment lookup the caller
 * had rung for succeeded and its answer was never said. The tool's guards
 * cannot see that (they check the disposition, not the words), so the bridge
 * refuses an end-call tool while the model holds a tool answer it has not put
 * into words, and the refusal owes a follow-up so the model speaks. An
 * utterance already streaming counts as the words: its completion arms the
 * hangup, as it always has.
 *
 * Bounded: a model that answers the refusal with another silent hangup is
 * let go after HANGUP_HOLD_LIMIT holds rather than looped against a refusal
 * forever — a hangup beats a dead line.
 */
export const HANGUP_HOLD_LIMIT = 3;

export function unvoicedToolResultRefusal(name: string): Record<string, unknown> {
  return {
    success: false,
    error: "unvoiced_tool_result",
    fix:
      `You called ${name} without saying anything since your last tool result, so the caller is still ` +
      `waiting on it. Tell them what the tool found or what was filed — read a ticket number back if there ` +
      `is one — ask if there is anything else, and call ${name} again after they answer.`,
  };
}

/**
 * v217: a tool answer the caller is not waiting on.
 *
 * A bookkeeping tool (recording how a call ended) answers with
 * `nothing_to_say: true`. The model still gets its turn after it, but there
 * is nothing in it to put into words, so a hangup after it is not silencing
 * an answer. Without this the guard above held the end_call the agent made
 * straight after saying goodbye, and its refusal sent the model back to ask
 * "Is there anything else…?" after the goodbye (8 of 98 heard NPX outreach
 * calls, 2026-11-12). Read from the tool's own declared field, never from its
 * name, like every other result field the bridge reads.
 */
export function declaresNothingToSay(output: unknown): boolean {
  return (
    output !== null &&
    typeof output === "object" &&
    (output as Record<string, unknown>).nothing_to_say === true
  );
}

/** PHI-free; one line per held hangup. */
export function hangupHeldMarker(name: string, held: number): string {
  return `[HANGUP HELD] ${name} not dispatched — the model has not spoken since its last tool answer (hold ${held} of ${HANGUP_HOLD_LIMIT}); refused with the instruction to speak first`;
}

/** μ-law 8kHz mono = 8000 bytes/second = 8 bytes per millisecond. */
export const MULAW_BYTES_PER_MS = 8;

/** Fixed grace added ON TOP of the derived playback duration for the
 * final-mark fallback — covers network + Twilio buffering jitter. The
 * variable part of the timeout is always derived from the audio length. */
export const FINAL_MARK_GRACE_MS = 2_000;

/** Time to resume speaking after a completed goodbye exchange. */
export const GOODBYE_GRACE_MS = 6_000;

/** Bounded ceiling on any single call — a connected session that stops
 * conversing must never run forever (sibling-repo zombie-call lesson:
 * 1,138 calls / ~143 hours of billed silence before a ceiling existed). */
export const DEFAULT_MAX_CALL_MS = 10 * 60 * 1000;

/** Dead-air watchdog. Armed only while the AGENT owes the caller sound —
 * from an utterance starting until its audio completes, and from the
 * caller finishing a turn until the agent speaks — fed by every audio
 * delta, and disarmed the moment the caller is talking. A session that
 * stalls mid-utterance, or never responds to an answer, becomes a
 * controlled failure instead of minutes of billed silence under the
 * max-duration ceiling. A caller quietly thinking about a question can
 * never trip it: the clock is cleared when the agent's audio finished
 * cleanly, and disarmed while the caller speaks. */
export const DEFAULT_DEAD_AIR_MS = 30_000;

/**
 * Extra headroom the dead-air window gets while a tool dispatch is in
 * flight. The filing tools' own timeouts are 30 seconds — the exact span
 * of this watchdog — and the window is armed before dispatch() reaches
 * the tool, so an EQUAL window always loses the race to a tool that
 * legitimately exhausts its own timeout: teardown fired first, and the
 * tool's controlled timeout result was discarded by the ended check
 * instead of reaching the model (Codex, PR #227 round 21). Half the
 * budget again covers the dispatch overhead around the tool's own clock
 * plus its settle — a longer bound, still never immunity.
 */
export const TOOL_DISPATCH_GRACE_MS = 15_000;

/**
 * THE SILENCE LADDER — three prompts, then the call ends.
 *
 * Operator, 2026-09-24, describing behaviour he remembers and wants back:
 * *"I've heard the agent speak several times before, I cannot hear you,
 * after the third time, the agent cuts the call. That's how it was and
 * always should be to protect against malicious users, bots and things."*
 * **It does not exist anywhere in this repo** — grepped before building, and
 * the only hits for that phrase are a cue list that detects the CALLER
 * saying it and the scheduling lane's hold filler. It may have lived in the
 * `src/core` pipeline deleted on 2026-09-01, or predate this system.
 *
 * AND IT CLOSES A MEASURED GAP, which is why it goes here rather than in a
 * prompt. `handleResponseDone` used to CLEAR the watchdog once the agent's
 * line was delivered and nothing was owed — deliberately, so *"a caller
 * quietly thinking about a question can never trip it"* — and nothing
 * re-armed it until the caller spoke. So a caller who NEVER speaks was
 * detected by nothing at all: measured over 2026-09-17..23 on the three
 * busiest runtime lanes, of 138 substantive calls whose transcript held no
 * caller line the watchdog fired on **1**, the rest ended `caller_hangup` at
 * 68 seconds average, and two optical calls sat open to the ten-minute
 * ceiling. The clock is no longer cleared there; it is re-armed as the
 * caller's, with a shorter window and a ladder on the end of it.
 *
 * DETERMINISTIC, NOT MODEL-SPOKEN, and that is the v22/v39 reasoning: a line
 * in the prompt is a line the model MAY say, and a protection against bots
 * cannot be optional. `session.speak` puts these words on the wire verbatim,
 * the way the greeting's are.
 *
 * `interruptible: true`, unlike the greeting: the whole purpose is to make a
 * caller talk, so their first syllable must be able to cut it off.
 */
export const SILENCE_PROMPT_LINE = "I'm sorry, I cannot hear you. Are you still there?";

/**
 * HOW MANY TIMES IN A ROW THE AGENT IS ASKED TO CARRY ON (v151).
 *
 * v131 stood the silence ladder down for a caller we have heard, which was
 * right for the caller and removed the only thing that ever broke the silence
 * when the AGENT stalled: a holding line ("Let me make sure the team has your
 * details", "Still with you — one moment") with nothing after it. On
 * 2026-10-29, 14 queue and PCP calls ended on such a line and 10 left no
 * ticket; on 10-28, before v131, the same lines were followed by the ladder's
 * prompt and 0 calls ended on them. When the agent's last line asked the
 * caller nothing, the silence is the agent's, so the runtime asks the AGENT
 * for a turn — never the caller, and nothing is spoken by the runtime. Two in
 * a row, then it stands down as v131 does; the caller speaking resets it.
 */
export const AGENT_STALL_NUDGE_LIMIT = 2;

/** v159: how long an operator call waits for a reply to its opening before
 * the agent carries on. Long enough to answer a question, far short of the
 * silence ladder's window. A judgement, not a measurement. */
export const OPENING_PROCEED_MS = 4_000;

/**
 * A LINE THAT HANDS THE CALLER THE TURN. A question anywhere in it ("What is
 * your date of birth? Take your time."), or a sentence that OPENS with a
 * request to the caller ("Please spell your last name for me.", "Go ahead
 * with your date of birth."). After one of these the silence is the
 * caller's, and the agent is not nudged (Codex P2 on #404).
 *
 * Only sentence-initial, because the same words narrate the agent's own
 * action mid-sentence ("I'll go ahead and file that", "Let me repeat that
 * back"), and reading those as asking would bring back the silence this
 * exists to break (Codex P2, round 4). The two errors are not the same size:
 * a request this misses costs at most two nudges; a narration it matched
 * would cost the caller the call.
 */
const ASKS_THE_CALLER =
  /\?|(?:^|[.!]\s+)(?:please\s+)?(?:spell|repeat|(?:tell|give|share|read)\s+me\s+(?:your|the)\b|go ahead|take your time)/i;

/**
 * How long the caller may say nothing before each prompt.
 *
 * A JUDGEMENT, not a measurement, and nothing in production can inform it
 * yet because nothing has ever counted silence: 12 seconds is long enough
 * that a caller reading a date of birth off a card is not interrupted and
 * short enough that they have not already given up. Three prompts plus the
 * cut is therefore ~48 seconds against the ten-minute ceiling those two
 * optical calls actually reached.
 *
 * `RUNTIME_SILENCE_PROMPT_MS` moves it without a deploy — the
 * `RUNTIME_VAD_THRESHOLD` pattern, and for the same reason: the number to
 * watch is how often a prompt is followed by a caller who was there all
 * along, and that dial is what answers it. Clamped so a typo cannot disarm
 * the ladder or make it fire over the agent.
 */
export const SILENCE_PROMPT_MS = clampSilenceWindow(
  Number(process.env.RUNTIME_SILENCE_PROMPT_MS ?? 12_000),
);

export function clampSilenceWindow(ms: number): number {
  if (!Number.isFinite(ms)) return 12_000;
  return Math.min(60_000, Math.max(5_000, Math.round(ms)));
}

/**
 * Prompts a caller gets before the call ends — the operator's "third time".
 *
 * The cut is the FOURTH expiry: three prompts are spoken and the call ends
 * when the third goes unanswered, which is what his sentence describes.
 */
export const SILENCE_STRIKE_LIMIT = 3;

/**
 * v181 — HOW LONG TWILIO MAY SEND NO CALLER AUDIO BEFORE THE CALL IS OVER.
 *
 * A bidirectional Media Stream delivers the caller's track as a 20 ms frame,
 * fifty a second, for as long as the call is up, silence included: a live
 * call that went ten minutes with nothing voiced still delivered 30,067
 * frames in 601 s (CA2934ce30d26c006d6ed5e3567e7f4eb4, 2026-11-05). When the
 * caller hangs up, Twilio sends a `stop` frame and closes the socket, and
 * either one ends the call here. On four calls in the fourteen days to
 * 2026-11-05 neither arrived: the frames stopped at exactly Twilio's own
 * duration (CA5567f94d1f03a8cc3f39b8032322d873: 3,800 frames, Twilio 76 s)
 * and the bridge sat on a socket that carried nothing until the ten-minute
 * ceiling, recorded `max_duration`. That outcome is "an ending WE caused" to
 * the PCP and after-hours floors (v100), so a hang-up read as one could file
 * a ticket behind a caller who had left.
 *
 * So the frames are the evidence, and their absence is the hang-up. Fifteen
 * seconds is a judgement with a wide margin: a live call is never silent on
 * the wire for even one, so the only way to be wrong is a stream that pauses
 * for fifteen seconds and then resumes, which none of the 14 days shows.
 *
 * `RUNTIME_MEDIA_GAP_MS` moves it without a deploy, clamped to 5–120 s;
 * `0` switches the watchdog off and restores the old behaviour exactly.
 */
export const MEDIA_GAP_MS = mediaGapFromEnv(process.env.RUNTIME_MEDIA_GAP_MS);

export function mediaGapFromEnv(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 15_000;
  const ms = Number(raw);
  if (ms === 0) return 0;
  if (!Number.isFinite(ms)) return 15_000;
  return Math.min(120_000, Math.max(5_000, Math.round(ms)));
}

/** The watchdog looks this many times per gap, so it notices a gap between
 * one and one-and-a-third gaps after the last frame without re-arming a
 * timer on every 20 ms frame. */
const MEDIA_GAP_TICKS = 3;

/**
 * v183 — HOW LONG A HEARD CALLER WHOSE REQUEST IS FILED MAY SAY NOTHING.
 *
 * Operator, 2026-11-06, approving the proposal: once a ticket is filed and
 * the caller has been silent for two minutes, say a sign-off and hang up.
 * v131 stands the silence ladder down for a caller we have heard, so that
 * caller is never told we cannot hear them and never cut by the ladder; the
 * call then stayed open until the caller hung up or the ten-minute ceiling.
 * Measured, live runtime `max_duration` calls 2026-10-23..11-05: 22, and on
 * 5 of them a filing tool had succeeded during the call and the caller then
 * said nothing for five to eight minutes before the ceiling ended it
 * (CA44cc950a5a3a834c3881bbe171889c89, CAacd6dc415476b2105fc16ac11221c4fe,
 * CAcab0f70c9e19a39b387f4275eaa686c2, CA02ad88524f4aaa2f6f7b5efc5cb98b24,
 * CAe2b0a77610d49652ceb23ed9150d4a7f).
 *
 * The silence is counted from the later of the caller's last transcribed
 * words and the moment the agent's last line finished playing, so the agent
 * talking never counts as the caller being silent. Keyed on a transcript, as
 * the ladder is: the VAD fires on a cough and on hold music.
 *
 * `RUNTIME_FILED_SILENCE_MS` moves it without a deploy, clamped to 30 s–9 min;
 * `0` switches it off and restores the old behaviour exactly.
 */
export const FILED_SILENCE_MS = filedSilenceFromEnv(process.env.RUNTIME_FILED_SILENCE_MS);

export function filedSilenceFromEnv(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 120_000;
  const ms = Number(raw);
  if (ms === 0) return 0;
  if (!Number.isFinite(ms)) return 120_000;
  return Math.min(540_000, Math.max(30_000, Math.round(ms)));
}

/**
 * The tools that FILE a request, one per lane: the queue lanes'
 * `file_*_ticket` (the request sweep's own `alreadyFiledByTool` pattern),
 * the after-hours line's `create_ticket`, and PCP's `create_pcp_task` and
 * records tool. A filing counts only when the tool SUCCEEDED (`succeeded`,
 * not `ok`: a refusal is `ok`). `check_open_tickets` is deliberately absent:
 * a caller chasing an existing ticket has filed nothing on this call.
 */
export const FILING_TOOL = /^(?:file_[a-z_]+_ticket|create_ticket|create_pcp_task|handle_patient_medical_records_request)$/;

/**
 * Whether this tool call left a ticket on record. A filing tool that
 * succeeded, OR a tool that failed at its own job and filed the request
 * anyway and says so in its result (Codex P2 on #434): PCP's
 * `handoff_to_pcp` answers `success: false` when the dial fails or is
 * refused, while the ticket it filed — the pre-dial ticket or the fallback
 * task — is on its result as `ticketNumber` and the caller is told so; the
 * after-hours line's refused `escalate_to_human` files its ticket and says
 * `ticket_filed: true` (v80). `fallbackRecorded` is not read: whenever it is
 * true the fallback's number is on `ticketNumber` too. A queue transfer the
 * caller chose files nothing (v87), carries no number, and moves the caller
 * off the line anyway.
 */
export function toolLeftATicket(name: string, succeeded: boolean, output: unknown): boolean {
  const o = output !== null && typeof output === "object" ? (output as Record<string, unknown>) : {};
  // A filing tool can succeed and file nothing: the after-hours line answers a
  // question it fully answered with `success: true, ticketCreated: false`, and
  // the sign-off would then claim a request that does not exist (Codex P2 on #434).
  if (succeeded && FILING_TOOL.test(name)) return o.ticketCreated !== false;
  if (o.ticket_filed === true) return true;
  return name === "handoff_to_pcp" && typeof o.ticketNumber === "string" && o.ticketNumber.trim() !== "";
}

/**
 * A function-call event that arrives AFTER its response's `response.done`
 * has no done ahead of it to say when its batch is complete, so the bridge
 * holds the follow-up for this long after the LAST such event ARRIVES; a
 * sibling arriving inside the window joins the batch and re-arms it instead
 * of earning a second follow-up (Codex P1, #321 round 9 — the v55 gate
 * treated every after-done event as a batch of one, so a fast first dispatch
 * could request the model's turn before its sibling's event had been read
 * off the socket). Siblings of one response come back-to-back on the wire;
 * a quarter of a second is a wide margin, against the thirty seconds of
 * silence the late event used to cost.
 *
 * Measured from the arrival, not the settle (round 13): an end-call in a
 * late batch WAITS on this window to learn that no unseen sibling is still
 * on the socket, and a window that was only armed once every dispatch had
 * settled could never be armed while that end-call was itself pending — the
 * wait would have been forever. The window is a bound on how long the wire
 * takes to deliver adjacent events, and that is a fact about arrivals.
 */
export const LATE_TOOL_BATCH_GRACE_MS = 250;

/** The hangup tools shipped by the Remix agents. Intercepted rather than
 * dispatched — see the TRANSPORT NOTE in the module doc. */
export const DEFAULT_END_CALL_TOOL_NAMES = ["terminate_call", "end_call"];

/**
 * TRANSPORT NOTE — SET_SPOKEN_LANGUAGE. Same shape as the hangup above, and
 * for the same reason: the tool decides, the transport acts.
 *
 * `set_spoken_language` (src/tools/languageTools.ts) normalises and validates
 * the language the model heard, and returns the tag. Retargeting Grok's STT
 * `language_hint` means a `session.update` on the live wire, which only the
 * session can send — so the tool runs like any other and the switch follows
 * ONLY on a result that says it should. A refusal (already speaking it,
 * unreadable) reaches the model verbatim and nothing is sent.
 *
 * Operator instruction 2026-09-03: follow the caller's language mid-stream.
 */
export const DEFAULT_LANGUAGE_TOOL_NAMES = ["set_spoken_language"];

/**
 * DEPLOY MARKER AND LIVE COUNTER. Prints only when a call actually changes
 * language, so its first appearance proves the build carrying this is live and
 * its rate afterwards is how often callers were being ignored before. Carries
 * the language tag and nothing else — never a transcript line, never a name.
 */
export function languageMarker(language: string): string {
  return `[LANGUAGE] switching this call to ${language} — following the caller`;
}

/** The normalized tag a successful set_spoken_language result carries, or
 * undefined when the tool refused. Deliberately strict — an empty or
 * non-string language must not reach the wire as a hint. */
export function languageToSwitchTo(output: Record<string, unknown>): string | undefined {
  if (output.success !== true) return undefined;
  const lang = output.language;
  return typeof lang === "string" && lang.trim() ? lang.trim() : undefined;
}

/** How the call ended. One value per call, recorded exactly once. */
export type CallOutcome =
  | "completed"
  | "caller_hangup"
  | "agent_ended"
  | "transferred"
  | "provider_failure"
  | "dead_air"
  /**
   * Three prompts and the caller never spoke. DISTINCT from `dead_air` on
   * purpose: that one means the AGENT owed something and never delivered it,
   * and folding a silent caller into it would move a number this repo
   * already tracks (the v54 refusal-then-silence count) without the defect
   * behind it moving at all.
   */
  | "caller_silent"
  /**
   * v183: a caller we HAD heard, whose request was filed during the call,
   * said nothing for `FILED_SILENCE_MS`. Distinct from `caller_silent` (a
   * caller never heard, cut by the ladder) and from `agent_ended`, so it is
   * countable from `runtime_outcome` alone. Not a hang-up: the PCP lane's
   * hang-up withdrawal (v100) reads `caller_hangup` and leaves this ticket.
   */
  | "filed_silence"
  | "max_duration";

/**
 * What the dead-air clock is waiting for.
 *
 * `utterance` and `response` are the AGENT's debts and expire into a
 * teardown. `caller` is the opposite: the agent has finished, nothing is
 * owed, and the ball is in the caller's court — that one expires into the
 * silence ladder, which speaks before it ever ends a call.
 */
type DeadAirCause = "utterance" | "response" | "caller";

/** One tool call as the runtime saw it. Names and outcomes only — the
 * runtime never interprets a tool's arguments or its result. */
export interface ToolEvent {
  name: string;
  /**
   * The tool RAN. Not that it worked.
   *
   * `dispatch` answers ok whenever it reached the handler at all — a
   * `missing([...])` refusal comes back `ok: true` with no `error`, because
   * nothing went wrong at the transport. Anything asking "did this tool do
   * its job?" must read `succeeded`, not this.
   */
  ok: boolean;
  /**
   * The tool DID ITS JOB — `ok`, and its own envelope did not say
   * `success: false`.
   *
   * Required, not optional, and that is the point: `alreadyFiledByTool` in
   * the request sweep was written against `ok` and would therefore have read
   * every REFUSED `file_*_ticket` as a filed ticket — skipping the sweep on
   * exactly the calls it exists to recover. Making this a field every
   * producer must fill is what stops the next reader making the same
   * assumption. The bridge already computed the value for the tool ceiling;
   * it just was not written down.
   */
  succeeded: boolean;
  /**
   * The tool reported an EXISTING open ticket for this caller.
   *
   * Only `check_open_tickets` sets it, and it exists because `succeeded` is
   * not the same question. That tool answers `success: true` with
   * `has_open_tickets: false` when the caller has nothing open — so
   * "it ran and worked" says nothing about whether anything was found, and
   * every queue prompt tells the agent to run it before filing. Reading
   * `succeeded` alone would therefore treat an ORDINARY call as a status
   * check (Codex, PR #268 round 2).
   */
  foundOpenTicket?: boolean;
  /**
   * A request-reason id the tool named — `classify_*_request` or
   * `file_*_ticket`. The teardown sweep uses it when the agent captured a
   * reason and then did not file. A number only; never caller text.
   */
  requestReasonId?: number;
  /** ms from call start, so a timeline is readable without timestamps. */
  atMs: number;
  error?: string;
}

/** Everything the finished call leaves behind for the durable record. */
export interface VoiceCallRecord {
  callSid: string;
  streamSid: string;
  /** The lane slug that answered — 'optical', 'surgery', 'no-ivr', … */
  slug: string;
  callerPhone: string;
  dialedNumber: string;
  /** Copied from the context; see VoiceCallContext.direction. */
  direction?: "inbound" | "outbound";
  outcome: CallOutcome;
  /**
   * HOW the caller was moved, on a `transferred` outcome — and therefore
   * whether anything observed a human answering.
   *
   * Warm holds the caller until a person presses a key, so a redirect on that
   * path IS proof. Blind hands them to an ACD and lets go; Rosa's design
   * (2026-09-08) reserves "accepted" for the keypress and gives the blind path
   * `handed_to_queue` -> `queue_answered`/`no_answer` instead, where even
   * `queue_answered` means the ACD picked up and NOT that a person spoke.
   *
   * Undefined means "not recorded", which is read as warm — warm is the
   * per-lane default for every transfer-capable lane but pcp, and treating an
   * unset value as blind would silently zero the transfer metric instead.
   */
  transferMethod?: "warm" | "blind";
  /** CALLER/AGENT lines in spoken order — '' when nothing was said. */
  transcript: string;
  /**
   * Staff-facing call summary, when one already exists. The teardown sweep
   * classifies a missing request reason from this before the raw transcript.
   * Optional so older fixtures still type-check; the live bridge does not
   * write one (grading does, after the sweep).
   */
  summary?: string;
  /** The same lines with the moment each was first written, for
   * `call_turns`. Optional only so older fixtures still type-check; the
   * bridge always sets it. */
  turns?: TranscriptTurn[];
  toolEvents: ToolEvent[];
  /** Agent utterances that completed. The turn count for telemetry. */
  agentTurns: number;
  /** Barge-ins: times the caller talked over the agent. */
  interruptions: number;
  startedAtMs: number;
  endedAtMs: number;
  /** When the caller's first transcribed word arrived, or undefined when
   * nothing was ever transcribed. The cutover gate is measured on the delay
   * from call start to this, so it has to be a real timestamp rather than
   * inferred from the transcript's shape. */
  firstTranscriptAtMs?: number;
  /** When the last transcript of any kind arrived. */
  lastTranscriptAtMs?: number;
  /**
   * What the provider reported this call cost, or undefined when it reported
   * nothing. Undefined leaves the columns NULL on purpose — see CallUsage.
   */
  usage?: UsageTotals;
  /**
   * Every `response.done` on the call as xAI reported it (v273): statuses,
   * the flat token totals, the audio seconds and the last response id.
   * Undefined when no response finished. Goes to `call_events`, not the row.
   */
  providerUsage?: ProviderUsageSummary;
  /** The tool follow-up bookkeeping (v55) — see FollowUpStats. Optional only
   * so older fixtures still type-check; the bridge always sets it. */
  followUps?: FollowUpStats;
  /** End-call tool calls the bridge refused because the model held a tool
   * answer it had not voiced (v56, HANGUP_HOLD_LIMIT). */
  hangupsHeld?: number;
  /** Silence prompts actually SPOKEN to the caller (v65). */
  silencePrompts?: number;
  /** True when the ladder ran out of prompts and ended the call. */
  silenceCut?: boolean;
  /**
   * True when the ladder stands down because the caller has been heard.
   * v72 waited until its prompts were spent; v131 stands down before speaking.
   */
  silenceStoodDown?: boolean;
  /**
   * v151: turns the runtime asked the AGENT for because a caller we had heard
   * went quiet after an agent line that asked them nothing (a stall).
   */
  agentStallNudges?: number;
  /** Deliberate completion after the goodbye grace window. */
  goodbyeGraceHangup?: boolean;
  /** v181: the call ended because Twilio stopped sending caller audio with no
   * stop frame and no socket close (`MEDIA_GAP_MS`). */
  mediaGapHangup?: boolean;
  /** v183: the call ended because a heard caller whose request was filed
   * said nothing for `FILED_SILENCE_MS` (outcome `filed_silence`). */
  filedSilenceHangup?: boolean;
  /** v275: agent utterances cut where provider markup began (`<…>` in the
   * agent's transcript): the stored line stops before it. */
  providerMarkupCuts?: number;
  /** v275: of those, the utterances whose markup the caller may have heard,
   * because their audio was not cut: the markup followed the agent's words
   * (such a line plays its audio whole), or only the wire's completed
   * transcript carried it, after the audio had been sent (reviews of #524).
   * The rest opened with the markup and sent none of their audio. */
  providerMarkupHeard?: number;
  teardownReason?: "goodbye_grace" | "media_gap";
}

/**
 * WHAT HAPPENED TO THE TURN A TOOL RESULT IS OWED (v55, task #146).
 *
 * Read from production, 2026-09-10..16: 9–42 runtime calls a DAY ended in
 * dead air with a filing refusal as the last tool event and the pre-tool
 * filler as the last audible line — the tool answered in milliseconds and
 * the model never spoke again. The follow-up path works on most calls (the
 * ticket readback follows the filler directly 305 times on two days), so it
 * fails on a SUBSET, and no record could say which link: `call_events` has
 * no runtime writer, `call_turns` was empty, the console lines are gone.
 * These four numbers are PHI-free and go to `call_events` at teardown
 * (followUpTelemetry.ts) so tomorrow's SQL can name the link.
 */
export interface FollowUpStats {
  /** Tools that settled owing the model a turn. */
  owed: number;
  /** Follow-up turns actually requested from the wire. */
  requested: number;
  /** Function-call events that arrived with NO response open at the wire —
   * the carrying response's done had already passed. Before v55 each of
   * these waited forever for a done that was never coming. */
  toolCallsAfterDone: number;
  /** True when a follow-up was requested and no response was ever created
   * after it — the call ended waiting on a turn the wire never started. */
  lastUnanswered: boolean;
  /** v165 — follow-up replies whose first audio reached the caller. */
  spokenReplies?: number;
  /** v165 — ms from the follow-up request to the first audio frame sent to
   * the caller: the latest reply's, and the slowest on the call. */
  firstAudioMsLast?: number;
  firstAudioMsMax?: number;
  /** v165 — follow-up replies that finished (response.done) with no audio
   * and no tool call: the EMPTY reply. */
  emptyReplies?: number;
  /** v165 — follow-up replies that finished with no audio but called a
   * tool, whose own follow-up owns the next words. */
  toolOnlyReplies?: number;
  /** v165 — the call ended while a reply the wire HAD started was still
   * without audio: the SLOW reply, with how long it had been waiting. */
  endedAwaitingAudio?: boolean;
  awaitingAudioMsAtEnd?: number;
  /** v275 — follow-ups NOT requested because the agent had just said a
   * goodbye that completed the caller's closing, and every tool answer owed
   * a turn declared it had nothing to say. The goodbye grace ends the call. */
  skippedAfterGoodbye?: number;
}

export interface VoiceCallContext {
  callSid: string;
  streamSid: string;
  slug: string;
  /** Context ONLY. A phone match is a candidate to confirm, never an
   * identity — the agent's own prompt owns what is done with it. */
  callerPhone: string;
  dialedNumber: string;
  /**
   * "outbound" on a call the runtime dialled (src/runtime/outbound/). There,
   * `callerPhone` is the person we rang and `dialedNumber` is the number we
   * rang FROM; the call record turns them back into Twilio's from/to.
   * Absent means inbound, which is every call before the outbound layer.
   */
  direction?: "inbound" | "outbound";
}

/** The narrow session surface the bridge needs. GrokVoiceSession satisfies
 * it structurally; tests substitute a fake with no wire at all. */
export interface BridgeSession {
  appendAudio(base64Audio: string): void;
  /** Returns the number of queued open turns it discarded (a fake may
   * return nothing, read as none). */
  cancelResponse(): number | void;
  sendToolResult(callId: string, ok: boolean, output: Record<string, unknown>): void;
  requestResponse(): void;
  /** A response-gated turn whose content the RUNTIME decides and the model
   * phrases — the guardrail correction is exactly that case. Not used for
   * ordinary turns, where the agent's own prompt must drive. */
  speakNatural(instructions: string): void;
  /** Speak EXACTLY these words. The greeting uses this rather than
   * speakNatural so the practice's opening line is identical on every call
   * and the model has no opportunity to reword it. */
  /** Scripted, verbatim. `interruptible: false` protects a line the caller
   * must hear whole — see `greetingLocked`. */
  speak(text: string, opts?: { interruptible?: boolean }): void;
  close(): void;
  getResponseEpoch(): number;
  /** Whether a response is open at the wire right now (v55): the follow-up
   * after a tool waits for the carrying response's done only when that
   * response is still open when the function-call event arrives. */
  isResponseActive(): boolean;
  /** Retarget the provider's STT `language_hint` mid-call and tell the model
   * to follow the caller. See the TRANSPORT NOTE — SET_SPOKEN_LANGUAGE. */
  setSpokenLanguage(language: string): void;
}

export interface TwilioSocket {
  /** `false` when the frame was dropped (socket not open); void/true = sent.
   * Read only by v165's follow-up telemetry. */
  sendFrame(frame: TwilioOutboundFrame): void | boolean;
  close(): void;
}

export interface VoiceCallBridgeDeps {
  context: VoiceCallContext;
  agent: BoundAgent;
  /**
   * The line the practice answers with, spoken verbatim before the agent
   * takes its first turn. Optional: a lane without one simply opens on the
   * agent's own words, which is what every lane did before this existed.
   */
  greeting?: string | null;
  twilio: TwilioSocket;
  /** The bridge hands its handlers to this factory and the factory returns
   * the session wired to them — the only way the two can be constructed
   * against each other without a settable-handlers mutation seam. */
  createSession: (handlers: BridgeSessionHandlers) => BridgeSession;
  /** Invoked EXACTLY ONCE per call, however many teardown triggers race. */
  onOutcome: (outcome: CallOutcome) => void;
  /** Persist the finished call — fire-and-forget at teardown, with every
   * failure swallowed: losing the record must never break teardown, and
   * teardown never throws. Absent in offline tests. */
  persistCallRecord?: (record: VoiceCallRecord) => Promise<void>;
  /** Hangup tools to intercept. Defaults to DEFAULT_END_CALL_TOOL_NAMES. */
  endCallToolNames?: string[];
  /** Overridable for the same reason endCallToolNames is: tests name their
   * own, and a lane could rename the tool without touching the bridge. */
  languageToolNames?: string[];
  /** The lane's configured spoken language, so a switch to the language the
   * session already uses is refused rather than sent. */
  initialLanguage?: string;
  /**
   * What a tripped output guardrail does. "enforce" (default) cuts the line
   * mid-air and requests a safe replacement — the same interruption the SDK
   * performs on the SIP path, so moving a lane here does not weaken its
   * rules. "log" records the trip and lets the audio play, for measuring a
   * rule's false-positive rate before trusting it with live interruptions.
   */
  guardrailMode?: "enforce" | "log";
  maxCallMs?: number;
  deadAirMs?: number;
  /** The silence ladder's window and its strike count. Injected for tests;
   * the window's production value comes from `SILENCE_PROMPT_MS`. */
  silencePromptMs?: number;
  silenceStrikeLimit?: number;
  /** v159: an outbound call WE placed does not wait in silence after its
   * opening. See `proceedPastOpening`. Patient lanes leave this unset. */
  proceedAfterOpening?: boolean;
  openingProceedMs?: number;
  goodbyeGraceMs?: number;
  /** v181: how long Twilio may send no caller audio before the call is
   * treated as hung up. Injected for tests; production reads `MEDIA_GAP_MS`.
   * 0 switches the watchdog off. */
  mediaGapMs?: number;
  /** v183: how long a heard caller whose request is filed may say nothing.
   * Injected for tests; production reads `FILED_SILENCE_MS`. 0 switches it off. */
  filedSilenceMs?: number;
  /**
   * When the call actually began — the moment the stream was claimed.
   *
   * The bridge is constructed several steps later: after the bounded
   * pre-context lookup, the agent factory's own lookups, and the call-row
   * insert. Twilio is streaming and billing throughout all of it, so
   * starting the clock at construction understates every duration and every
   * tool offset by seconds, and manufactures duration mismatches on short
   * calls (Codex review, PR #227). Defaults to now for direct construction.
   */
  startedAtMs?: number;
  /** Injectable timers for tests. Defaults to global setTimeout/clearTimeout. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /**
   * Override the repeated-failure ceiling. Tests use it to reach the limits
   * without a hundred iterations; production uses the defaults.
   */
  toolCeiling?: Partial<CeilingLimits>;
}

/** Exactly the GrokVoiceSessionHandlers subset the bridge supplies. Kept
 * structural so the bridge does not import the session class. */
export interface BridgeSessionHandlers {
  /** A new response cancels a goodbye even before its first audio delta. */
  onResponseStarted?: () => void;
  onToolCall: (callId: string, name: string, args: Record<string, unknown>) => void;
  onConfigured: () => void;
  onAudioDelta: (base64Audio: string) => void;
  onAgentTranscriptDelta: (delta: string) => void;
  onAudioDone: (transcript?: string) => void;
  /**
   * The provider connection dropped and a reconnect is under way (v263). The
   * line it was speaking, if any, was cut: what reached the caller is
   * recorded as interrupted, and a greeting the drop caught before it was
   * heard in full is armed to be written again when it is said again.
   * Optional: a session that never reconnects never calls it.
   */
  onProviderDrop?: () => void;
  onSpeechStarted: () => void;
  onSpeechStopped: () => void;
  /** The carrying response finished delivering everything — the boundary
   * the post-tool follow-up waits for. */
  /** Carries the raw event: usage rides on it (tokenUsage.ts). */
  onResponseDone: (raw?: unknown) => void;
  onCallerTranscript: (transcript: string, itemId?: string) => void;
  onError: (err: Error) => void;
  onClosed: () => void;
}

export class VoiceCallBridge {
  private readonly session: BridgeSession;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly endCallToolNames: Set<string>;
  private readonly languageToolNames: Set<string>;
  /** What the session is currently listening in. Seeded from the lane's
   * configured language and moved only by a successful switch, so the tool
   * can refuse a no-op instead of the wire carrying a redundant update. */
  private spokenLanguage: string;

  private ended = false;
  private endedOutcome: CallOutcome | null = null;

  /**
   * First-event retry window (v91). A hangup AFTER connect started and
   * BEFORE the first inbound event is a provider stall, not an abandonment
   * — the caller never heard anything. `noteProviderReady` is first-event,
   * not `session.updated`.
   */
  private providerConnecting = false;
  private providerReady = false;

  /**
   * Hangup while the provider socket is open but has not spoken is the
   * stall, not the caller giving up. Both the Twilio `stop` frame and a
   * raw socket close read this — there is no separate stop handler.
   */
  private hangupOutcome(): CallOutcome {
    if (this.providerConnecting && !this.providerReady) return "provider_failure";
    return "caller_hangup";
  }

  noteProviderConnecting(): void {
    this.providerConnecting = true;
  }

  noteProviderReady(): void {
    this.providerReady = true;
  }

  private utteranceSeq = 0;
  /** The utterance currently being spoken, opened by its first audio or
   * transcript delta and closed by its completion. `epoch` is what makes a
   * cancelled utterance's late completion recognisable (module doc). */
  private current: { seq: number; epoch: number; text: string; bytes: number; muted: boolean; audioOff?: boolean; heldAudio?: string[]; heardText?: string; markupHeardPending?: boolean } | null = null;
  /** The response epoch a barge-in cancelled. Everything that epoch emits
   * afterwards is stale: dropped, not forwarded, not recorded. */
  private cancelledEpoch: number | null = null;

  private assistantAudioPlaying = false;
  /**
   * The opening has been spoken — the handshake ran. Guards
   * `handleSessionConfigured` against a second entry; see there for why.
   */
  private opened = false;
  /**
   * The greeting is playing and may not be cut short.
   *
   * `interruptible: false` on the force_message tells the PROVIDER not to
   * stop generating, but the truncation this guards against is ours: on
   * caller speech the bridge cancels the response and sends Twilio a
   * `clear`, which discards whatever of the greeting is still buffered.
   * The provider flag cannot prevent that; only this can.
   *
   * Held until Twilio ECHOES the greeting's mark, because a mark echo is
   * the only ground truth that audio actually reached the caller —
   * `onAudioDone` means the provider finished sending, with the tail still
   * buffered. Unlocking there would leave the last seconds of the greeting
   * discardable, which on the after-hours line is exactly where the
   * recording disclosure sits.
   *
   * Bounded by its OWN timer. An earlier version of this comment claimed
   * the dead-air watchdog covered the window; it does not, and the order in
   * `handleAudioDone` is why — the clock is cleared BEFORE the mark is even
   * sent. A greeting whose mark never echoed would have held the lock for
   * the rest of the call, so no later agent response could be interrupted
   * either. The fallback is derived the way `armFinalMark` derives its own:
   * the audio's playback time plus a grace. Raised by Codex on #240.
   */
  private greetingLocked = false;
  /** The mark whose echo releases `greetingLocked`. */
  private greetingMarkName: string | null = null;
  /** Releases the lock if that echo never arrives. */
  private greetingLockTimer: unknown = null;
  /**
   * The caller finished a turn while the greeting still had the lock.
   *
   * A response is owed to them, but the greeting's remaining audio deltas
   * re-arm the watchdog as `"utterance"`, and its completion then clears the
   * clock — losing the debt. Before the lock existed this could not happen:
   * the caller's speech cancelled the greeting outright, so no further
   * deltas followed. The lock created the window, so the lock carries the
   * debt across it. Raised by Codex on #240.
   */
  private responseOwedFromGreeting = false;
  /**
   * The greeting's scripted text, from the handshake until the utterance
   * carrying it starts playing — or until it is clear no such utterance is
   * coming.
   *
   * `deps.greeting` is spoken verbatim, so unlike every other line on this
   * runtime its words are known before the model produces them, which is what
   * lets its transcript line be written at playback instead of at its mark
   * echo (module doc).
   *
   * Two things retire it unwritten, and between them they cover every way the
   * greeting can fail to reach the caller: `greetingEpoch` refuses audio from
   * any LATER response, and `handleAudioDone` drops it at a completion of its
   * own response — the one case an epoch cannot see, since a second utterance
   * of one response carries the same epoch. A greeting whose audio never
   * played gets no line, the rule every other utterance follows.
   */
  private greetingPending: string | null = null;
  /**
   * The response epoch whose audio may write the greeting's line.
   *
   * `handleSessionConfigured` speaks the greeting and requests nothing else,
   * and at the handshake `speak()` sends immediately rather than queueing —
   * so the greeting IS the first response created after it, one past the
   * epoch observed there. Comparing against that is the only way to tell the
   * greeting's own audio from a later response's.
   *
   * A response superseded before emitting a SINGLE delta never opens an
   * utterance at all, so nothing downstream has a handle on it. Without this
   * the replacement's first audio would write the greeting's line and then
   * swallow its own transcript at that line's mark, because the line is
   * flagged as already committed (Codex, #243).
   */
  private greetingEpoch: number | null = null;
  /**
   * The greeting's line once written: which utterance it belongs to, where it
   * sits in the record, and the exact words it claims.
   *
   * Kept because that line is committed BEFORE its playback is proved. If the
   * audio is then cut — a hangup mid-greeting, a guardrail, a barge-in once
   * the lock has lapsed — the record must say the caller heard only part of
   * it, and the only honest way to say so is to amend the line already there.
   */
  private greetingLine: { seq: number; index: number; text: string } | null = null;
  /** The most recent mark sent, and whether media went out AFTER it: an
   * OLDER mark's echo must not clear the playback flag, or the next
   * barge-in early-returns and the caller is talked over. */
  private latestMarkName: string | null = null;
  private mediaSinceLastMark = false;
  /** Lines whose audio the session finished SENDING but Twilio has not yet
   * confirmed PLAYING. Marks are the only playback ground truth: committing
   * at completion claims full delivery for audio still buffered when a
   * barge-in or hangup cuts it. Committed on echo; downgraded to
   * "[interrupted]" when the window is cut.
   *
   * The greeting rides here too — the mark still gates the lock's release,
   * the interruption accounting and the hangup path — but its line is
   * already in the record, so its entry carries that line's index and the
   * echo writes nothing. Only the transcript write moved. */
  private readonly awaitingMark: Array<{
    name: string;
    text: string;
    /** Set when this line was written at playback start. The echo must not
     * write it again, and a cut amends it rather than appending. */
    committedIndex?: number;
  }> = [];

  private finalMarkName: string | null = null;
  private finalFallbackTimer: unknown = null;
  /** Exposed for tests: the derived fallback duration that was armed. */
  public lastArmedFinalFallbackMs: number | null = null;
  /** The agent's hangup tool ran and its guards allowed the termination. */
  private endRequested = false;
  private ghostHangupRequested = false;
  /** Audio bytes of the most recently COMPLETED utterance, kept so a mark
   * already in flight can be adopted as the final one with a fallback
   * derived from its own audio rather than a constant. */
  private lastCompletedUtteranceBytes = 0;

  /**
   * Audio bytes sent whose playback Twilio has NOT yet confirmed — the upper
   * bound on what is still queued ahead of the newest mark.
   *
   * COUNTED AS THE BYTES ARE FORWARDED (`handleAudioDelta`), which is the only
   * place that survives every way an utterance can end. Two earlier shapes did
   * not, and both were P1s on the same PR:
   *
   *   - `done.bytes` at the arm alone (round 1) saw only the NEWEST utterance,
   *     so a long line followed by a short one armed a window shorter than the
   *     audio still queued ahead of it;
   *   - accumulating at `response.done` (round 2) missed an utterance
   *     SUPERSEDED by a new response epoch, which `openOrGetCurrent` drops
   *     without a completion event although its audio was already sent.
   *
   * `awaitingMark`'s sum is not the answer either: its second push is behind
   * `else if (text)`, so an utterance with audio and no transcript sends a mark
   * and leaves NO entry, and its bytes would be invisible to it.
   *
   * ONLY THE NEWEST MARK'S ECHO CLEARS IT, so an intermediate echo — or audio
   * discarded by a barge-in `clear` — leaves this reading high. That is the
   * safe direction: too patient never speaks over the agent.
   */
  private unechoedAudioBytes = 0;

  private maxCallTimer: unknown = null;
  private deadAirTimer: unknown = null;
  /** WHY the watchdog is armed. 'utterance' = an utterance's audio is
   * owed; 'response' = the caller finished a turn and a new response is
   * owed. The distinction exists for barge-in: a cancelled utterance's
   * completion can arrive after the caller's next turn armed the response
   * clock, and an unconditional clear would disarm exactly the protection
   * that sequence needs. */
  private deadAirCause: DeadAirCause | null = null;
  /**
   * CONSECUTIVE unanswered prompts — the ladder's own position. Reset the
   * moment the caller is actually heard. Once heard, the caller bypasses the
   * ladder for the rest of the call.
   */
  private silenceStrikes = 0;
  /**
   * Prompts SPOKEN on this call, cumulatively, and NEVER reset (Codex P2,
   * #328). The two were one counter, and the reset erased the prompt that
   * WORKED — so a call where the ladder spoke and the caller came back read
   * zero, `followUpEvent` skipped the row on a call that owed no follow-up,
   * and this row's own guard number (prompts on calls that carried on
   * normally, which is the false-positive rate and the window's dial) was
   * unmeasurable by construction. The ladder needs the consecutive count;
   * the instrument needs the total; they are not the same number.
   */
  private silencePrompts = 0;
  private silenceCut = false;
  /**
   * Has this caller EVER been transcribed on this call?
   *
   * OPERATOR RULING, 2026-09-26: "stop cutting calls where the caller has
   * been heard." Measured over the four days the ladder had been live, it cut
   * 13 calls on 2026-09-25 and EIGHT of those were on calls where the caller
   * had already spoken; six of the eight left no ticket of any provenance.
   * Across the days before: 6 harmful of 12 cuts on 09-24, and single
   * instances on the two days before that.
   *
   * WHY A SEPARATE FLAG AND NOT `silenceStrikes === 0`. The strike counter is
   * reset by every caller turn, so at the moment the ladder fires it reads
   * the same (non-zero) value whether the caller has spoken once and stopped
   * or has never spoken at all. The question the ruling turns on is about the
   * WHOLE CALL, so it needs a latch over the whole call. Set from the same
   * transcript event that resets the strikes, and never cleared — the same
   * reasoning `silencePrompts` carries for not being reset.
   */
  private callerEverHeard = false;
  /** See VoiceCallRecord.silenceStoodDown. */
  private silenceStoodDown = false;
  /** v151: agent turns requested after a stall, in a row; reset when the
   * caller is heard. AGENT_STALL_NUDGE_LIMIT bounds it. */
  private stallNudgeStrikes = 0;
  /** v151: the same, cumulatively, for the record. Never reset. */
  private agentStallNudges = 0;
  /**
   * v156: the nudge still waiting for its answer — the response epoch when it
   * was sent, and how many tool follow-ups had been requested by then.
   * `settleStallNudge` reads it at the next `response.done`.
   */
  private stallNudgePending: { epoch: number; followUps: number } | null = null;

  private goodbyeTimer: unknown = null;
  private goodbyeGraceHangup = false;
  /** v181: the media-gap watchdog. Armed by the first caller frame, so a
   * stream that never delivered audio (and every test that sends none) is
   * untouched. */
  private mediaGapTimer: unknown = null;
  private mediaSinceTick = false;
  private emptyMediaTicks = 0;
  private mediaGapHangup = false;
  /** v183: a ticket is on record from this call (`toolLeftATicket`). Latched; never cleared. */
  private ticketFiledOnCall = false;
  private filedSilenceTimer: unknown = null;
  private filedSilenceHangup = false;
  /** v183: when the caller's last non-empty transcript arrived. */
  private lastCallerHeardAtMs: number | undefined;
  /** v183: when the caller's window was last armed — the moment the agent's
   * last line finished playing (or the ladder re-armed after a prompt). */
  private callerWindowArmedAtMs: number | undefined;
  private callerClosing: CallerConclusion | null = null;
  /** The provider item id of the last non-empty caller transcript. */
  private lastCallerItemId: string | null = null;
  private goodbyeEpoch: number | null = null;
  private goodbyeOutputStarted = false;
  private goodbyeResponse: {
    epoch: number;
    conclusion: CallerConclusion | null;
    /** The agent line before this response, for a late caller transcript. */
    previousAgent: string;
    text: string;
    mark: string | null;
    done: boolean;
  } | null = null;

  private readonly transcriptLog = new CallTranscriptLog();
  /** What the provider says this call cost. See tokenUsage.ts. */
  private readonly usage = new CallUsage();
  private readonly toolEvents: ToolEvent[] = [];
  private readonly ceiling: ToolCallCeiling;
  private agentTurns = 0;
  private interruptions = 0;
  private readonly startedAtMs: number;
  /** First and last transcript arrival, for the latency columns. */
  private firstTranscriptAtMs: number | undefined;
  private lastTranscriptAtMs: number | undefined;

  constructor(private readonly deps: VoiceCallBridgeDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.endCallToolNames = new Set(deps.endCallToolNames ?? DEFAULT_END_CALL_TOOL_NAMES);
    this.languageToolNames = new Set(deps.languageToolNames ?? DEFAULT_LANGUAGE_TOOL_NAMES);
    this.spokenLanguage = deps.initialLanguage ?? "en";
    this.startedAtMs = deps.startedAtMs ?? Date.now();
    this.ceiling = new ToolCallCeiling(deps.toolCeiling ?? {});

    this.session = deps.createSession({
      onResponseStarted: () => this.handleResponseStarted(),
      onToolCall: (callId, name, args) => this.handleToolCall(callId, name, args),
      onConfigured: () => this.handleSessionConfigured(),
      onAudioDelta: (b64) => this.handleAudioDelta(b64),
      onAgentTranscriptDelta: (delta) => this.handleAgentTranscriptDelta(delta),
      onAudioDone: (transcript) => this.handleAudioDone(transcript),
      onProviderDrop: () => this.handleProviderDrop(),
      onSpeechStarted: () => this.handleCallerSpeechStarted(),
      onSpeechStopped: () => this.handleCallerSpeechStopped(),
      onResponseDone: (raw) => this.handleResponseDone(raw),
      onCallerTranscript: (text, itemId) => {
        if (this.ended) return;
        this.noteTranscript("caller");
        // HEARD — for the rest of the call, whatever happens next. This is the
        // latch the operator's 2026-09-26 ruling turns on; see the field.
        if (text.trim()) {
          // v314: the caller's own Spanish, for filing routes (callLanguage.ts).
          noteCallerLine(this.deps.context.callSid, text);
          this.callerEverHeard = true;
          // v183: the caller spoke, so the silence a filed call ends on is over.
          this.lastCallerHeardAtMs = Date.now();
          this.clearFiledSilence();
          // A request can arrive while a previously allowed ghost hangup is
          // waiting for playback. Revoke both its mark and fallback timer.
          if (this.ghostHangupRequested) this.cancelRequestedHangup();
        }
        // HEARD, so the LADDER's strikes are cleared — and only the strikes.
        // `silencePrompts` is the cumulative count and is deliberately not
        // touched: a prompt that brought a caller back is the single most
        // useful thing this instrument records, and resetting it erased
        // exactly that (Codex P2, #328).
        //
        // Deliberately keyed on a transcript rather than on `speech_stopped`:
        // the VAD fires on a cough and on hold music, and a ladder reset by
        // noise is a ladder a dialler can hold open for ever.
        if (text.trim()) {
          this.silenceStrikes = 0;
          this.stallNudgeStrikes = 0;
          // The caller took the turn back; the nudge has nothing left to answer.
          this.stallNudgePending = null;
        }
        // Straight through, greeting or no greeting. Where the greeting's own
        // line sits was settled when its audio started, so there is no
        // "before or after it" left to decide here — which is the point:
        // deciding it here, and at four other points, was PR #241.
        const turnBefore = this.lastCallerLineIndex();
        this.transcriptLog.callerCompleted(text, itemId);
        // Goodbye detection reads the caller text the log RETAINED, after its
        // item-aware replace/keep rules, against that line's own predecessor
        // (Codex P2s, #396): a cumulative re-emission ("Thank" then "Thank
        // you") keeps the agent's question, a shorter re-emission cannot
        // turn a kept request into a goodbye, and re-emitting the same
        // concluding turn does not cancel the goodbye it already started.
        if (text.trim()) {
          const turn = this.lastCallerLineIndex();
          // Same turn by the provider's item identity when it has one (the
          // log opens a new line once a playback mark commits the agent's
          // reply), else by the log's own line.
          const sameTurn = itemId
            ? itemId === this.lastCallerItemId
            : turn >= 0 && turn === turnBefore;
          if (itemId) this.lastCallerItemId = itemId;
          // v217: the agent's line count when the caller last TOOK A TURN, so a
          // bookkeeping answer can tell whether they have had a reply yet. Only
          // a new turn moves it: Grok re-emits a caller item's cumulative
          // transcript, sometimes after the agent's reply has played, and a
          // re-emission is not the caller speaking again (Codex P1 on #463).
          if (!sameTurn) {
            this.agentLineSeqAtCallerLine = this.agentLineSeq;
            // A new caller turn after a tool answer, with no agent line since:
            // the caller is owed a reply, so a later end-call is held exactly
            // as v56 holds it. For most answers the hold is already set; this
            // restores it after a `nothing_to_say` answer the guard let
            // through (the review of #463, on a caller who says "Wait, one more
            // thing" between `record_call_outcome` and `end_call`).
            if (this.toolAnswerSeq === this.agentLineSeq) this.unvoicedToolAnswerSeq = this.agentLineSeq;
          }
          const retained = turn >= 0 ? this.transcriptLog.lines[turn].slice(8) : text;
          this.callerClosing = this.callerClosingFromLog(text);
          const late = this.goodbyeResponse;
          const lateConclusion = late ? callerConclusion(retained, late.previousAgent) : null;
          if (late && late.conclusion === null && lateConclusion) {
            // The transcript of the turn this response answers, arriving late.
            late.conclusion = lateConclusion;
            this.armGoodbyeGrace();
          } else if (!(late && sameTurn && late.conclusion !== null && lateConclusion)) {
            this.cancelGoodbye();
          }
        }
        /**
         * THE ONE PLACE THE CALLER'S OWN WORDS CAN REACH THE FILING TOOLS.
         *
         * On 2026-09-08 the date-of-birth gate refused 75 substantive queue
         * calls and 53 of them filed nothing — and on 75 of 75 the model sent
         * no `date_of_birth` argument at all (`dobShape` reads "(none)"), while
         * in 51 the caller's transcribed words contain the answer. The record
         * had it and only this class could see it. See spokenDob.ts.
         *
         * The whole record, every time, because a caller turn is REPLACED in
         * place as its cumulative transcript is re-emitted — posting one line
         * would store their first partial words instead of their final ones.
         * A post that finds no date leaves the cache alone. A post whose
         * latest ask window is an attempted date the parser refused deletes
         * the entry — a wrong birthday filed is worse than a missing one.
         */
        noteSpokenDob(this.deps.context.callSid, this.transcriptLog.lines);
        /**
         * RULE ZERO 2a, through the same seam and for the same reason: the
         * caller's answer to "are you a new patient or an existing patient?"
         * decides whether `lookup_patient` looks at all (operator ruling,
         * 2026-09-19), and only this class can see what they said. The whole
         * record every time, so a later correction lands — see
         * spokenPatientStatus.ts for the window rule and why it is not a sweep.
         */
        notePatientStatus(this.deps.context.callSid, this.transcriptLog.lines);
        /**
         * WHAT THE CALLER SAID, FOR THE AFTER-HOURS ESCALATION GATE (v99).
         *
         * The gate refuses symptoms the caller never described and, since the
         * operator's 2026-10-19 ruling, a provider call the caller never
         * identified. Both read symptomCorroboration's ledger, and only the
         * old core fed it, so on this pipeline both found no caller speech and
         * failed open from the day the after-hours line moved here
         * (2026-10-01). The whole record every time, like the two above.
         */
        noteCallerTranscript(this.deps.context.callSid, this.transcriptLog.lines);
        /**
         * HOW AND WHERE THE RECORDS GO, FOR `file_records_ticket` (v232). The
         * tool asks the method and the destination once each, and the model
         * re-sends its first arguments after the caller answers, so the
         * answer never reached the ticket: 19 of the 25 records-lane tickets
         * that said "Delivery: NOT CAPTURED" over 2026-11-09..13 were callers
         * who had said one method. The whole record every time, like the
         * three above; see spokenRecordsDelivery.ts for what is read.
         */
        noteRecordsDelivery(this.deps.context.callSid, this.transcriptLog.lines);
        /**
         * THE CALLBACK NUMBER THE CALLER GAVE, AND WHETHER IT WAS READ BACK
         * (v313, VA-95600 / VA-95912). The four queue tools ask for a
         * read-back before filing and prefer the stated number to the caller
         * ID (callbackConfirm.ts). The whole record every time, like the four
         * above; see spokenCallback.ts for what is read.
         */
        noteSpokenCallback(this.deps.context.callSid, this.transcriptLog.lines);
      },
      onError: (err) => this.handleSessionFailure(err),
      onClosed: () => this.handleSessionClosed(),
    });

    this.maxCallTimer = this.setTimer(
      () => this.teardown("max_duration"),
      deps.maxCallMs ?? DEFAULT_MAX_CALL_MS,
    );
  }

  getSession(): BridgeSession {
    return this.session;
  }

  getOutcome(): CallOutcome | null {
    return this.endedOutcome;
  }

  /** The spoken record so far — CALLER/AGENT lines in order. */
  getTranscript(): string {
    return this.transcriptLog.render();
  }

  /** Timed turns for in-memory live-call polling. */
  getTranscriptTurns(): TranscriptTurn[] {
    return this.transcriptLog.turns();
  }

  // ── Twilio -> bridge ─────────────────────────────────────────────────

  handleTwilioFrame(frame: TwilioInboundFrame): void {
    if (this.ended) return;
    switch (frame.event) {
      case "media":
        // Caller audio: base64 μ-law pass-through, no transcoding.
        //
        // NOT COUNTED HERE. The caller-audio instrument counts at the SOCKET
        // (`voiceRuntime`), because the bridge sees only the frames that
        // survived the pre-bridge hold — and a frame that hit this server and
        // was dropped there is precisely what the instrument must not report
        // as a line nobody spoke into (Codex P2, #327).
        this.session.appendAudio(frame.media.payload);
        this.noteCallerFrame();
        break;
      case "mark":
        this.handleTwilioMark(frame.mark.name);
        break;
      case "stop":
        this.teardown(this.hangupOutcome());
        break;
      case "connected":
      case "start":
        // connected precedes start; start is consumed by the server glue
        // that constructs this bridge. Nothing to do here.
        break;
    }
  }

  /** Raw WebSocket close without a stop frame = the caller (or Twilio) is
   * gone. Same single teardown path. */
  handleSocketClosed(): void {
    this.teardown(this.hangupOutcome());
  }

  /**
   * v181: a caller frame arrived. The first one arms the watchdog; every one
   * after it only flips a flag, so a frame costs one assignment and the timer
   * is re-armed once per tick rather than fifty times a second.
   */
  private noteCallerFrame(): void {
    this.mediaSinceTick = true;
    if (this.mediaGapTimer === null && !this.ended) this.armMediaGapTick();
  }

  private armMediaGapTick(): void {
    const gapMs = this.deps.mediaGapMs ?? MEDIA_GAP_MS;
    if (gapMs <= 0 || this.ended) return;
    const tickMs = Math.ceil(gapMs / MEDIA_GAP_TICKS);
    this.mediaGapTimer = this.setTimer(() => {
      this.mediaGapTimer = null;
      if (this.ended) return;
      if (this.mediaSinceTick) {
        this.mediaSinceTick = false;
        this.emptyMediaTicks = 0;
      } else {
        this.emptyMediaTicks += 1;
      }
      if (this.emptyMediaTicks >= MEDIA_GAP_TICKS) {
        // No `stop` frame and no socket close, and nothing on the wire for a
        // whole gap: Twilio has ended the call. The SAME outcome a stop frame
        // or a close would have produced (`hangupOutcome`), so a hang-up
        // stays a hang-up and a transfer in flight stays a transfer.
        this.mediaGapHangup = true;
        console.warn(
          `[bridge] ${this.deps.context.callSid}: no caller audio from Twilio for ${Math.round(
            (tickMs * MEDIA_GAP_TICKS) / 1000,
          )} s and no stop frame or socket close — the call has ended; ending it as the caller's hang-up`,
        );
        this.teardown(this.hangupOutcome(), "media_gap");
        return;
      }
      this.armMediaGapTick();
    }, tickMs);
  }

  /** For the server glue: a session that failed before/while connecting
   * (the Grok WebSocket never opened) uses the same failure path as a
   * mid-call error. */
  failSession(err: Error): void {
    this.handleSessionFailure(err);
  }

  private handleTwilioMark(name: string): void {
    // A mark echo is ground truth that everything sent BEFORE it played to
    // the caller: commit the held AGENT lines up to and including it.
    if (this.awaitingMark.some((e) => e.name === name)) {
      while (this.awaitingMark.length > 0) {
        const head = this.awaitingMark.shift()!;
        // The greeting's line went in when its audio started; this echo only
        // confirms what it already claimed. Writing it again would record the
        // opening twice — but this IS where its delivery is proved, and a
        // caller turn open across it has to be told so.
        if (head.committedIndex === undefined) this.transcriptLog.agentLine(head.text);
        else this.transcriptLog.agentLineDelivered();
        if (head.name === name) break;
      }
    }
    // Playback is over only if this echo is the NEWEST mark sent and no
    // media went out after it — an older utterance's echo while a queued
    // one is playing proves nothing about current audio.
    if (name === this.latestMarkName && !this.mediaSinceLastMark) {
      this.assistantAudioPlaying = false;
      // Everything sent has now played, so nothing is queued ahead.
      this.unechoedAudioBytes = 0;
      // AND THIS IS WHERE THE CALLER'S SILENCE ACTUALLY BEGINS (v65). The
      // window armed at `response.done` carries the whole line's duration as
      // a safe upper bound on what was still buffered; here Twilio has proved
      // the audio landed, so the clock restarts from the true moment the
      // caller was left holding the turn. Only when the caller's clock is the
      // one running: an agent debt (a pending tool, a response owed) is not
      // this timer's business and must not be extended by a playback echo.
      if (this.deadAirCause === "caller") this.armDeadAir("caller");
      // A response may finish before OR after this playback confirmation.
      if (this.goodbyeResponse?.mark === name && this.goodbyeResponse.done) this.armGoodbyeGrace();
    }
    // The greeting reached the caller in full. Barge-in works normally from
    // here — this protects the opening, not the conversation.
    if (this.greetingMarkName !== null && name === this.greetingMarkName) {
      this.releaseGreetingLock();
    }
    if (this.finalMarkName !== null && name === this.finalMarkName) {
      // Ground truth: the final utterance actually played to the caller.
      this.teardown(this.endRequested ? "agent_ended" : "completed");
    }
  }

  // ── Session -> bridge ────────────────────────────────────────────────

  private handleSessionConfigured(): void {
    if (this.ended) return;
    // ONCE PER CALL. The practice picks up the phone one time.
    //
    // `GrokVoiceSession` now only reports the handshake here, so this is
    // defence in depth rather than the fix — but it is the invariant stated
    // where the opening actually happens, so no future caller of
    // `onConfigured` can reopen a call that is already underway. The harm is
    // not only the repeated words: the greeting is spoken LOCKED
    // (`greetingLocked`), so a replay also takes barge-in away from a caller
    // mid-conversation. Measured on Spanish callers, 2026-09-04 — see
    // `handshakeConfirmed` in grokSession.ts.
    if (this.opened) return;
    this.opened = true;
    // The handshake landed. Two turns, in this order.
    //
    // First the practice's own greeting, spoken VERBATIM — scripted, not
    // generated, so it is the same sentence on every call and the model
    // cannot reword it. It comes from the agent's config rather than from
    // here, so there is still one source of truth for what the practice
    // says when it picks up the phone.
    //
    // This is not a nicety. The SIP path plays that greeting before the
    // agent takes over, and the queue prompts are written on that premise —
    // optical's says "Your greeting has already played. Do NOT greet again.
    // Go straight to confirming: Am I speaking with …?". This runtime never
    // played it, so the agent obeyed an instruction whose premise was false
    // and every call opened cold on the caller's own name (operator, three
    // calls, 2026-08-31). The greeting also covers the caller-ID lookup:
    // it is speaking while the 1.5s pre-context window runs.
    // and then NOTHING. The greeting ends in a question the CALLER answers —
    // "How can I help you today?", or for a recognised caller the confirm
    // that personalisation swapped in — so the next voice is theirs.
    //
    // Requesting an agent turn here was wrong twice over: it speaks a second
    // opening over a question already asked, and on PCP it takes a turn
    // before the call purpose its greeting just requested has been given
    // (Codex review, PR #240). The watchdog concern that argued for owing a
    // turn goes with it: after a delivered line with nothing owed, clearing
    // the window is correct, and a caller taking their time to answer must
    // never trip it.
    //
    // Only a lane with NO greeting needs the agent to open, and it gets the
    // turn it always got.
    if (this.deps.greeting) {
      // A greeting that ASKS something leaves the caller holding the turn,
      // which is the whole reason nothing is requested after it. A
      // DECLARATIVE one ("Thank you for calling Azul Vision.") leaves nobody
      // holding it: the agent is not speaking and the caller was not asked,
      // and once this line completes the watchdog clears because a delivered
      // line owes nothing — so the call sits silent to the ten-minute
      // ceiling. `welcome_greeting` is free text and the admin field does
      // not require a question, so this is a greeting someone can simply
      // save. The agent takes its own turn after one (Codex, #240).
      if (!/\?\s*$/.test(this.deps.greeting.trim())) {
        this.followUpOwed = true;
      }
      // LOCKED. A caller who says "hello" over the opening must not be able
      // to truncate it: on the after-hours line it carries the closed-office
      // notice, the 911 direction and the recording disclosure, and
      // noIvrAgent requires the whole thing before anything else. The
      // operator asked for the same thing in the same words — the greeting
      // should not be barge-able (2026-08-31).
      this.greetingLocked = true;
      // Its words are known NOW, so the record does not have to wait for
      // them — see `greetingPending` and the module doc. Read the epoch
      // BEFORE speaking: the response `speak()` is about to create is the
      // next one, and only its audio may write that line.
      this.greetingPending = this.deps.greeting;
      this.greetingEpoch = this.session.getResponseEpoch() + 1;
      this.session.speak(this.deps.greeting, { interruptible: false });
    } else {
      // No per-response instructions: `response.instructions` OVERRIDES the
      // session's, so words here would switch the agent's prompt and the
      // knowledge pack off for the caller's first sentence.
      this.session.requestResponse();
    }
    this.armDeadAir("response");
  }

  /** Opens the current utterance on its first event, whichever arrives
   * first — audio delta or transcript delta. Returns null when the event
   * belongs to a cancelled epoch (stale). */
  private openOrGetCurrent(): { seq: number; epoch: number; text: string; bytes: number; muted: boolean; audioOff?: boolean; heldAudio?: string[]; heardText?: string; markupHeardPending?: boolean } | null {
    const epoch = this.session.getResponseEpoch();
    if (this.cancelledEpoch !== null && epoch === this.cancelledEpoch) return null;
    // Also supports sessions that report only audio/transcript events.
    if (this.goodbyeEpoch !== epoch) this.handleResponseStarted();
    if (!this.goodbyeOutputStarted) {
      this.goodbyeOutputStarted = true;
      // Capture the latest caller conclusion at the first output: its
      // transcript may have arrived after response.created. Once output
      // starts, later caller events revoke this response's eligibility.
      // Tracked even without a conclusion yet: the caller's transcript can
      // complete after this output starts (Codex P2, #396). Caller speech
      // since then cancels this tracking, so only that late turn can fill it.
      this.goodbyeResponse = {
        epoch, conclusion: this.callerClosing, previousAgent: this.lastAgentLine(),
        text: "", mark: null, done: false,
      };
    }
    if (this.current && this.current.epoch !== epoch) {
      // The previous utterance never completed (it was superseded without
      // a completion event). Its audio is finished either way; drop it
      // rather than attributing its words to this response.
      //
      // If it was the GREETING and it had already started playing, its line
      // is in the record claiming the whole thing was spoken when only the
      // beginning was — and no mark was ever sent, so `awaitingMark` holds
      // nothing to correct it with. This is the last moment the line can be
      // reached at all: `recordCutLine` matches the greeting by utterance
      // sequence, and the sequence is about to move on (Codex, #243).
      const startedGreeting = this.greetingLine;
      if (startedGreeting !== null && this.current.seq === startedGreeting.seq) {
        this.transcriptLog.amendAgentLine(
          startedGreeting.index,
          `${startedGreeting.text} [interrupted]`,
        );
        // Words the caller heard, committed — so the tail is measured from
        // here, the same invariant the barge-in and teardown cuts follow.
        this.noteTranscript("agent");
        this.noteAgentWords();
      }
      this.current = null;
    }
    if (!this.current) {
      this.utteranceSeq += 1;
      this.current = { seq: this.utteranceSeq, epoch, text: "", bytes: 0, muted: false };
    }
    return this.current;
  }

  private handleAgentTranscriptDelta(delta: string): void {
    if (this.ended) return;
    const current = this.openOrGetCurrent();
    if (!current) return;
    // The agent has begun answering, so what is owed is now THIS
    // utterance's audio, not a response. The scheduling bridge set this at
    // render time, when the renderer handed it the line; here the wire is
    // the first sign a response exists at all.
    this.armDeadAir("utterance");
    if (current.muted) {
      // v275 (#524 review, round 7): a line whose words came first plays its
      // audio whole, so what the caller hears is the WHOLE streamed text, tag
      // and all, not the words before the tag that the record keeps. The
      // output guardrails keep reading that whole text until the line ends.
      // A line that opened with the tag sends no audio, so nothing after the
      // tag can reach the caller and nothing is checked.
      if (!current.audioOff && current.heardText !== undefined) {
        current.heardText += delta;
        this.checkGuardrails({ seq: current.seq, epoch: current.epoch, text: current.heardText });
      }
      return;
    }
    current.text += delta;
    /**
     * v275: PROVIDER MARKUP IS NEVER THE AGENT'S WORDS (providerMarkup.ts).
     * From the first tag on, the utterance's text stops here. Its audio is cut
     * only where the cut is exact: a line that OPENS with the tag has no words
     * of the agent's in it, so none of its audio is sent (handleAudioDelta).
     * A line whose words came first plays its audio whole, as before v275:
     * xAI sends a sentence's transcript BEFORE its audio and keeps sending that
     * audio after the next delta (probed 2026-11-26, synthetic lines: on
     * "Great, have a good day! <turn_end>" about 70% of the goodbye's audio
     * arrived after the tag's own delta, and a delta can carry the words and
     * the tag together), so where the words end in the audio is not known.
     * An estimate from the character count was tried and drew opposite review
     * findings: too short for a number read back (1 line in the 30 days to
     * 2026-11-26), too long for a tag read aloud (0 lines). Operator,
     * 2026-11-26, chose the exact cut. Audio already sent cannot be recalled,
     * and a Twilio `clear` would also drop the clean words before the tag
     * (often the goodbye), so none is sent.
     */
    const at = providerMarkupIndex(current.text);
    if (at >= 0) {
      const heard = current.text;
      current.text = current.text.slice(0, at);
      // Words first: the audio plays whole, so the guardrails read everything
      // the caller hears, the text after the tag included (#524 review,
      // round 7), and keep reading it on the deltas that follow (above).
      if (current.text.trim()) {
        current.heardText = heard;
        this.checkGuardrails({ seq: current.seq, epoch: current.epoch, text: heard });
      }
      // Audio held while the line was only "<" (below) stays unsent: a held
      // line has no words before its tag, so it is cut here, and audioOff
      // drops whatever was held (handleAudioDelta reads it first).
      if (!current.text.trim()) current.audioOff = true;
      this.muteForMarkup(current, "stream");
      return;
    }
    // A line whose text so far is only "<" (or "</") may be the start of a tag
    // split across deltas: its audio waits until the text says which, so a
    // line that opens with markup sends none of it (Codex P2 on #524).
    if (providerMarkupMayOpen(current.text)) {
      current.heldAudio ??= [];
      return;
    }
    this.releaseHeldAudio(current);
    this.checkGuardrails(current);
  }

  /** v275: send audio held while an utterance's text was only the opening of
   * a possible tag, once the text shows it is not one. */
  private releaseHeldAudio(utterance: { heldAudio?: string[] }): void {
    const held = utterance.heldAudio;
    if (!held) return;
    utterance.heldAudio = undefined;
    for (const chunk of held) this.handleAudioDelta(chunk);
  }

  /** Utterance sequences already checked-and-tripped, so one violation is
   * one interruption, not one per remaining delta. */
  private trippedUtterances = new Set<number>();
  /** A logged verdict deduplicates that rule only. Other rules, including
   * enforcing privacy rules, must still inspect this utterance's later text. */
  private loggedGuardrailTrips = new Map<number, Set<string>>();

  /**
   * Run the agent's own output guardrails over the text spoken so far.
   *
   * Checked on every delta rather than at completion because audio streams
   * AHEAD of this transcript: by the time the line is complete the caller
   * has heard most of it. Each check sees the full accumulated text, so a
   * violation that spans deltas is still caught.
   *
   * The verdict is asynchronous, so it is epoch-guarded like everything
   * else on this wire: a verdict landing after a barge-in already cancelled
   * the response — or after the next response began — must not cancel the
   * NEW line. Same stale-utterance discipline as audio and completions.
   */
  private checkGuardrails(current: { seq: number; epoch: number; text: string }): void {
    const guardrails = this.deps.agent.guardrails;
    if (guardrails.length === 0 || this.trippedUtterances.has(current.seq)) return;
    const { seq, epoch, text } = current;
    for (const guardrail of guardrails) {
      if (this.loggedGuardrailTrips.get(seq)?.has(guardrail.name)) continue;
      void guardrail
        .execute({ agentOutput: text })
        .then((verdict) => {
          if (!verdict.tripwireTriggered || this.ended) return;
          if (this.trippedUtterances.has(seq)) return;
          if (this.current?.seq !== seq || this.current.epoch !== epoch) return;
          if (this.deps.guardrailMode === 'log' && !guardrail.alwaysEnforce) {
            const logged = this.loggedGuardrailTrips.get(seq) ?? new Set<string>();
            if (logged.has(guardrail.name)) return;
            logged.add(guardrail.name);
            this.loggedGuardrailTrips.set(seq, logged);
          } else {
            this.trippedUtterances.add(seq);
          }
          this.handleGuardrailTrip(guardrail);
        })
        .catch((err) => {
          // A broken guardrail must not take the call down — but a rule that
          // stopped running is a silent safety regression, so it is loud.
          console.error(
            `[bridge] output guardrail '${guardrail.name}' threw and is NOT protecting this call:`,
            err,
          );
        });
    }
  }

  /**
   * The line the caller was hearing violated one of the agent's own safety
   * rules. In "enforce" (the default), this is the SIP path's behaviour on
   * this transport: cut it mid-air and ask the agent for a safe replacement.
   *
   * The cut reuses the barge-in's exact bookkeeping — cancel the epoch,
   * clear Twilio's buffer, mark what was partially heard — because it IS an
   * interruption; the only difference is who interrupted.
   */
  private handleGuardrailTrip(guardrail: { name: string; policyHint?: string; alwaysEnforce?: boolean }): void {
    if (this.deps.guardrailMode === "log" && !guardrail.alwaysEnforce) {
      console.error(`[bridge] GUARDRAIL TRIPPED (log mode, audio not cut): ${guardrail.name}`);
      return;
    }
    console.error(`[bridge] GUARDRAIL TRIPPED, cutting the line: ${guardrail.name}`);
    this.cancelGoodbye();
    // Same invariant as the barge-in and teardown cuts: words the caller
    // heard, committed, move the clock. The cancelled response's own
    // completion cannot — it is discarded by the epoch check — and if the
    // safe replacement never completes either (the caller hangs up on it),
    // nothing else in the call would stamp a transcript that plainly has
    // caller-audible agent words in it (Codex, #243).
    if (this.recordCutLine(`[cut by guardrail: ${guardrail.name}]`)) {
      this.noteTranscript("agent");
      this.noteAgentWords();
    }
    this.awaitingMark.length = 0;
    this.cancelledEpoch = this.session.getResponseEpoch();
    this.current = null;
    // A goodbye that violated a safety rule did not finish either: the armed
    // hangup is revoked exactly as a barge-in revokes it, and the agent must
    // re-request termination through its own guards.
    this.endRequested = false;
    this.finalMarkName = null;
    if (this.finalFallbackTimer !== null) {
      this.clearTimer(this.finalFallbackTimer);
      this.finalFallbackTimer = null;
    }
    this.cancelSessionResponse();
    this.discardBufferedAudio();
    // The replacement turn. Content decided here, phrasing left to the
    // model — the case speakNatural exists for. The rule's own policyHint
    // is the instruction, so each guardrail corrects in its own terms.
    this.openingTurn = null;
    this.session.speakNatural(
      `Your previous reply was stopped by a safety rule: ${
        guardrail.policyHint ?? guardrail.name
      } Give the caller a brief, safe replacement for what you were saying — do not repeat the ` +
        `removed statement or mention that anything was blocked; offer to take their request ` +
        `for the care team instead.`,
    );
  }

  private handleAudioDelta(base64Audio: string): void {
    if (this.ended) return;
    const current = this.openOrGetCurrent();
    // Stale audio from a cancelled response is DROPPED, not forwarded:
    // Twilio was just told to `clear`, and pushing the tail of the
    // cancelled line straight back is the one thing `clear` exists to
    // prevent.
    if (!current) return;
    // v275: audio of an utterance that opened with a provider tag is the
    // markup's, not the agent's words (see handleAgentTranscriptDelta); it is
    // not sent. The utterance is still owed its completion, so the stall clock
    // keeps running.
    if (current.audioOff) {
      this.armDeadAir("utterance");
      return;
    }
    // Held while the text is only the opening of a possible tag (see
    // handleAgentTranscriptDelta); the next delta or the completion decides.
    if (current.heldAudio) {
      current.heldAudio.push(base64Audio);
      this.armDeadAir("utterance");
      return;
    }
    // The opening's answer has spoken only once its audio is sent: audio of a
    // line that opened with markup is not sent, and audio held while the text
    // is only "<" is not sent yet (released audio comes back through here),
    // so neither counts as the agent answering (#524 review, round 8).
    if (this.openingTurn?.answerEpoch === current.epoch) this.openingTurn.answerSpoke = true;
    const forwarded = Buffer.from(base64Audio, "base64").length;
    current.bytes += forwarded;
    if (current.markupHeardPending && forwarded > 0) {
      current.markupHeardPending = false;
      this.providerMarkupHeard += 1;
    }
    // AND THE CALLER'S SILENCE BOUND COUNTS IT HERE, at the moment it is handed
    // to Twilio, NOT when its utterance completes (Codex P1, #328 round 3). An
    // utterance superseded by a new response epoch is dropped by
    // `openOrGetCurrent` WITHOUT a completion event, and its audio was already
    // sent — so accumulating at `response.done` missed it entirely and the next
    // completion armed a window shorter than the audio still queued. Counting
    // as forwarded makes completion irrelevant: every byte the caller might
    // still be hearing is counted exactly once, however its utterance ended.
    //
    // Audio from a cancelled epoch never reaches this line (`!current` returns
    // above), which is correct — it is not forwarded, so it cannot be queued.
    this.unechoedAudioBytes += forwarded;
    // PLAYBACK BEGINS HERE — and for the greeting that is when its line is
    // written. Its words are scripted, so none of them is waiting on the
    // wire, and this is the one moment that sits in its true place among the
    // caller's events. Every other line still waits for its mark echo,
    // because for every other line the mark is the only proof the words were
    // spoken at all.
    if (this.greetingPending !== null) {
      if (current.epoch !== this.greetingEpoch) {
        // A response past the greeting's is speaking, so the greeting's own
        // never reached audio: drop it rather than let these bytes write its
        // line and swallow the words they are actually carrying.
        this.greetingPending = null;
      } else {
        const text = this.greetingPending;
        this.greetingPending = null;
        // `openingLine`, not `agentLine`: it must not close a caller turn
        // that is still open, or a cumulative re-emission of that same turn
        // appends on the far side of the greeting instead of refining in
        // place.
        this.greetingLine = {
          seq: current.seq,
          index: this.transcriptLog.openingLine(text),
          text,
        };
      }
    }
    this.assistantAudioPlaying = true;
    this.mediaSinceLastMark = true;
    // Audio is flowing — the stall clock restarts from every delta, and
    // what is owed is this utterance (see handleAgentTranscriptDelta).
    // Stale deltas cannot reach this line: openOrGetCurrent() returns null
    // for a cancelled epoch, which is what keeps a stale delta from
    // downgrading a response-owed clock its stale completion could clear.
    this.armDeadAir("utterance");
    const sent = this.sendFrame({
      event: "media",
      streamSid: this.deps.context.streamSid,
      media: { payload: base64Audio },
    });
    if (sent) this.noteFollowUpAudio(current.epoch);
  }

  /** v165, logging only: the first frame of a follow-up's reply reached
   * Twilio — record how long after the request. */
  private noteFollowUpAudio(epoch: number): void {
    const r = this.followUpReply;
    if (r === null || r.audio || r.counted !== null || r.epoch !== epoch) return;
    r.audio = true;
    const ms = Math.max(0, Date.now() - r.requestedAtMs);
    const a = this.followUpAudio;
    a.spokenReplies += 1;
    a.firstAudioMsLast = ms;
    a.firstAudioMsMax = Math.max(a.firstAudioMsMax ?? 0, ms);
  }


  private followUpAudioAtTeardown(): Partial<FollowUpStats> {
    const a = this.followUpAudio;
    const r = this.followUpReply;
    const started = r !== null && !r.audio && r.counted === null;
    return {
      spokenReplies: a.spokenReplies,
      emptyReplies: a.emptyReplies,
      toolOnlyReplies: a.toolOnlyReplies,
      ...(a.firstAudioMsLast !== undefined ? { firstAudioMsLast: a.firstAudioMsLast } : {}),
      ...(a.firstAudioMsMax !== undefined ? { firstAudioMsMax: a.firstAudioMsMax } : {}),
      endedAwaitingAudio: started,
      ...(started ? { awaitingAudioMsAtEnd: Math.max(0, Date.now() - r!.requestedAtMs) } : {}),
    };
  }

  /** v167: the session's cancelResponse also discards its queued turns
   * (grokSession pendingSays), so a follow-up request still in that queue
   * will never get a response; forget exactly those (the newest), or the next
   * unrelated response would bind to a stale timestamp. A follow-up already
   * SENT survives the barge-in and keeps its timestamp (Codex P2, #419 r3). */
  private cancelSessionResponse(): void {
    const discarded = this.session.cancelResponse() ?? 0;
    const w = this.followUpRequestsWaiting;
    if (discarded > 0) w.splice(Math.max(0, w.length - discarded));
  }

  /** v165, logging only: a response was created — it answers the oldest
   * waiting follow-up request, if any. */
  private bindFollowUpReply(): void {
    // Two paths call handleResponseStarted; one response binds once.
    const epoch = this.session.getResponseEpoch();
    if (epoch <= this.lastSeenResponseEpoch) return;
    this.lastSeenResponseEpoch = epoch;
    const requestedAtMs = this.followUpRequestsWaiting.shift();
    if (requestedAtMs === undefined) return;
    this.followUpReply = {
      epoch,
      requestedAtMs,
      audio: false,
      tool: false,
      counted: null,
    };
  }

  /** v165, logging only: a function call arrived — if it belongs to the
   * bound reply, that reply is tool-only, never empty, even when the event
   * arrives after its done (the v55 shape). */
  private noteFollowUpTool(): void {
    const r = this.followUpReply;
    if (r === null || r.epoch !== this.session.getResponseEpoch()) return;
    r.tool = true;
    if (r.counted === "empty") {
      this.followUpAudio.emptyReplies -= 1;
      this.followUpAudio.toolOnlyReplies += 1;
      r.counted = "tool";
    }
  }

  /** v165, logging only: the bound reply finished. Called at response.done,
   * before the done is acted on. */
  private noteFollowUpReplyDone(): void {
    const r = this.followUpReply;
    if (r === null || r.audio || r.counted !== null || r.epoch !== this.session.getResponseEpoch()) return;
    if (r.tool) {
      r.counted = "tool";
      this.followUpAudio.toolOnlyReplies += 1;
    } else {
      r.counted = "empty";
      this.followUpAudio.emptyReplies += 1;
    }
  }


  /**
   * Stamp the transcript-timing window the latency and tail graders read.
   *
   * FIRST is caller-only: `first_transcript_delay_ms` is defined as "ms from
   * session start to first CALLER transcript" (shared/schema.ts), and on
   * every normal call the agent's greeting completes before the caller says
   * a word — so letting the greeting open the window scores greeting
   * generation instead of caller transcription, and the documented cutover
   * metric reads systematically optimistic (Codex, PR #227 round 11).
   * LAST is any-kind: the tail window measures silence after the final
   * words, whoever spoke them.
   */
  private noteTranscript(source: "caller" | "agent"): void {
    const now = Date.now();
    if (source === "caller" && this.firstTranscriptAtMs === undefined) {
      this.firstTranscriptAtMs = now;
    }
    this.lastTranscriptAtMs = now;
  }

  /** v56: words the caller HEARD — an utterance whose audio started, or a
   * cut line committed at a barge-in, a guardrail or the teardown. That is
   * the only thing that voices a tool answer. A response completion that
   * opened no utterance stamps the clock (above) and is NOT words: counting
   * it let a silent `response.done` after a tool result unlock the hangup
   * the answer was still owed (Codex P2, #321 round 11). */
  private noteAgentWords(): void {
    this.agentLineSeq += 1;
    this.hangupHoldsSinceLastLine = 0;
  }

  /** v217: the caller has spoken and the agent has said nothing since. */
  private callerAwaitsAReply(): boolean {
    return this.agentLineSeqAtCallerLine !== null && this.agentLineSeqAtCallerLine === this.agentLineSeq;
  }

  /** v56: the model holds a tool answer it has not put into words, nothing
   * is being said right now, and the hold budget for that answer is not
   * spent. See HANGUP_HOLD_LIMIT. */
  private hangupWouldSilenceAToolAnswer(): boolean {
    if (this.unvoicedToolAnswerSeq === null) return false;
    if (this.unvoicedToolAnswerSeq !== this.agentLineSeq) return false;
    // An utterance already streaming IS the words; requestHangup waits on it.
    // Streaming means AUDIO: a transcript delta opens `current` before any
    // byte has reached Twilio, and text nobody has heard is not words
    // (Codex P2, #321 round 12).
    if (this.current !== null && this.current.bytes > 0) return false;
    return this.hangupHoldsSinceLastLine < HANGUP_HOLD_LIMIT;
  }

  /**
   * Whether an end-call may decide yet. Three things say no, and each is a
   * way an unvoiced answer could still be on its way: a sibling dispatched
   * and not settled (round 12); the carrying response still open at the
   * wire, so a sibling's event may not have been read off the socket yet;
   * or a late batch whose grace window has not elapsed, which is the same
   * question for a batch the wire has already closed (round 13 — Codex:
   * `terminate_call` FIRST in a multi-tool response found `pendingSiblings`
   * empty and walked straight past the wait).
   */
  private endCallMustWait(): boolean {
    return this.pendingSiblings.size > 0 || this.awaitingToolResponseDone || this.lateBatchOpen;
  }

  private batchSettled(): Promise<void> {
    if (!this.endCallMustWait()) return Promise.resolve();
    return new Promise((resolve) => this.siblingWaiters.push(resolve));
  }

  /** Called wherever one of the three conditions above may have cleared:
   * a sibling's `finally`, the response's done, the window's timer, and
   * teardown (which clears all three so the waiter reads `ended`). */
  private wakeSiblingWaiters(): void {
    if (this.endCallMustWait()) return;
    const waiting = this.siblingWaiters.splice(0);
    for (const wake of waiting) wake();
  }

  /** (Re-)arm the late-batch grace window from now. */
  private armLateBatchWindow(): void {
    if (this.lateBatchTimer !== null) this.clearTimer(this.lateBatchTimer);
    this.lateBatchTimer = this.setTimer(() => {
      this.lateBatchTimer = null;
      this.lateBatchOpen = false;
      this.wakeSiblingWaiters();
      if (!this.ended) this.maybeRequestFollowUp();
    }, LATE_TOOL_BATCH_GRACE_MS);
  }

  /**
   * The provider connection dropped mid-call and a reconnect is under way
   * (v263, #511 review). Whatever the dropped session was saying ends here,
   * and it ends CUT: the caller heard it up to the audio already sent, which
   * Twilio keeps playing.
   *
   * Two things follow from that, and each was a review finding. A cut line is
   * recorded with `[interrupted]` at once, so the history the new session is
   * given says it was cut rather than delivered (P2). And a greeting the drop
   * caught before the caller heard all of it — still waiting for its first
   * audio, or playing — is armed to be written again: the reconnect says it
   * again FIRST on the new session (its own copy is queued ahead of anything
   * asked since), so the next response is the greeting's, and the lock stays
   * held until that one's mark echoes. A required disclosure the drop cut off
   * is therefore said in full before the conversation goes on (P1).
   */
  private handleProviderDrop(): void {
    // The session that dropped kept its own running billable total; the new
    // one starts again from nothing (#522 review).
    this.usage.newSession();
    if (this.ended) return;
    const greeting = this.greetingLine;
    const greetingText =
      this.greetingPending ??
      (greeting !== null && this.current !== null && this.current.seq === greeting.seq
        ? greeting.text
        : null);
    if (this.current !== null) this.handleAudioDone(undefined, greetingText !== null ? "greeting" : "line");
    if (greetingText === null) return;
    this.greetingPending = greetingText;
    this.greetingEpoch = this.session.getResponseEpoch() + 1;
  }

  /** `cut` is a line a provider drop ended (see `handleProviderDrop`); `null`
   * is the provider's own completion, every other caller. */
  private handleAudioDone(transcript?: string, cut: "line" | "greeting" | null = null): void {
    if (this.ended) return;
    const epoch = this.session.getResponseEpoch();
    if (this.cancelledEpoch !== null && epoch === this.cancelledEpoch) {
      // A cancelled utterance's late completion delivers nothing that was
      // owed: it must not disarm a watchdog it does not own, not send a
      // mark, not arm a hangup for audio that never played — and not stamp
      // the transcript clock. The interrupted line was stamped when the
      // barge-in committed it; stamping here would move `lastTranscriptAtMs`
      // forward with no words delivered, understating the tail
      // (Codex review, PR #227 round 14).
      return;
    }
    this.noteTranscript("agent");
    // A greeting whose response completed without ever sending audio never
    // reached the caller, so it gets no line — the rule every utterance
    // follows. Before the `!done` return, because a completion that opened no
    // utterance at all has to drop it too.
    //
    // `greetingEpoch` does NOT cover this one: a second utterance of the SAME
    // response carries the same epoch, so without this clear the greeting's
    // line would be written over the words that utterance actually carried.
    // Every other way a pending greeting can go stale ends up on a later
    // response, which the epoch bind refuses on its own.
    this.greetingPending = null;
    // v275: audio still held for a possible tag is settled by the completed
    // transcript before the utterance closes: markup at its start, and the
    // audio was the markup's; anything else, and it is sent now.
    // A line that ends while its text is still only "<" (the completed
    // transcript says no more, or a provider drop ended it with no
    // transcript) never said whether a tag opened it: its held audio is
    // dropped, not sent, and it records no line (#524 review, round 8).
    const settling = this.current;
    let unresolvedPrefix = false;
    if (settling?.heldAudio) {
      const settled = transcript ?? settling.text;
      if (providerMarkupMayOpen(settled)) {
        settling.heldAudio = undefined;
        settling.audioOff = true;
        unresolvedPrefix = true;
      } else if (withoutProviderMarkup(settled).trim() === "" && providerMarkupIndex(settled) >= 0) {
        settling.heldAudio = undefined;
        settling.audioOff = true;
      } else this.releaseHeldAudio(settling);
    }
    const done = this.current;
    this.current = null;
    if (!done) return;
    // Words the caller heard — so bytes, not text: an utterance whose
    // transcript arrived and whose audio never did is not them (round 12).
    if (done.bytes > 0) this.noteAgentWords();
    this.agentTurns += 1;
    this.lastCompletedUtteranceBytes = done.bytes;

    // The utterance is delivered: the agent owes nothing for IT, so a
    // caller taking their time over the question can never trip the
    // watchdog. A response-owed clock is different and stays armed: it
    // means the caller answered while this line's tail was still landing,
    // so a NEW reply is owed and this completion did not deliver it.
    // And a spoken line is not the whole TURN when the same response also
    // carried a tool whose dispatch is still running — the follow-up owes
    // the caller words. Clearing here left that hung tool bounded only by
    // the ten-minute ceiling whenever its function-call event arrived
    // before the line's completion (Codex review, PR #227 round 19).
    if (this.deadAirCause !== "response") {
      if (this.pendingToolCalls > 0) this.armDeadAir("response", TOOL_DISPATCH_GRACE_MS);
      // A caller who answered while the greeting still held the lock is owed
      // words, and this completion did not deliver them — the greeting was
      // already speaking when they spoke.
      else if (this.responseOwedFromGreeting) this.armDeadAir("response");
      // NOTHING IS OWED, so the ball is in the caller's court — and until
      // v65 that meant no clock at all until they spoke, which is how a
      // caller who never speaks went undetected on 137 of 138 calls. The
      // agent's debt is discharged; what is armed now is the caller's own
      // window, and it speaks to them before it ever ends the call.
      //
      // AND IT CARRIES THE PLAYBACK STILL QUEUED, because `response.done`
      // means the PROVIDER has finished GENERATING — not that the caller has
      // finished HEARING (Codex P1, #328). Grok streams faster than real time,
      // so at this moment up to the whole line can still be buffered inside
      // Twilio; a bare 12-second window would then expire while the agent is
      // still talking, prompt over its own question, and on the third one hang
      // up on a caller who was listening. The 30-second watchdog this branch
      // used to clear outlasted any plausible tail, which is why the trap only
      // became reachable when the window shrank.
      //
      // EVERY UNECHOED UTTERANCE COUNTS, NOT JUST THIS ONE (Codex P1, #328
      // round 2). Several can complete before the newest mark echoes — a
      // response carrying two utterances is enough — and the first fix bounded
      // on `done.bytes` alone, so the second completion re-armed a window
      // shorter than the audio still queued ahead of it and the prompt landed
      // over the agent mid-line. `unplayedAudioMs` totals what Twilio has not
      // confirmed; see `unechoedAudioBytes` for why that is not read off
      // `awaitingMark`.
      //
      // It is an UPPER bound, so this can only ever be too patient — and the
      // mark echo below corrects it downward the moment Twilio proves the audio
      // landed. A mark that never echoes costs at most the queue's own
      // duration in extra patience, and never a word spoken over the agent.
      else this.armDeadAir("caller", this.unplayedAudioMs());
    }
    this.responseOwedFromGreeting = false;

    // Prefer the wire's own completed transcript over the accumulated
    // deltas: it is the authoritative text and it arrives whole.
    // v275: and never with provider markup in it — the text before the
    // first tag is the line.
    // An utterance already muted on its streamed text keeps that cut: the
    // wire's transcript can drop the tag and keep the words after it, which
    // were never played (review of #524).
    const mutedOnStream = done.muted;
    const wire = transcript ?? done.text;
    // Markup that only the completed transcript carries came after this
    // utterance's audio was sent: nothing can be recalled, so the count and
    // the log say so instead of claiming it was not played.
    if (providerMarkupIndex(wire) >= 0) this.muteForMarkup(done, "completed");
    const text = unresolvedPrefix ? "" : (mutedOnStream ? done.text : withoutProviderMarkup(wire)).trim();
    // What the caller heard, which the goodbye checks read: a words-first line
    // plays its audio whole, so the words after its tag count too, and a
    // question or a tool written out after the goodbye means it was not one
    // (#524 review, round 8). The stored line keeps the cut (`text`).
    // A line that opens with markup sent none of its audio, so nothing was
    // heard; a lone "<" that never resolved set `audioOff` above. A
    // words-first line is read from its streamed text AND the completed
    // transcript, which can carry words the deltas never did (#524 review,
    // round 9); either reading's question keeps the call open.
    const heard =
      done.audioOff
        ? ""
        : done.heardText !== undefined
          ? bothReadings(withoutAnyProviderMarkup(done.heardText), withoutAnyProviderMarkup(wire))
          : providerMarkupIndex(wire) >= 0
            ? withoutAnyProviderMarkup(wire)
            : text;
    const markName = `utt-${done.seq}`;
    // v275: what this response said, for a goodbye a tool answer follows
    // (see `goodbyeThatEndsTheTurn`). Audio, not text, as ever.
    if (done.bytes > 0 && heard) {
      if (this.responseSpeech?.epoch !== epoch) this.responseSpeech = { epoch, text: "", mark: markName };
      this.responseSpeech.text += ` ${heard}`;
      this.responseSpeech.mark = markName;
    }
    if (this.goodbyeResponse?.epoch === epoch) {
      if (done.bytes > 0 && heard) {
        this.goodbyeResponse.text += ` ${heard}`;
        this.goodbyeResponse.mark = markName;
      } else this.cancelGoodbye();
    }
    // The greeting's own mark: its echo is what releases the lock. Not a
    // greeting a drop cut off: the lock waits for the one said again.
    if (this.greetingLocked && this.greetingMarkName === null && cut !== "greeting") {
      this.greetingMarkName = markName;
      // Nothing else covers the wait for this echo, so it covers itself.
      this.greetingLockTimer = this.setTimer(() => {
        console.warn(
          `[bridge] greeting mark ${markName} never echoed on ` +
            `${this.deps.context.callSid} — releasing the barge-in lock`,
        );
        this.releaseGreetingLock();
      }, Math.ceil(done.bytes / MULAW_BYTES_PER_MS) + FINAL_MARK_GRACE_MS);
    }
    // The greeting's line is already in the record. Its entry still rides in
    // `awaitingMark` — the mark gates the lock, the interruption accounting
    // and the hangup path — but it carries that line's index, so the echo
    // writes nothing and a cut amends instead of appending. Its own scripted
    // words, not the wire's transcript: the committed line already says them,
    // and an amendment has to agree with what it is amending.
    const greetingDone = this.greetingLine?.seq === done.seq ? this.greetingLine : null;
    if (greetingDone) {
      // Cut by a drop: the record says the caller heard part of it.
      if (cut !== null) {
        this.transcriptLog.amendAgentLine(greetingDone.index, `${greetingDone.text} [interrupted]`);
      }
      this.awaitingMark.push({
        name: markName,
        text: greetingDone.text,
        committedIndex: greetingDone.index,
      });
    } else if (cut !== null) {
      // A line a drop cut, committed NOW and marked, because the history the
      // new session is given is read before this mark can echo. Its entry
      // carries the index so the echo does not write it again. Audio, not
      // text: a line whose words never played reached nobody.
      if (done.bytes > 0 && text) {
        this.awaitingMark.push({
          name: markName,
          text,
          committedIndex: this.transcriptLog.agentLine(`${text} [interrupted]`),
        });
      }
    } else if (text) {
      this.awaitingMark.push({ name: markName, text });
    }
    this.latestMarkName = markName;
    this.mediaSinceLastMark = false;
    this.sendFrame({
      event: "mark",
      streamSid: this.deps.context.streamSid,
      mark: { name: markName },
    });

    if (this.endRequested) {
      // The agent said its goodbye and asked to hang up. Hang up ONLY when
      // this line's mark echoes back, with a bounded fallback derived from
      // the audio actually sent (bytes/8 = playback ms) plus jitter grace.
      this.armFinalMark(markName, done.bytes);
    }
  }

  /**
   * The agent's guards allowed the termination: end the call, but only once
   * the caller has actually heard the goodbye.
   *
   * Three states, because the tool result comes back asynchronously and the
   * goodbye's audio may be anywhere by then:
   *   - an utterance is still streaming -> its completion arms the hangup;
   *   - an utterance finished and its mark is already in flight -> ADOPT
   *     that mark. It was not final when it was sent (endRequested was
   *     still false), so without this its echo would only clear playback
   *     and the call would run to the ceiling — the ordering that is in
   *     fact the normal one (Codex review, PR #227);
   *   - nothing playing and nothing outstanding -> mint a fresh mark, so
   *     the hangup still waits for a Twilio round trip rather than cutting
   *     the line mid-buffer.
   */
  private requestHangup(reason: unknown): void {
    if (this.ended || this.endRequested) return;
    this.cancelGoodbye();
    this.endRequested = true;
    this.ghostHangupRequested = reason === "ghost_call";
    if (this.current !== null) return; // its completion will arm the mark
    const outstanding = this.awaitingMark[this.awaitingMark.length - 1];
    if (outstanding) {
      this.armFinalMark(outstanding.name, this.lastCompletedUtteranceBytes);
      return;
    }
    this.utteranceSeq += 1;
    const markName = `utt-${this.utteranceSeq}`;
    this.latestMarkName = markName;
    this.mediaSinceLastMark = false;
    this.sendFrame({
      event: "mark",
      streamSid: this.deps.context.streamSid,
      mark: { name: markName },
    });
    this.armFinalMark(markName, 0);
  }

  private cancelRequestedHangup(): void {
    this.endRequested = false;
    this.ghostHangupRequested = false;
    this.finalMarkName = null;
    if (this.finalFallbackTimer !== null) {
      this.clearTimer(this.finalFallbackTimer);
      this.finalFallbackTimer = null;
    }
  }

  private armFinalMark(markName: string, bytes: number): void {
    this.finalMarkName = markName;
    const derivedPlaybackMs = Math.ceil(bytes / MULAW_BYTES_PER_MS);
    const fallbackMs = derivedPlaybackMs + FINAL_MARK_GRACE_MS;
    this.lastArmedFinalFallbackMs = fallbackMs;
    if (this.finalFallbackTimer !== null) this.clearTimer(this.finalFallbackTimer);
    this.finalFallbackTimer = this.setTimer(() => this.teardown("agent_ended"), fallbackMs);
  }

  /** One way out of the lock, whether the echo arrived or the wait expired.
   * Barge-in is all it governs: the transcript has nothing waiting on it. */
  /** v159 — see proceedPastOpening. */
  private callerSpeaking = false;
  private openingProceedArmed = false;
  private openingProceedSettled = false;
  private openingPlayed = false;
  /**
   * The turn `takeTurnAfterOpening` asked for, until it is answered or the
   * conversation moves on. `answerEpoch` is the response answering it, and
   * `answerSpoke` whether that response has sent audio.
   */
  private openingTurn: { epoch: number; answerEpoch: number | null; answerSpoke: boolean } | null = null;
  /**
   * The response `cancelSecondOpeningTurn` cancelled. Separate from
   * `cancelledEpoch`, which a barge-in also sets: a filing tool from a response
   * the caller talked over must still run, and a duplicate's tool must not.
   */
  private cancelledDuplicateEpoch: number | null = null;

  private releaseGreetingLock(): void {
    const wasLocked = this.greetingLocked;
    this.greetingLocked = false;
    this.greetingMarkName = null;
    if (this.greetingLockTimer !== null) {
      this.clearTimer(this.greetingLockTimer);
      this.greetingLockTimer = null;
    }
    if (wasLocked) this.proceedPastOpening();
  }

  /**
   * AFTER THE OPENING OF A CALL WE PLACED (v159).
   *
   * An opening that ends in a question requests nothing (`handleSessionConfigured`),
   * and speech that lands under the greeting lock only arms a watchdog: the
   * only thing that could answer it is the provider's own turn detection, and
   * nothing here makes it. On an inbound lane the caller then says what they
   * rang about. On a call we placed the person says "Hello?" over our opening
   * and waits for us, so both ends sit in silence. Live 2026-10-31: about 23 s
   * on both test calls.
   *
   * Runs once the opening has played. Whether or not the caller spoke over it,
   * there is a short window before the agent carries on: speech that stopped
   * just before the mark can have the provider's own reply on its way, and
   * requesting at once would race it. Any response since the opening means the
   * turn is already taken.
   */
  private proceedPastOpening(): void {
    if (!this.deps.proceedAfterOpening || this.ended || this.openingProceedSettled) return;
    this.openingPlayed = true;
    if (this.turnTakenSinceOpening()) {
      this.openingProceedSettled = true;
      return;
    }
    // Still talking: handleCallerSpeechStopped picks this up when they finish.
    if (this.callerSpeaking) return;
    this.openingProceedArmed = true;
    this.armDeadAir("caller");
  }

  private turnTakenSinceOpening(): boolean {
    return this.session.getResponseEpoch() !== this.greetingEpoch || this.followUps.requested > 0 ||
      this.pendingToolCalls > 0 || this.followUpOwed || this.endRequested || this.transferInFlight;
  }

  private takeTurnAfterOpening(): void {
    this.openingProceedSettled = true;
    console.info(`[bridge] asking the agent to carry on after its opening on ${this.deps.context.callSid}`);
    this.openingTurn = { epoch: this.session.getResponseEpoch(), answerEpoch: null, answerSpoke: false };
    this.session.requestResponse();
    this.armDeadAir("response");
  }

  /**
   * Our request and a late reply from the provider's own turn detection can
   * both produce a response, and the wire does not say whose is whose. The
   * first one to speak answers the person; a second is cancelled and its audio
   * dropped by the epoch check. Returns true when this response was cancelled.
   * Caller speech and the silence ladder end this guard, so a real later turn
   * is never cancelled. A tool call reopens it (`handleToolCall`): the answer
   * is then the tool's follow-up, or a response that can already read the
   * tool's result. A response starting before that result is sent can be
   * neither, and taking it as the answer would cancel the real one.
   */
  private cancelSecondOpeningTurn(): boolean {
    const turn = this.openingTurn;
    if (turn === null) return false;
    const epoch = this.session.getResponseEpoch();
    if (epoch <= turn.epoch || epoch === turn.answerEpoch) return false;
    const toolOutstanding = this.pendingToolCalls > 0 || this.followUpOwed;
    if (!toolOutstanding) {
      if (turn.answerEpoch === null) {
        turn.answerEpoch = epoch;
        turn.answerSpoke = false;
        return false;
      }
      this.openingTurn = null;
    }
    console.info(`[bridge] cancelling a second response after the opening on ${this.deps.context.callSid}`);
    this.cancelledEpoch = epoch;
    this.cancelledDuplicateEpoch = epoch;
    this.cancelSessionResponse();
    return true;
  }

  /**
   * The carry-on turn finished with no audio. This is not v156's stand-down:
   * the person may never have spoken, so the silence ladder must keep its
   * prompts and its cut. A later response may still be the real answer.
   */
  private settleOpeningTurn(): void {
    const turn = this.openingTurn;
    if (turn === null || turn.answerEpoch !== this.session.getResponseEpoch() || turn.answerSpoke) return;
    turn.answerEpoch = null;
    if (this.deadAirCause === "response") this.armDeadAir("caller", this.unplayedAudioMs());
  }

  /**
   * Record the words of a line the call cut short — by a barge-in, by a
   * guardrail, or by ending underneath it.
   *
   * Twilio plays serially, so the line that was actually playing is the
   * OLDEST un-echoed finished one if there is any; everything queued behind
   * it never reached the caller and is dropped. Failing that, it is the line
   * still streaming.
   *
   * The GREETING is the case that needs care, because its line is already in
   * the record — written when its audio started. Appending here would report
   * the opening twice, whole and then cut, so its committed line is AMENDED
   * to carry the suffix. That is also what leaves a caller who hangs up
   * mid-greeting a record saying the greeting was cut short, rather than one
   * claiming they heard all of it.
   *
   * Returns whether anything was recorded, so callers stamp the transcript
   * clock only when words actually reached it.
   */
  private recordCutLine(suffix: string): boolean {
    const heardPartial = this.awaitingMark.shift();
    if (heardPartial) {
      if (heardPartial.committedIndex !== undefined) {
        this.transcriptLog.amendAgentLine(
          heardPartial.committedIndex,
          `${heardPartial.text} ${suffix}`,
        );
      } else {
        this.transcriptLog.agentLine(`${heardPartial.text} ${suffix}`);
      }
      return true;
    }
    const greeting = this.greetingLine;
    if (greeting !== null && this.current?.seq === greeting.seq) {
      // Still streaming when it was cut. Amended with its own scripted words
      // rather than the partial deltas — the line already says them.
      this.transcriptLog.amendAgentLine(greeting.index, `${greeting.text} ${suffix}`);
      return true;
    }
    if (this.current && this.current.text.trim()) {
      this.transcriptLog.agentLine(`${this.current.text.trim()} ${suffix}`);
      return true;
    }
    return false;
  }

  private handleCallerSpeechStarted(): void {
    if (this.ended) return;
    this.cancelGoodbye();
    this.callerClosing = null;
    this.callerSpeaking = true;
    this.openingProceedArmed = false;
    this.openingTurn = null;
    // The caller is talking: not dead air, and any open caller line in the
    // record crossed a speech boundary (transcript correlation only). Applied
    // HERE, as it arrives. Buffering these alongside the caller lines they
    // separate and replaying them later is what collapsed two utterances into
    // one, because `callerBoundary()` only marks a line that is already open
    // and a replay puts them back in the wrong order (PR #241).
    this.clearDeadAir();
    this.transcriptLog.callerBoundary();
    // The greeting is not barge-able WHILE IT PLAYS — that is what the lock
    // is for. Their audio keeps arriving and is still transcribed, so nothing
    // about the caller is dropped and the provider answers them once the line
    // finishes; but the cancel and the `clear` below do not run, and the rest
    // of the opening plays. Not counted as an interruption either: nothing
    // was interrupted.
    //
    // The lock is tested EXPLICITLY here. It used to be implied by a
    // buffering branch that returned before this point, and that branch
    // answered its question ONCE per utterance and never re-answered it — so
    // a caller who spoke before the greeting started and again over it
    // arrived with the answer already "no" and fell straight through to the
    // barge-in below, cutting the very line the lock exists to protect.
    //
    // PR #242 fixed that same defect inside the buffering, by splitting the
    // two questions it had conflated: where this utterance's line belongs
    // (answered once, carried) versus whether the greeting may be interrupted
    // (answered live). Here only the second question survives — the first has
    // no answer to carry, because a line written when its audio starts is
    // already in its place. This guard is #242's `greetingPlaying` return and
    // its `assistantAudioPlaying` return, which together are exactly this.
    if (this.greetingLocked || !this.assistantAudioPlaying) return;
    this.interruptions += 1;
    // BARGE-IN: both signals, always together (see module doc). The line
    // that was PLAYING was partially heard, and the record says so —
    // `recordCutLine` decides which line that was.
    //
    // Committing words the caller heard stamps the transcript clock: a
    // cancelled response may never emit its transcript.done, so this is the
    // interrupted line's ONLY chance to move `lastTranscriptAtMs`. Without it
    // the tail is measured from an older line — or, for a greeting
    // interrupted before anything completed, not at all (Codex review,
    // PR #227 round 13).
    if (this.recordCutLine("[interrupted]")) {
      this.noteTranscript("agent");
      this.noteAgentWords();
    }
    this.awaitingMark.length = 0;
    // Everything this response emits from here is stale.
    this.cancelledEpoch = this.session.getResponseEpoch();
    this.current = null;
    // A barge-in also revokes a hangup armed for a line the caller just
    // talked over: the goodbye did not finish, so the call has not ended.
    // `endRequested` is cleared WITH the mark and the timer — leaving it
    // set let the answer to the caller's new question arm its own mark as
    // final and hang up on them, which is the opposite of what a barge-in
    // means (Codex review, PR #227). A fresh termination has to be
    // requested by the agent again, through its own guards.
    this.cancelRequestedHangup();
    this.cancelSessionResponse();
    this.discardBufferedAudio();
  }

  private handleCallerSpeechStopped(): void {
    if (this.ended) return;
    this.callerSpeaking = false;
    // The caller finished a turn: a response is now OWED. If neither an
    // utterance nor its audio arrives before the ceiling, the call is
    // stuck in dead air — tear down rather than bill silence.
    this.armDeadAir("response");
    // The opening has played and nobody has taken a turn since. The provider
    // normally answers now, so it gets the short window first; requesting at
    // once could race its own response.
    if (this.deps.proceedAfterOpening && this.openingPlayed && !this.openingProceedSettled) {
      if (this.turnTakenSinceOpening()) {
        this.openingProceedSettled = true;
      } else {
        this.openingProceedArmed = true;
        this.armDeadAir("caller");
      }
    }
    // Under the greeting lock this arm does not survive: the greeting is
    // still playing, its deltas re-arm the clock as `"utterance"`, and its
    // completion clears it. Remember the debt so completion can re-arm it.
    //
    // Only while the greeting is STILL BEING DELIVERED — `greetingMarkName`
    // is set at its completion, so a null one is the honest test for that.
    // The lock outlives the audio, waiting on Twilio's echo, and a caller who
    // answers in THAT window is answering a greeting already finished: the
    // next completion is the agent's real reply to them. Arming a debt then
    // would hang up on a caller who pauses after hearing it, as `dead_air`.
    // Raised by Codex on #240.
    if (this.greetingLocked && this.greetingMarkName === null) {
      this.responseOwedFromGreeting = true;
    }
  }

  // ── Tool dispatch ────────────────────────────────────────────────────

  /**
   * Tool calls of the current turn still awaiting their output, and whether
   * a follow-up response is owed once the last one lands. One response can
   * carry SEVERAL function calls, and a `requestResponse()` per tool did
   * two wrong things: each extra queued request released another
   * unsolicited reply after the first one's `response.done`, and a slower
   * tool could see the first reply begin before its output existed
   * (Codex review, PR #227 round 14).
   *
   * Counting settled dispatches is NOT enough on its own: a fast first
   * tool can settle before the wire has even delivered the next
   * function-call event of the SAME response, so the count touches zero
   * twice and queues two follow-ups again (Codex review, PR #227
   * round 17). The response boundary is the only proof everything the
   * response carries has arrived — so the follow-up also waits for the
   * carrying response's `response.done`. Responses are serial on this
   * wire, so one flag and one counter only ever describe one turn.
   */
  private pendingToolCalls = 0;
  private followUpOwed = false;
  private awaitingToolResponseDone = false;
  /** v55 — see FollowUpStats. */
  private readonly followUps = { owed: 0, requested: 0, toolCallsAfterDone: 0, skippedAfterGoodbye: 0 };
  /** v275: a tool answer owed a turn has something in it for the caller (see
   * `toolCallSettled`). Cleared when the follow-up is decided. */
  private owedAnswerHasWords = false;
  /** v275: the words the current response spoke, and its latest mark. Kept
   * apart from `goodbyeResponse`, which a tool call cancels. */
  private responseSpeech: { epoch: number; text: string; mark: string } | null = null;
  /** v275: see VoiceCallRecord.providerMarkupCuts. */
  private providerMarkupCuts = 0;
  /** v275: see VoiceCallRecord.providerMarkupHeard. */
  private providerMarkupHeard = 0;
  /** v165 — logging only: what became of the latest follow-up request. */
  /** Follow-up requests not yet answered by a created response, FIFO (the
   * session queues them the same way), as request timestamps. */
  private followUpRequestsWaiting: number[] = [];
  private lastSeenResponseEpoch = 0;
  /** The created response bound to the oldest waiting request. */
  private followUpReply: {
    epoch: number;
    requestedAtMs: number;
    audio: boolean;
    tool: boolean;
    counted: "empty" | "tool" | null;
  } | null = null;
  private readonly followUpAudio = {
    spokenReplies: 0,
    emptyReplies: 0,
    toolOnlyReplies: 0,
    firstAudioMsLast: undefined as number | undefined,
    firstAudioMsMax: undefined as number | undefined,
  };
  /** The response epoch at the moment the last follow-up was requested; a
   * created response advances the epoch, so equality at teardown means the
   * wire never answered that request. */
  private lastFollowUpEpoch: number | null = null;
  /** True while the last function-call event arrived after its response's
   * done and its batch may still be growing; the grace timer, armed at each
   * late arrival, closes it. */
  private lateBatchOpen = false;
  private lateBatchTimer: unknown = null;
  /** v56 — counts the agent's lines; a tool answer that owed a follow-up
   * remembers the count it arrived at, and a hangup is refused while the two
   * are still equal (nothing has been said since). */
  private agentLineSeq = 0;
  private unvoicedToolAnswerSeq: number | null = null;
  /** v217: the agent's line count when the last tool answer settled. A new
   * caller turn while it still equals `agentLineSeq` holds the hangup, as v56
   * does, even after a `nothing_to_say` answer the guard let through. */
  private toolAnswerSeq: number | null = null;
  /** v217 — `agentLineSeq` when the caller was last heard; null until then. */
  private agentLineSeqAtCallerLine: number | null = null;
  private hangupHoldsSinceLastLine = 0;
  private hangupsHeld = 0;
  /** Round 12: the non-end-call dispatches still in flight, by call id, and
   * the end-call dispatches waiting for them to settle. A sibling that has
   * not answered yet is an answer the model cannot have voiced. Round 13:
   * the waiters also wait for the BATCH BOUNDARY — the carrying response's
   * done, or the late-batch window — because an end-call that is the FIRST
   * event of its batch has no sibling to see yet, and the one that follows
   * it on the wire is the answer the hangup would silence. */
  private pendingSiblings = new Set<string>();
  private siblingWaiters: Array<() => void> = [];

  /** One tool answered. Records what is owed; the request itself fires
   * only when the LAST outstanding tool has settled AND the carrying
   * response has finished delivering. */
  private toolCallSettled(owesFollowUp: boolean, leavesAnAnswer = owesFollowUp, answerHasWords = leavesAnAnswer): void {
    this.pendingToolCalls = Math.max(0, this.pendingToolCalls - 1);
    if (owesFollowUp) {
      this.followUpOwed = true;
      this.followUps.owed += 1;
      // v275: an answer with something in it for the caller keeps the
      // follow-up whatever was said before it. Only the answer's own content:
      // whether the caller is still owed a reply is read when the follow-up
      // is decided (`goodbyeThatEndsTheTurn`), because a bookkeeping answer
      // can settle before the goodbye in its response is heard, and that
      // goodbye is the reply (review of #524).
      if (answerHasWords) this.owedAnswerHasWords = true;
    }
    // The model owes the caller words for this answer (v56) — unless the
    // tool said there is nothing in it to say (v217). An earlier sibling's
    // unvoiced answer is left as it was: this only declines to set it.
    if (leavesAnAnswer) this.unvoicedToolAnswerSeq = this.agentLineSeq;
    this.maybeRequestFollowUp();
  }

  /** The wire finished delivering a response — every function call it
   * carried has been observed by now. */
  private handleResponseDone(raw?: unknown): void {
    // Usage is accumulated even on a torn-down call: the response that just
    // finished was still billed, and a teardown racing the last response
    // should not silently drop its tokens.
    if (raw !== undefined) this.usage.add(raw);
    if (this.ended) return;
    // The greeting's response finished without a word of audio: it never
    // played, and nothing will write its line. Retired here rather than at
    // the next response's audio, so a provider drop after this cannot arm it
    // to be written again (v263; `handleProviderDrop`).
    if (this.greetingPending !== null && this.session.getResponseEpoch() === this.greetingEpoch) {
      this.greetingPending = null;
    }
    this.noteFollowUpReplyDone();
    this.awaitingToolResponseDone = false;
    // The boundary an end-call may be waiting on (round 13).
    this.wakeSiblingWaiters();
    this.maybeRequestFollowUp();
    if (this.goodbyeResponse?.epoch === this.session.getResponseEpoch()) {
      this.goodbyeResponse.done = true;
      this.armGoodbyeGrace();
    }
    this.settleStallNudge();
    this.settleOpeningTurn();
  }

  /**
   * THE AGENT ANSWERED A NUDGE WITH NOTHING (v156).
   *
   * A nudge arms the agent's 30-second watchdog, because the agent now owes
   * a turn. When the model has nothing to add — the commonest case is a call
   * that has already closed: "Thank you." / "Take care." — Grok answers with
   * a response that carries no audio: `response.created`, then
   * `response.done`, and no transcript. `handleAudioDone` never runs, so
   * nothing re-arms the caller's window, the watchdog fires, and the call
   * is torn down as `dead_air` with the technical-trouble line spoken to a
   * caller who had just been told goodbye. On 2026-10-30 that was 10 of the
   * 92 calls a nudge fired on (the other 82 were answered or ended normally),
   * including a caller who had said "Hold one." to look up their surgeon.
   *
   * An empty answer is the agent declining the turn, which is the state
   * v131 left a heard caller in: the silence is theirs, the ladder stands
   * down, and the call ends on their hangup or the ceiling. A nudge that
   * the wire never answers at all (no `response.created`) still ends at the
   * watchdog — that IS a provider stall — and so does a nudged response
   * that called a tool, whose own follow-up owns the silence.
   */
  private settleStallNudge(): void {
    const nudge = this.stallNudgePending;
    if (nudge === null) return;
    // Only a response created AFTER the nudge can be its answer.
    if (this.session.getResponseEpoch() <= nudge.epoch) return;
    this.stallNudgePending = null;
    // A tool took the turn; its follow-up and its watchdog own what happens next.
    if (this.pendingToolCalls > 0 || this.followUpOwed || this.followUps.requested !== nudge.followUps) return;
    if (this.endRequested || this.transferInFlight || this.goodbyeTimer !== null) return;
    // Still the watchdog the nudge armed. Words the caller heard moved it to
    // "utterance" and then to the caller's window, so an answer with words
    // never reaches the line below.
    if (this.deadAirCause !== "response") return;
    this.silenceStoodDown = true;
    this.clearDeadAir();
    this.armFiledSilence();
    console.info(
      `[bridge] the agent answered the nudge with nothing on ${this.deps.context.callSid} — ` +
        `standing down without ending the call`,
    );
  }

  private lastAgentLine(): string {
    for (let i = this.transcriptLog.lines.length - 1; i >= 0; i--) {
      const line = this.transcriptLog.lines[i];
      if (line.startsWith("AGENT: ")) return line.slice(7);
    }
    return "";
  }

  private lastCallerLineIndex(): number {
    const lines = this.transcriptLog.lines;
    let i = lines.length - 1;
    while (i >= 0 && !lines[i].startsWith("CALLER: ")) i--;
    return i;
  }

  private callerClosingFromLog(text: string): CallerConclusion | null {
    const lines = this.transcriptLog.lines;
    let i = lines.length - 1;
    while (i >= 0 && !lines[i].startsWith("CALLER: ")) i--;
    const callerText = i >= 0 ? lines[i].slice(8) : text;
    const previous = i > 0 ? lines[i - 1] : "";
    return callerConclusion(callerText, previous.startsWith("AGENT: ") ? previous.slice(7) : "");
  }

  private cancelGoodbye(): void {
    if (this.goodbyeTimer !== null) this.clearTimer(this.goodbyeTimer);
    this.goodbyeTimer = null;
    this.goodbyeResponse = null;
  }

  private handleResponseStarted(): void {
    if (this.ended) return;
    // v183: the agent is taking a turn; the line is not silent. Its
    // completion re-arms the caller's window, and the ladder's stand-down
    // re-arms this clock.
    this.clearFiledSilence();
    this.bindFollowUpReply();
    if (this.cancelSecondOpeningTurn()) return;
    this.cancelGoodbye();
    this.goodbyeEpoch = this.session.getResponseEpoch();
    this.goodbyeOutputStarted = false;
  }

  private armGoodbyeGrace(): void {
    const response = this.goodbyeResponse;
    if (!response?.done || !response.mark || !response.conclusion ||
        !completesGoodbye(response.text, response.conclusion)) return;
    if (this.pendingToolCalls || this.followUpOwed || this.endRequested || this.transferInFlight) return;
    if (this.goodbyeTimer !== null) this.clearTimer(this.goodbyeTimer);
    // Generation can finish ahead of playback. The newest mark starts the
    // exact grace window; if its echo is lost, bound the wait with all queued
    // audio plus the existing playback jitter allowance.
    const playbackMs = this.assistantAudioPlaying ? this.unplayedAudioMs() + FINAL_MARK_GRACE_MS : 0;
    this.goodbyeTimer = this.setTimer(() => {
      this.goodbyeTimer = null;
      this.goodbyeGraceHangup = true;
      console.info(`[bridge] ${this.deps.context.callSid} goodbye_grace`);
      // Same deliberate outcome as the guarded end-call tools. Recovery
      // must never mistake this completion for a dropped provider session.
      this.teardown("agent_ended", "goodbye_grace");
    }, playbackMs + (this.deps.goodbyeGraceMs ?? GOODBYE_GRACE_MS));
  }

  /**
   * v275: the goodbye THIS response said, when it completes the caller's
   * closing and nothing since asks for another turn: the caller has not spoken
   * again or been left waiting, no transfer is running, and its audio was sent
   * and marked. A tool in the response cancelled `goodbyeResponse`, so the
   * response's own words are read from `responseSpeech`.
   */
  private goodbyeThatEndsTheTurn(): { epoch: number; conclusion: CallerConclusion; text: string; mark: string } | null {
    const speech = this.responseSpeech;
    if (!speech || speech.epoch !== this.session.getResponseEpoch()) return null;
    if (this.transferInFlight || this.callerSpeaking || this.callerAwaitsAReply()) return null;
    const conclusion = this.callerClosing;
    if (!conclusion || !completesGoodbye(speech.text, conclusion)) return null;
    return { epoch: speech.epoch, conclusion, text: speech.text, mark: speech.mark };
  }

  /** v275: end on the goodbye already said, through the same grace window
   * as a goodbye with no tool after it. */
  private skipFollowUpAfterGoodbye(goodbye: { epoch: number; conclusion: CallerConclusion; text: string; mark: string }): void {
    this.followUps.skippedAfterGoodbye += 1;
    this.goodbyeResponse = {
      epoch: goodbye.epoch,
      conclusion: goodbye.conclusion,
      previousAgent: this.agentLineBeforeLastCaller(),
      text: goodbye.text,
      mark: goodbye.mark,
      done: true,
    };
    this.armGoodbyeGrace();
    console.info(
      `[bridge] no follow-up after the goodbye on ${this.deps.context.callSid} — ` +
        `the tool answer had nothing for the caller; ending on the goodbye grace`,
    );
  }

  /** The agent line before the caller's last line, for a late caller
   * transcript that fills `goodbyeResponse.conclusion`. */
  private agentLineBeforeLastCaller(): string {
    const lines = this.transcriptLog.lines;
    for (let i = this.lastCallerLineIndex() - 1; i >= 0; i--) {
      if (lines[i].startsWith("AGENT: ")) return lines[i].slice(7);
    }
    return "";
  }

  /** v275: stop an utterance at the provider's markup — see
   * handleAgentTranscriptDelta. One count and one line per utterance, and the
   * line says whether the caller may have heard the markup (github-actions on
   * #524). `found`: on the streamed text, where only a line that opened with
   * the markup has its audio cut; or only in the wire's completed transcript,
   * after whatever audio the utterance had was sent. */
  private muteForMarkup(
    utterance: { muted: boolean; audioOff?: boolean; bytes: number; markupHeardPending?: boolean },
    found: "stream" | "completed",
  ): void {
    if (utterance.muted) return;
    utterance.muted = true;
    this.providerMarkupCuts += 1;
    const on = `[bridge] provider markup`;
    const callSid = this.deps.context.callSid;
    if (found === "completed") {
      if (utterance.bytes > 0) {
        this.providerMarkupHeard += 1;
        console.warn(
          `${on} in the agent's completed line on ${callSid} — its audio was already sent, ` +
            `so the caller may have heard it; the line is recorded without it`,
        );
      } else {
        console.warn(`${on} in the agent's completed line on ${callSid} — no audio was sent; the line is recorded without it`);
      }
      return;
    }
    if (utterance.audioOff) {
      // Audio can arrive before the line's first transcript delta; that audio
      // went to Twilio before the tag could be seen (github-actions on
      // d88508dd), so the caller may have heard it.
      if (utterance.bytes > 0) {
        this.providerMarkupHeard += 1;
        console.warn(`${on} opens the agent's line on ${callSid} — audio that arrived before the tag was already sent, so the caller may have heard it; the rest is not played and no line is recorded`);
        return;
      }
      console.warn(`${on} opens the agent's line on ${callSid} — none of its audio is played and no line is recorded`);
      return;
    }
    // Words first: the audio plays whole, but the caller has heard nothing of
    // it until a byte reaches Twilio, and the line can still be held (its text
    // was only "<") or end before any audio arrives. It is counted once its
    // audio is sent (handleAudioDelta), never before (#524 review, round 8).
    if (utterance.bytes > 0) {
      this.providerMarkupHeard += 1;
      console.warn(
        `${on} after the agent's words on ${callSid} — the line is recorded without it, ` +
          `but its audio plays whole, so the caller may have heard it`,
      );
      return;
    }
    utterance.markupHeardPending = true;
    console.warn(
      `${on} after the agent's words on ${callSid} — the line is recorded without it; ` +
        `its audio plays whole, and it is counted as possibly heard once that audio is sent`,
    );
  }

  private maybeRequestFollowUp(): void {
    if (this.pendingToolCalls !== 0 || !this.followUpOwed) return;
    if (this.awaitingToolResponseDone) return;
    if (this.lateBatchOpen) {
      // No response.done will close this batch — the wire's already passed.
      // Wait out the grace window instead; it was armed at the late event's
      // arrival and every late sibling re-arms it (round 13). Arming it here
      // too is a backstop only: an open batch with no timer cannot happen.
      if (this.lateBatchTimer === null) this.armLateBatchWindow();
      return;
    }
    this.followUpOwed = false;
    const owedAnswerHasWords = this.owedAnswerHasWords;
    this.owedAnswerHasWords = false;
    // v275: the agent has just said a goodbye that completes the caller's
    // closing, and every answer owed a turn said it had nothing for the
    // caller: there is no turn left to take. Asking for one is what made the
    // model answer with markup ("<response_segment_0_already_spoken>…").
    const goodbye = !this.endRequested && !owedAnswerHasWords ? this.goodbyeThatEndsTheTurn() : null;
    if (goodbye) {
      this.skipFollowUpAfterGoodbye(goodbye);
      return;
    }
    // A termination the guards allowed is already arming the hangup on
    // the goodbye's mark; a follow-up would speak over that gate.
    if (!this.endRequested) {
      this.followUps.requested += 1;
      this.lastFollowUpEpoch = this.session.getResponseEpoch();
      this.followUpRequestsWaiting.push(Date.now());
      this.session.requestResponse();
      // The follow-up is a response owed ANEW: it gets its own window,
      // not whatever remains of the tool's (Codex review, PR #227
      // round 19).
      this.armDeadAir("response");
    }
  }

  private handleToolCall(callId: string, name: string, args: Record<string, unknown>): void {
    if (this.ended) return;
    // A duplicate we cancelled does not act. Nothing is dispatched or owed, and
    // no result is sent: the provider may have dropped the call with its
    // response, and any error it answers with other than a late cancel is fatal.
    if (this.cancelledDuplicateEpoch === this.session.getResponseEpoch()) {
      console.info(`[bridge] dropped ${name} from a cancelled duplicate response on ${this.deps.context.callSid}`);
      return;
    }
    // The turn is not answered yet: its follow-up is still to come, and a late
    // provider reply must not speak beside it.
    if (this.openingTurn) {
      this.openingTurn.answerEpoch = null;
      this.openingTurn.answerSpoke = false;
    }
    this.noteFollowUpTool();
    this.cancelGoodbye();
    // Even a tool before the first audio makes this an unfinished exchange.
    this.goodbyeEpoch = this.session.getResponseEpoch();
    this.goodbyeOutputStarted = true;
    // The follow-up waits for the carrying response's `response.done` — but
    // ONLY if that response is still open at the wire. This used to assume
    // it always was ("function-call events precede their response's done"),
    // and a function-call event that arrived AFTER its done then waited
    // forever for a done that had already passed: no follow-up, silence,
    // dead air at 30s. That is the shape of 9–42 lost requests a day since
    // 2026-09-10 (task #146) — a filing refusal answered in milliseconds and
    // the model never speaking again. The wire is asked instead of assumed
    // (v55); the count of after-done events goes to call_events so the
    // assumption can be measured rather than argued.
    const carryingResponseOpen = this.session.isResponseActive();
    this.awaitingToolResponseDone = carryingResponseOpen;
    if (!carryingResponseOpen) {
      this.followUps.toolCallsAfterDone += 1;
      // A late event opens (or re-opens) a batch the wire cannot close for
      // us; the grace window closes it, measured from this — the latest —
      // arrival. Armed HERE and not only in maybeRequestFollowUp (round 13):
      // an end-call in this batch waits on the window, and a window that
      // only the follow-up path could arm is one that path — blocked on the
      // pending end-call — would never arm.
      this.lateBatchOpen = true;
      this.armLateBatchWindow();
    }
    this.pendingToolCalls += 1;
    const isEndCall = this.endCallToolNames.has(name);
    if (!isEndCall) this.pendingSiblings.add(callId);
    // This event IS the model acting on the caller's turn, and the
    // dispatch it starts has a budget of its own — the queue filing tools
    // are allowed up to 30 seconds, the same span as this watchdog. A
    // clock still ticking from speech-stop bills the tool's whole budget
    // against the model's and tears down a valid dispatch as dead_air
    // moments before its result lands (Codex review, PR #227 round 19).
    // Restart the window with headroom past the tool's own timeout
    // (round 21): a fresh budget for the tool, never immunity.
    this.armDeadAir("response", TOOL_DISPATCH_GRACE_MS);
    // Every tool call must be answered or the turn stalls forever, so the
    // dispatch that answers it is the one that never throws (agentBinding).
    // The hangup tool goes through this same path: its guards are the
    // agent's, and only its transport step is ours (see the TRANSPORT NOTE).
    void (async () => {
      try {
      /**
       * A SIBLING STILL IN FLIGHT IS AN ANSWER THE MODEL HAS NOT VOICED
       * (Codex P2, #321 round 12). When one response carries a lookup or a
       * filing AND the hangup, the hangup's event arrives before the sibling
       * has settled — `unvoicedToolAnswerSeq` is set only in
       * `toolCallSettled`, so the v56 guard below would read null and let
       * the call end before the sibling's result could be spoken. That is
       * the v56 shape itself, arriving in one batch. So an end-call waits
       * for its siblings first; the wait is bounded by their own dispatch
       * budgets, and teardown wakes it.
       *
       * AND FOR THE BATCH BOUNDARY (Codex P2, #321 round 13). When the
       * hangup's event is the FIRST of its batch, the set is still empty
       * and the sibling that follows it on the wire has not been read yet.
       * So the wait is for the carrying response's done (or, for a late
       * batch, the grace window) as well — bounded by the wire's own
       * response cycle, or by a quarter of a second.
       */
      if (isEndCall && this.endCallMustWait()) {
        await this.batchSettled();
        if (this.ended) return;
      }
      // Check after the batch wait so a transcript arriving during that wait
      // also protects the caller. Never dispatch a ghost hangup once heard.
      const ghostRefusal = isEndCall ? ghostCallRefusal(args.reason, this.callerEverHeard) : null;
      if (ghostRefusal) {
        this.toolEvents.push({
          name, ok: false, succeeded: false,
          atMs: Date.now() - this.startedAtMs,
          error: ghostRefusal.error,
        });
        this.session.sendToolResult(callId, false, ghostRefusal);
        this.toolCallSettled(true);
        return;
      }
      /**
       * THE REPEATED-FAILURE CEILING (toolCeiling.ts).
       *
       * On 2026-09-03 the optical lane's fourteenth runtime call spent 144
       * seconds calling `file_optical_ticket` 110 times, refused every time
       * for the same missing date of birth, and the caller hung up with no
       * ticket. The tool was right to refuse; the model was wrong to keep
       * asking instead of speaking. Across 2,972 old-core queue calls in the
       * fourteen days to that date, the highest tool-call count on any call
       * is 24 — so this is a property of the model on THIS transport, which
       * is why the ceiling is here and not in the tools.
       *
       * A stopped dispatch is still ANSWERED — with the tool's own last
       * refusal wording — because an unanswered tool call stalls the turn
       * forever, which is worse than the loop.
       *
       * AND A SUCCESS LOOP IS A LOOP (2026-09-17): 17 calls since 09-10 had
       * one tool return the same successful answer 11–35 times and 16 of
       * them filed nothing. The eleventh identical call gets the tenth's
       * answer back instead of a dispatch; see toolCeiling.ts, rule 1.
       */
      if (this.endCallToolNames.has(name) && this.hangupWouldSilenceAToolAnswer()) {
        if (this.ended) return;
        this.hangupHoldsSinceLastLine += 1;
        this.hangupsHeld += 1;
        console.warn(hangupHeldMarker(name, this.hangupHoldsSinceLastLine));
        this.toolEvents.push({
          name,
          ok: false,
          succeeded: false,
          atMs: Date.now() - this.startedAtMs,
          error: "unvoiced_tool_result",
        });
        this.session.sendToolResult(callId, false, unvoicedToolResultRefusal(name));
        // A refusal the model must answer with words — the same settle as
        // any other refusal, so the follow-up is requested.
        this.toolCallSettled(true);
        return;
      }
      const verdict = this.ceiling.begin(name, args);
      if (!verdict.allow) {
        console.warn(ceilingMarker(name, verdict));
        this.toolEvents.push({
          name,
          ok: false,
          succeeded: false,
          atMs: Date.now() - this.startedAtMs,
          error: `ceiling:${verdict.reason}`,
        });
        if (this.ended) return;
        /**
         * WHAT THE MODEL GETS BACK depends on which limit fired. A failure
         * limit replays the tool's last REFUSAL, which the prompts know how
         * to speak. The identical-success limit (rule 1, 2026-09-17) replays
         * the tool's last ANSWER to those exact arguments — nothing false is
         * sent and the tool's cost is not paid an eleventh time — with `fix`
         * telling the model the answer has not changed. The per-tool success
         * limit has no single answer to replay and refuses with the
         * instruction alone.
         */
        if (verdict.reason === "identical-success") {
          this.session.sendToolResult(
            callId,
            true,
            ceilingReplay(name, verdict.count, this.ceiling.lastSuccessOutput(name, args)),
          );
        } else if (verdict.reason === "tool-successes") {
          this.session.sendToolResult(callId, false, successCeilingRefusal(name, verdict.count));
        } else {
          this.session.sendToolResult(
            callId,
            false,
            ceilingRefusal(name, verdict.reason, this.ceiling.lastFailureOutput(name)),
          );
        }
        // The agent still owes the caller words, so this settles like any
        // other refusal rather than short-circuiting the follow-up.
        this.toolCallSettled(true);
        return;
      }

      const result = await this.deps.agent.dispatch(name, args);
      // A caller transcript may have arrived while dispatch was awaiting the
      // agent's result. Recheck before sending an answer or arming a hangup.
      const output =
        (isEndCall ? ghostCallRefusal(args.reason, this.callerEverHeard) : null) ??
        decodeToolOutput(result.output);
      /**
       * `dispatch` answers `ok: true` whenever the tool RAN — a
       * `missing([...])` refusal comes back ok. The ceiling counts what the
       * tool actually decided, so the predicate has to read `success` out of
       * the tool's own envelope, not the transport's.
       *
       * Computed BEFORE the event is recorded, so the record carries the same
       * answer the ceiling acts on. It used to be worked out below the push,
       * which is how the durable record ended up with only the transport's
       * `ok` on it and the sweep ended up reading the wrong field.
       */
      const toolSucceeded =
        result.ok &&
        !(
          output !== null &&
          typeof output === "object" &&
          (output as Record<string, unknown>).success === false
        );
      // What the tool's own envelope said it FOUND, as distinct from whether
      // it worked. Read generically off the declared field rather than by
      // special-casing a tool name here, so the transport keeps knowing
      // nothing about any particular tool's meaning.
      const declaredOpenTicket =
        output !== null && typeof output === "object"
          ? (output as Record<string, unknown>).has_open_tickets
          : undefined;
      const namedReasonId = requestReasonIdFromTool(args, output);
      if (toolLeftATicket(name, toolSucceeded, output)) this.ticketFiledOnCall = true;
      this.toolEvents.push({
        name,
        ok: result.ok,
        succeeded: toolSucceeded,
        ...(typeof declaredOpenTicket === "boolean"
          ? { foundOpenTicket: declaredOpenTicket }
          : {}),
        ...(namedReasonId !== undefined ? { requestReasonId: namedReasonId } : {}),
        atMs: Date.now() - this.startedAtMs,
        ...(result.error ? { error: result.error } : {}),
      });
      this.ceiling.settle(name, args, toolSucceeded, output);
      if (this.ended) return;
      this.session.sendToolResult(callId, result.ok, output);
      /**
       * THE TRANSPORT STEP FOR A LANGUAGE SWITCH.
       *
       * Ordered exactly like the hangup below: the result reaches the model
       * FIRST, then the wire changes. Reversed, a `session.update` could land
       * between the model's call and its answer, and the turn that follows
       * would be generated against a config the model has not been told about.
       *
       * `settled` is left to the shared path at the bottom — the agent still
       * owes the caller words, now in their language, and this is not a
       * terminal tool.
       */
      if (this.languageToolNames.has(name)) {
        const next = languageToSwitchTo(output);
        // A switch to the language already in use is dropped here rather than
        // in the tool: this is the only place that knows what the session is
        // actually listening in right now.
        if (next && next !== this.spokenLanguage) {
          this.spokenLanguage = next;
          this.session.setSpokenLanguage(next);
          // v261: what a tool reads when it writes something the caller will
          // read after the call (the NPX booking confirmation text).
          noteCallLanguage(this.deps.context.callSid, next);
          console.info(languageMarker(next));
        }
      }
      if (this.endCallToolNames.has(name)) {
        if (guardsAllowedTermination(output)) {
          this.requestHangup(args.reason);
          this.toolCallSettled(false);
        } else {
          // A refusal still needs the agent to speak — its `say` wording
          // is in the result.
          this.toolCallSettled(true);
        }
        return;
      }
      // Submitting a function_call_output adds a conversation item; it does
      // NOT make the model speak. Without a follow-up the caller hears
      // nothing after a ticket is filed until the dead-air watchdog
      // disconnects them (Codex review, PR #227). requestResponse is
      // response-gated, so it is released only once the tool-carrying
      // response finishes — and coalesced above, so it fires once however
      // many tools that response carried.
      // v217: a bookkeeping answer (`nothing_to_say`) leaves nothing to put
      // into words — but the caller's own last words may still be owed a
      // reply, and then the hangup is held exactly as before.
      // Remembered so a caller who speaks AFTER this answer, before the agent
      // has said anything, gets v56's hold back (see onCallerTranscript).
      this.toolAnswerSeq = this.agentLineSeq;
      const nothingToSay = declaresNothingToSay(output);
      this.toolCallSettled(true, !nothingToSay || this.callerAwaitsAReply(), !nothingToSay);
      } finally {
        // Whichever way this dispatch ended, an end-call waiting on it may
        // now decide — after `toolCallSettled` above, so the guard it runs
        // sees the settled answer.
        if (!isEndCall) {
          this.pendingSiblings.delete(callId);
          this.wakeSiblingWaiters();
        }
      }
    })().catch(() => {
      // dispatch() is documented never to throw; if it somehow does, the
      // call still gets an answer rather than a stalled turn — and the
      // ceiling's reservation is released, or one throw would wedge this
      // tool shut for the rest of the call.
      this.ceiling.settle(name, args, false, undefined);
      if (!this.ended) {
        this.session.sendToolResult(callId, false, { error: "dispatch_failed" });
        this.toolCallSettled(true);
      }
    });
  }

  // ── Dead-air watchdog ────────────────────────────────────────────────

  /**
   * The upper bound, in milliseconds, on agent audio the caller has not
   * finished hearing yet.
   *
   * `response.done` means the PROVIDER finished GENERATING; Twilio's mark echo
   * is the only ground truth that audio reached the caller, and Grok streams
   * faster than real time. So at the moment the caller's window is armed, up
   * to every unechoed byte can still be sitting in Twilio's buffer.
   *
   * Deliberately an OVER-estimate: it counts audio a barge-in `clear` may have
   * already discarded, and it is not reduced by an intermediate mark echo.
   * Being too patient costs one line's worth of extra silence; being too eager
   * speaks over the agent's own question and, three strikes later, hangs up on
   * a caller who was listening.
   */
  private unplayedAudioMs(): number {
    return Math.ceil(this.unechoedAudioBytes / MULAW_BYTES_PER_MS);
  }

  /**
   * Tell Twilio to drop everything it has buffered, and forget it.
   *
   * ONE PLACE, because it is one fact with three consequences and the two
   * callers (a barge-in, a guardrail trip) had identical copies of it. A
   * `clear` that reset the accumulator at one site and not the other is the
   * drift this repo has already paid for elsewhere.
   *
   * THE ACCUMULATOR RESET IS NOT TIDINESS (Codex P2, #328 round 4). No mark is
   * emitted for discarded audio, and `unechoedAudioBytes` is otherwise cleared
   * only when the NEWEST mark echoes — so a caller who keeps interrupting never
   * lets one echo and every cleared turn stayed counted. The caller's silence
   * window then grows without limit and the ladder stops firing at all, which
   * defeats the protection it exists to provide. An earlier version of this
   * change claimed the over-estimate was "bounded to one agent turn"; it was
   * bounded to one turn that actually finished playing, which is not the same
   * thing and is not what a persistent interrupter produces.
   */
  private discardBufferedAudio(): void {
    this.sendFrame({ event: "clear", streamSid: this.deps.context.streamSid });
    // Twilio dropped it, so none of it can still be reaching the caller.
    this.unechoedAudioBytes = 0;
    this.assistantAudioPlaying = false;
  }

  private armDeadAir(cause: DeadAirCause, extraMs = 0): void {
    this.clearDeadAir();
    // Any other clock means the turn moved on; the next caller window is the full one.
    if (cause !== "caller") this.openingProceedArmed = false;
    this.deadAirCause = cause;
    // v183: the caller's silence starts when the agent's line finishes
    // PLAYING. `extraMs` is the unplayed audio, an upper bound on that, so a
    // mark Twilio is slow to echo makes the filed-silence clock more patient,
    // never less (Codex P2 on #434). A mark echo re-arms with 0.
    if (cause === "caller") this.callerWindowArmedAtMs = Date.now() + extraMs;
    // The caller's own window is SHORTER than the agent's, because it is not
    // a failure bound: it is how long a person is left in silence before
    // being spoken to. Everything else is unchanged.
    const base =
      cause === "caller"
        ? this.openingProceedArmed
          ? (this.deps.openingProceedMs ?? OPENING_PROCEED_MS)
          : (this.deps.silencePromptMs ?? SILENCE_PROMPT_MS)
        : (this.deps.deadAirMs ?? DEFAULT_DEAD_AIR_MS);
    this.deadAirTimer = this.setTimer(
      () => (cause === "caller" ? this.handleCallerSilence() : this.teardown("dead_air")),
      // transferWaitExtraMs joins EVERY window while a transfer attempt is
      // open — see noteTransferWaitStarting for why it is a state and not
      // a one-shot extension.
      base + extraMs + this.transferWaitExtraMs,
    );
  }

  /**
   * The caller has said nothing for a whole window. Speak, or let them go.
   *
   * Nothing here tears the call down until the prompts are spent, which is
   * the difference between this and the agent-side causes: silence on the
   * caller's side is not a fault to be bounded, it is a person who may not
   * be able to hear us — or a dialler that was never going to say anything.
   *
   * THE SIGN-OFF IS NOT SPOKEN HERE. Teardown closes the media stream, so a
   * line started now is cut mid-word; `handleAfterRedirect` says it over
   * TwiML once the stream is gone, which is the same reasoning
   * `blindTransfer` records for its own warning.
   */
  private handleCallerSilence(): void {
    if (this.ended) return;
    this.openingTurn = null;
    if (this.openingProceedArmed) {
      this.openingProceedArmed = false;
      if (!this.turnTakenSinceOpening()) {
        this.takeTurnAfterOpening();
        return;
      }
      // The turn is taken, so this short window is not the ladder's to act on.
      // A response still open owes its words and its watchdog runs; anything
      // else gets the full window. Speaking here would queue a second turn.
      this.openingProceedSettled = true;
      this.armDeadAir(this.session.isResponseActive() ? "response" : "caller");
      return;
    }
    // v131: stand down BEFORE speaking. A caller we have already heard
    // must never get the cannot-hear ladder, even after later quiet turns.
    if (this.callerEverHeard) {
      if (this.agentStalled() && this.stallNudgeStrikes < AGENT_STALL_NUDGE_LIMIT) {
        this.stallNudgeStrikes += 1;
        this.agentStallNudges += 1;
        console.info(
          `[bridge] the agent's last line asked the caller nothing on ${this.deps.context.callSid} — ` +
            `asking the agent to carry on (${this.stallNudgeStrikes} of ${AGENT_STALL_NUDGE_LIMIT})`,
        );
        // The agent's own prompt and the call so far decide what comes next;
        // nothing is said to the caller by the runtime. The agent now OWES a
        // turn, so the agent's watchdog runs, not the caller's window: a
        // provider slow to start must not get a second nudge queued behind
        // the first (Codex P2 on #404). The response's own completion
        // re-arms the caller's window, as every completed turn does.
        this.stallNudgePending = {
          epoch: this.session.getResponseEpoch(),
          followUps: this.followUps.requested,
        };
        this.session.requestResponse();
        this.armDeadAir("response");
        return;
      }
      this.silenceStoodDown = true;
      this.clearDeadAir();
      this.armFiledSilence();
      console.info(
        `[bridge] caller already transcribed on ${this.deps.context.callSid} — ` +
          `the silence ladder stands down without prompting or ending the call`,
      );
      return;
    }
    const limit = this.deps.silenceStrikeLimit ?? SILENCE_STRIKE_LIMIT;
    if (this.silenceStrikes >= limit) {
      this.silenceCut = true;
      console.warn(
        `[bridge] the caller said nothing after ${this.silenceStrikes} prompt(s) on ` +
          `${this.deps.context.callSid} — never transcribed, ending the call`,
      );
      this.teardown("caller_silent");
      return;
    }
    this.silenceStrikes += 1;
    this.silencePrompts += 1;
    console.info(
      `[bridge] no caller audio for one window on ${this.deps.context.callSid} — ` +
        `prompt ${this.silenceStrikes} of ${limit}`,
    );
    this.session.speak(SILENCE_PROMPT_LINE, { interruptible: true });
    // Re-armed HERE as well as by that line's own completion, which lands in
    // the same branch of `handleResponseDone`. Both, because a `speak` the
    // wire never turns into a response would otherwise leave the ladder with
    // nothing running and the call silent to the ceiling — and `armDeadAir`
    // clears first, so arming twice is one clock either way.
    this.armDeadAir("caller");
  }

  /**
   * True when the silence is the AGENT's: its last line handed the caller no
   * question, and nothing else is in motion that owns the silence (a hangup
   * on its way, a goodbye grace window, a transfer). A last line that ends in
   * a question is the caller's turn, and the caller may be thinking (the
   * operator's 2026-09-26 ruling); that silence stays theirs.
   */
  private agentStalled(): boolean {
    if (this.endRequested || this.goodbyeTimer !== null || this.transferInFlight) return false;
    const lines = this.transcriptLog.lines;
    const last = lines[lines.length - 1];
    if (last === undefined) return false;
    // A caller line last means the agent answered it with no words at all.
    if (!last.startsWith("AGENT: ")) return true;
    const said = last.slice(7).replace(/\[interrupted\]\s*$/, "").trim();
    return !ASKS_THE_CALLER.test(said);
  }

  /**
   * v183: the ladder has stood down for a heard caller. When a request was
   * filed on this call, start the clock that ends it after `FILED_SILENCE_MS`
   * of the caller saying nothing. Counted from the later of their last words
   * and the end of the agent's last line, so the time already spent in the
   * ladder's window counts and the agent's own speech never does.
   */
  private armFiledSilence(): void {
    this.clearFiledSilence();
    const windowMs = this.deps.filedSilenceMs ?? FILED_SILENCE_MS;
    if (windowMs <= 0 || !this.ticketFiledOnCall || this.ended) return;
    const now = Date.now();
    const quietSince = Math.max(this.lastCallerHeardAtMs ?? 0, this.callerWindowArmedAtMs ?? 0) || now;
    const remaining = Math.max(0, windowMs - (now - quietSince));
    this.filedSilenceTimer = this.setTimer(() => this.handleFiledSilence(), remaining);
  }

  private clearFiledSilence(): void {
    if (this.filedSilenceTimer !== null) {
      this.clearTimer(this.filedSilenceTimer);
      this.filedSilenceTimer = null;
    }
  }

  /**
   * THE SIGN-OFF IS NOT SPOKEN HERE, for the ladder's reason: teardown closes
   * the media stream, so a line started now is cut mid-word.
   * `handleAfterRedirect` says `RUNTIME_FILED_SILENCE_LINE` over TwiML.
   */
  private handleFiledSilence(): void {
    this.filedSilenceTimer = null;
    if (this.ended) return;
    // Anything else in motion owns the call's end, or will re-arm this clock
    // through the ladder once it completes.
    if (this.endRequested || this.transferInFlight || this.goodbyeTimer !== null) return;
    if (this.pendingToolCalls > 0 || this.followUpOwed || this.session.isResponseActive()) return;
    // Mid-sentence, or just finished speaking with their words not yet
    // transcribed (speech_stopped arms the response watchdog, so a debt is
    // open; Codex P2 on #434): their transcript or the agent's reply cancels
    // this when it lands. If it was only noise, look again one caller window
    // later.
    if (this.callerSpeaking || this.deadAirCause !== null) {
      this.filedSilenceTimer = this.setTimer(
        () => this.handleFiledSilence(),
        this.deps.silencePromptMs ?? SILENCE_PROMPT_MS,
      );
      return;
    }
    this.filedSilenceHangup = true;
    console.info(
      `[bridge] ${this.deps.context.callSid} filed_silence — the request is filed and the caller ` +
        `has said nothing for ${Math.round((this.deps.filedSilenceMs ?? FILED_SILENCE_MS) / 1000)}s; ending the call`,
    );
    this.teardown("filed_silence");
  }

  private clearDeadAir(): void {
    this.deadAirCause = null;
    if (this.deadAirTimer !== null) {
      this.clearTimer(this.deadAirTimer);
      this.deadAirTimer = null;
    }
  }

  private handleSessionFailure(err: Error): void {
    if (this.ended) return;
    void err;
    this.teardown("provider_failure");
  }

  private handleSessionClosed(): void {
    // Expected after our own teardown closed the session; anything else is
    // an unexpected mid-call death.
    if (this.ended) return;
    this.teardown("provider_failure");
  }

  private sendFrame(frame: TwilioOutboundFrame): boolean {
    try {
      return this.deps.twilio.sendFrame(frame) !== false;
    } catch {
      // A socket that died mid-frame is a hangup, handled by its own close
      // path — never an exception thrown up through an event handler.
      return false;
    }
  }

  // ── Exactly-once teardown ────────────────────────────────────────────

  /**
   * A warm transfer is about to replace the caller's stream. The redirect
   * ENDS the Media Stream, and the resulting stop/close was recorded as
   * caller_hangup — every successful runtime handoff persisted as an
   * ordinary hangup with transferred_to_human=false, corrupting exactly
   * the transfer metrics the migration is judged by (Codex, PR #230
   * round 2). Armed BEFORE the redirect, because the close can race the
   * redirect's own resolution; cleared when a redirect fails, so a later
   * genuine hangup is not mislabeled.
   */
  noteTransferStarting(method: "warm" | "blind" = "warm"): void {
    this.cancelGoodbye();
    this.transferInFlight = true;
    this.transferMethod = method;
  }

  noteTransferFailed(): void {
    this.transferInFlight = false;
    this.transferMethod = undefined;
  }

  private transferInFlight = false;
  /**
   * Which path moved the caller. Set with the flag above so the record can say
   * whether a human was PROVEN to answer — `blindTransfer.ts` states that
   * "every consumer that turns a TransferOutcome into a record or a ticket
   * status branches on `method`", and until 2026-09-15 the consumer that
   * writes the record was the one that could not, because the hook carried no
   * argument. 23 PCP tickets on 2026-09-14 claimed a human handoff on a dial
   * that only rang a queue.
   */
  private transferMethod: "warm" | "blind" | undefined;

  /**
   * A transfer attempt began: the handoff runs as an ordinary tool
   * dispatch, but its legitimate span is the office dial plus the
   * briefing-and-keypress wait — the accept window, far past any tool
   * budget. On the tool budget alone the watchdog tore the caller down as
   * dead_air at 45 seconds and onOutcome abandoned the office leg, so a
   * staffer who answered near the 40-45s ring limit was disconnected
   * mid-briefing before they could press a key (Codex, PR #230 round 3).
   *
   * The added budget is a STATE, not a one-shot re-arm: the spoken
   * "connecting you now" line completes mid-wait and its utterance-done
   * re-arms the watchdog (as does a caller remark), which would shrink
   * the window straight back to the tool budget. While the wait is open,
   * every armed window carries the wait's span on top of its own.
   */
  noteTransferWaitStarting(expectedWaitMs: number): void {
    if (this.ended) return;
    this.transferWaitExtraMs = expectedWaitMs;
    this.armDeadAir("response", TOOL_DISPATCH_GRACE_MS);
  }

  /** The attempt settled — accepted, failed, or abandoned. Normal budgets
   * apply again, and the tool window re-arms fresh: the agent owes the
   * caller its next words (the failure line, or nothing if the redirect
   * is already tearing the stream down). */
  noteTransferWaitSettled(): void {
    if (this.ended) return;
    this.transferWaitExtraMs = 0;
    this.armDeadAir("response", TOOL_DISPATCH_GRACE_MS);
  }

  private transferWaitExtraMs = 0;

  private teardown(outcome: CallOutcome, reason?: "goodbye_grace" | "media_gap"): void {
    if (this.ended) return;
    this.ended = true;
    this.cancelGoodbye();
    if (this.mediaGapTimer !== null) {
      this.clearTimer(this.mediaGapTimer);
      this.mediaGapTimer = null;
    }
    this.clearFiledSilence();
    // Whatever close event won the race — Twilio's stop frame, the socket
    // closing, the provider session dying as the stream ends — the caller
    // was moved to a human on purpose. That is the outcome.
    if (this.transferInFlight) outcome = "transferred";

    if (this.finalFallbackTimer !== null) {
      this.clearTimer(this.finalFallbackTimer);
      this.finalFallbackTimer = null;
    }
    if (this.maxCallTimer !== null) {
      this.clearTimer(this.maxCallTimer);
      this.maxCallTimer = null;
    }
    this.clearDeadAir();
    if (this.lateBatchTimer !== null) {
      this.clearTimer(this.lateBatchTimer);
      this.lateBatchTimer = null;
    }
    // An end-call waiting on a sibling or on its batch boundary is
    // released; it reads `ended` and returns.
    this.pendingSiblings.clear();
    this.awaitingToolResponseDone = false;
    this.lateBatchOpen = false;
    this.wakeSiblingWaiters();

    // A line still mid-delivery when the call ends was partially heard —
    // record it as interrupted; lines that never produced audio the caller
    // could hear are dropped.
    if (this.assistantAudioPlaying) {
      // Same invariant as the barge-in commit: audio was playing right up to
      // the end of the call, so the tail from these words is ~zero —
      // truthful, where measuring from an older line overstates dead air and
      // a caller who hung up mid-greeting got no tail at all.
      if (this.recordCutLine("[interrupted]")) {
      this.noteTranscript("agent");
      this.noteAgentWords();
    }
    }
    this.awaitingMark.length = 0;
    // Nothing to flush. The caller's lines were written as they arrived and
    // the greeting's was written when it started playing, so the record is
    // already in order. Teardown used to replay a buffer of held caller
    // lines here, and placing that replay correctly against a greeting still
    // in flight took three attempts (PR #241).
    this.transcriptLog.close();

    // Record the outcome BEFORE closing the socket: closing is what
    // advances Twilio past the stream.
    this.endedOutcome = outcome;
    this.deps.onOutcome(outcome);

    const usageAtTeardown = this.usage.result();
    if (usageAtTeardown) console.info(usageSummaryMarker(usageAtTeardown));
    const providerUsage = this.usage.summary();
    if (providerUsage) console.info(providerUsageMarker(providerUsage));

    if (this.deps.persistCallRecord) {
      const persist = this.deps.persistCallRecord;
      const record: VoiceCallRecord = {
        callSid: this.deps.context.callSid,
        streamSid: this.deps.context.streamSid,
        slug: this.deps.context.slug,
        callerPhone: this.deps.context.callerPhone,
        dialedNumber: this.deps.context.dialedNumber,
        ...(this.deps.context.direction ? { direction: this.deps.context.direction } : {}),
        outcome,
        ...(outcome === "transferred" && this.transferMethod
          ? { transferMethod: this.transferMethod }
          : {}),
        // v312: a billing call never keeps a card number the caller read out,
        // in the transcript or in the timed turns (a number split across turns
        // is found on the whole transcript, then written back turn by turn).
        ...cardFreeTranscript(this.deps.context.slug, this.transcriptLog.render(), this.transcriptLog.turns()),
        toolEvents: [...this.toolEvents],
        ...(usageAtTeardown ? { usage: usageAtTeardown } : {}),
        ...(providerUsage ? { providerUsage } : {}),
        agentTurns: this.agentTurns,
        interruptions: this.interruptions,
        hangupsHeld: this.hangupsHeld,
        silencePrompts: this.silencePrompts,
        silenceCut: this.silenceCut,
        silenceStoodDown: this.silenceStoodDown,
        agentStallNudges: this.agentStallNudges,
        goodbyeGraceHangup: this.goodbyeGraceHangup,
        mediaGapHangup: this.mediaGapHangup,
        filedSilenceHangup: this.filedSilenceHangup,
        providerMarkupCuts: this.providerMarkupCuts,
        providerMarkupHeard: this.providerMarkupHeard,
        ...(reason ? { teardownReason: reason } : {}),
        followUps: {
          ...this.followUps,
          lastUnanswered:
            this.lastFollowUpEpoch !== null &&
            this.session.getResponseEpoch() === this.lastFollowUpEpoch,
          ...this.followUpAudioAtTeardown(),
        },
        startedAtMs: this.startedAtMs,
        endedAtMs: Date.now(),
        // Independently: a greeting-only call has no caller-latency number
        // (first stays absent, never fabricated) but its tail window — from
        // the last words spoken to session end — is still real.
        ...(this.firstTranscriptAtMs !== undefined
          ? { firstTranscriptAtMs: this.firstTranscriptAtMs }
          : {}),
        ...(this.lastTranscriptAtMs !== undefined
          ? { lastTranscriptAtMs: this.lastTranscriptAtMs }
          : {}),
      };
      void persist(record).catch(() => {
        // Losing the record must never break teardown.
      });
    }

    try {
      this.session.close();
    } catch {
      // Session/transport may already be dead — teardown never throws.
    }
    try {
      this.deps.twilio.close();
    } catch {
      // Socket may already be closed — teardown never throws.
    }
  }
}

/**
 * The transcript and turns a call record keeps. Only the Billing line scrubs
 * (v312); every other lane is returned as recorded.
 */
export function cardFreeTranscript(
  slug: string,
  transcript: string,
  turns: TranscriptTurn[],
): { transcript: string; turns: TranscriptTurn[] } {
  if (slug !== "billing") return { transcript, turns };
  // A continuation line (a newline inside a turn) has no speaker prefix. Give it
  // its turn's speaker for the cross-turn pass, then take the prefix off again.
  const MARK = "\u0001";
  let speaker = "CALLER: ";
  const marked = transcript
    .split("\n")
    .map((l) => {
      const m = l.match(/^(CALLER|AGENT): ?/);
      if (m) {
        speaker = `${m[1]}: `;
        return l;
      }
      return `${speaker}${MARK}${l}`;
    })
    .join("\n");
  const scrubbedMarked = removeCardNumbers(marked);
  const clean = scrubbedMarked === marked ? transcript : scrubbedMarked.replace(new RegExp(`^(?:CALLER|AGENT): ${MARK}`, "gm"), "");
  if (clean === transcript) return { transcript, turns: scrubTurns(turns) };
  // The timed turns are scrubbed as their own conversation, one line per turn
  // (a newline inside a turn is folded to a space first), so a card split across
  // two turns is found even when neither half is a card alone.
  return { transcript: clean, turns: scrubTurns(turns) };
}

const turnPrefix = (t: TranscriptTurn) => (t.role === "caller" ? "CALLER: " : "AGENT: ");
function scrubTurns(turns: TranscriptTurn[]): TranscriptTurn[] {
  const prefix = turnPrefix;
  const asLines = turns.map((t) => `${prefix(t)}${t.text.replace(/\s*\n\s*/g, " ")}`);
  const scrubbed = removeCardNumbers(asLines.join("\n")).split("\n");
  const rebuilt =
    scrubbed.length === turns.length
      ? turns.map((t, i) => {
          const now = scrubbed[i].slice(prefix(t).length);
          return now === asLines[i].slice(prefix(t).length) ? t : { ...t, text: now };
        })
      : turns.map((t) => ({ ...t, text: removeCardNumbers(t.text) }));
  return rebuilt;
}
