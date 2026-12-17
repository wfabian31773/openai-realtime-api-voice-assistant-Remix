/**
 * THE ESCALATION RUNNER — what happens after the in-call transfer to the
 * on-call provider is not taken.
 *
 * The cadence (operator, 2026-11-23), per level of the chain:
 *   a. a text with the patient's details, then a call;
 *   b. no answer is logged as no answer, not as a failure;
 *   c. within 5 minutes of the level starting, a second call and a reminder
 *      text, 3 minutes after the first call ends (operator, 2026-11-30);
 *   d. a key press on any of our calls takes the patient and stops the chain;
 *   e/f. otherwise, 3 minutes after the level's last call ends, the next level
 *      (the region's medical director, then the final director) gets the same
 *      cadence.
 *
 * Level 0's first attempt is the in-call warm transfer, which the caller is
 * still on the line for. Everything after it is a callback: the patient is not
 * connected to the provider's call, so every text asks the provider to press a
 * key on our call (which stops the escalation) and then call the patient back.
 * The texts make no claim about whether the patient is still on the line with
 * the agent: when the reminder goes out they may well be.
 *
 * A key press anywhere stops the chain, and stays stopped: every move (a retry,
 * an escalation, the ringing guard) first looks for an accepted attempt on the
 * escalation and closes it as accepted instead of moving on, so a close that
 * lost a race with a tick is finished by the next move rather than undone.
 * Once a call is taken, any other call of ours still ringing for it is hung up.
 *
 * The state lives in the Hub (store.ts), not in this process. Every move is a
 * version-checked write, so a restart, a second process or a late webhook
 * cannot ring a level twice or skip one. A call whose status never comes back
 * is ended by the ringing guard (RING_GUARD_MS) and the chain carries on.
 */
import { preferredCallbackNumber } from "../../services/handoffPolicy";
import { urgentAlertTime } from "../../services/urgentTransferAlert";
import { buildFallbackSms, buildOnCallSms } from "./onCallText";
import { takeLink, type TapResult } from "./providerTakeLink";
import { NO_TEXT_PARAM, ON_CALL_ACK_PATH, ON_CALL_STATUS_PATH, providerCallTwiml, type AckReply } from "./providerCall";
import type { OnCallConfig } from "./config";
import { ABSENT_RECHECK_MS } from "./store";
import { levelLabel, noNumberNote, type ChainLevel, type ChainPlan } from "./rotation";
import type {
  AttemptOutcome,
  AttemptRow,
  EscalationPatch,
  EscalationRow,
  OnCallMode,
  OnCallStore,
  RoutingFacts,
  StoredDetails,
} from "./store";

/**
 * The gap from the end of a level's first call to that level's second call.
 * Operator, 2026-11-30: 3 minutes (it was 60 s, and the calls felt back to back).
 */
export const RETRY_GAP_MS = 180_000;
/**
 * A level's second call goes out no later than this after the level's first
 * call. 5 minutes: the operator's original rule ("a subsequent call ... with a
 * nudge sms within 5 minutes of the original call"). It is scheduled by
 * DEADLINE - RETRY_DIAL_SLACK_MS (4:30), so a normal ring-out still gets the
 * full RETRY_GAP_MS: a 30 s callback ring, a pickup through both prompts, or
 * an in-call transfer that rang up to 90 s all end before 1:30, and 1:30 +
 * 3:00 is 4:30. Only a longer call (a provider who listened for over 90 s and
 * pressed no key) has its gap cut short.
 */
export const LEVEL_RETRY_DEADLINE_MS = 300_000;
/**
 * The gap from the end of a level's last call that rang to the next level's
 * first call. Operator, 2026-11-30: 3 minutes. A call that never rang (no
 * dialable number, a dial Twilio refused) earns no gap of its own: the next
 * level is rung at once if no call at the level rang or the gap has passed.
 */
export const NEXT_LEVEL_GAP_MS = 180_000;
/**
 * How far ahead of LEVEL_RETRY_DEADLINE_MS a level's second call is scheduled
 * at the latest, so a tick's lag and the reminder text fit before the
 * deadline. The deadline itself is strict: a second call that would go out
 * after it (the runner was down or stalled, or the text was slow) is skipped,
 * with no reminder if it is not yet sent, and the chain moves to the next
 * level (review of #541, rounds 3 and 8).
 */
export const RETRY_DIAL_SLACK_MS = 30_000;

/**
 * Whether a placeCall rejection proves no call went out: Twilio answered the
 * request with a 4xx (a validation error, a bad number, a rate limit), or the
 * error was marked `notPlaced` before any request was sent. Anything else —
 * a timeout, ECONNRESET, a 5xx — leaves the outcome unknown.
 */
export function callWasNotPlaced(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { notPlaced?: unknown; status?: unknown };
  if (e.notPlaced === true) return true;
  return typeof e.status === "number" && e.status >= 400 && e.status < 500;
}
/** A call whose status never arrives is ended this long after it was placed. */
export const RING_GUARD_MS = 390_000;
export const CLAIM_LEASE_MS = 60_000;
export const TICK_MS = 10_000;
export const CLAIM_LIMIT = 10;
/**
 * A tick stops waiting for its rows after this long, so one send that never
 * answers (the Hub pool has no statement timeout) cannot hold every later tick
 * back. The row keeps going on its own: every send is made after the
 * version-checked "ringing" write, a row claimed again after its lease has a
 * new version, so a late step lands nothing over the next one, and a step
 * re-reads its row before it places a call (ring()).
 *
 * Shorter than the lease, so the tick that runs after a slow one finds the
 * slow one's rows still leased for the margin, and does not claim a row the
 * slow tick is still on in the ordinary case (review of #514, round 4: the two
 * were equal, so the lease ran out the moment the next tick could start).
 */
export const TICK_BUDGET_MS = CLAIM_LEASE_MS - 15_000;
/**
 * How many ticks may still be waiting past their budget before the runner
 * stops claiming more rows. Under a stalled store or Twilio every tick would
 * otherwise start another claim and more sends that hang beside the last ones
 * (review of #514, round 9). One or two slow ticks still let the next tick run,
 * which is what the budget is for.
 */
export const MAX_LATE_TICKS = 3;
/**
 * A late tick stops counting after this long, so work that never answers (a
 * pool connection that never returns) cannot stop the chain for good. The
 * ringing guard: by then every row such a tick was on is due again anyway.
 */
export const LATE_TICK_FORGET_MS = RING_GUARD_MS;
/** How long the provider's phone rings before Twilio gives up. */
export const PROVIDER_RING_SECONDS = 30;
/** The provider's call can never run longer than this. */
export const PROVIDER_CALL_LIMIT_SECONDS = 300;
/** Calls per level, the in-call transfer counted as level 0's first. */
export const ATTEMPTS_PER_LEVEL = 2;
/**
 * An escalation that comes due this long after it opened rings nobody. A
 * full chain takes about 26 minutes (four levels, 3-minute gaps); a row this old means the runner was
 * down or a close kept failing, and a provider woken now would be hours late
 * for a call another level may already have taken. The urgent number is told
 * instead.
 */
export const STALE_ESCALATION_MS = 2 * 3_600_000;
/**
 * How long a draining runner (the rotation switched off) keeps ticking at
 * most: past this every chain it could finish is stale, and one that is still
 * active has nothing left that would move it.
 */
export const DRAIN_WINDOW_MS = STALE_ESCALATION_MS + RING_GUARD_MS + 10 * 60_000;
/** How long a text waits for the ticket id before it goes without. */
const TICKET_LOOKUP_MS = 1500;
/** What the urgent number is told when a draining runner stops a chain. */
export const SWITCHED_OFF_REASON = "the on-call rotation was switched off while it was running";

/** Short on purpose: the text's budget is 4 segments (onCallText.ts), and the taken link below it does the same job. */
const PRESS_A_KEY = "Press any key on our call, or tap Taken below, to stop the escalation.";
/** The same, when the text carries Call patient in place of Taken (patientCallback.ts). */
export const PRESS_A_KEY_OR_CALL = "Press any key on our call, or tap Call patient below, to stop the escalation.";

/** A synthetic test level's id is negative; the foreign keys take a real one or nothing. */
function storedProviderId(id: number): number | null {
  return id > 0 ? id : null;
}

function isPhone(p: string | undefined | null): p is string {
  return typeof p === "string" && /^\+\d{10,15}$/.test(p);
}

export type WarmOutcome = "accepted" | "no_answer" | "declined" | "busy" | "failed";

export interface InCallTransferResult {
  callSid: string;
  mode: OnCallMode;
  plan: ChainPlan;
  routing: RoutingFacts;
  details: StoredDetails | null;
  callerNumber: string | null;
  warm: { outcome: WarmOutcome; dialedTo: string; endedAt: Date; providerCallSid?: string | null };
  /** When the in-call transfer started: level 0's clock. */
  levelStartedAt: Date;
  /** The full-details text sent to level 0 before the in-call dial. */
  preDialSms?: { ok: boolean; sid: string | null; at: Date } | null;
  /**
   * The same text's record when it had not settled at the hand-off: logged
   * once it does (null when it never did), never waited on, so the chain opens
   * without it (review of #514, round 15).
   */
  preDialSmsLate?: Promise<{ ok: boolean; sid: string | null; at: Date } | null>;
}

/** What a throw inside `ringLevel` left behind: the call's attempt, and whether Twilio has the call. */
interface RingState {
  call: AttemptRow | null;
  placed: boolean;
}

export interface OnCallRunnerDeps {
  store: OnCallStore;
  config: OnCallConfig;
  /** The public host the provider-call webhooks are reached on. */
  host: string;
  /** The env the "Taken" link is signed from (providerTakeLink.ts). Absent: texts carry no link. */
  linkEnv?: Record<string, string | undefined>;
  /**
   * The "Call patient" link for one level (patientCallback.ts), or null when
   * no clinic number is set. Absent: texts carry no such link.
   */
  callPatientLink?: (escalationId: number, levelIndex: number) => string | null;
  /**
   * `callSid` names the caller's call: the wiring puts it on the text's
   * delivery-status callback, so a text the carrier refuses can be found again.
   */
  sendSms(input: { to: string; from: string; body: string; callSid?: string }): Promise<{ sid: string }>;
  /**
   * The ticket the call already holds, when there is one: the texts carry its
   * id. Best effort: a failure or a slow read sends the text without it.
   */
  ticketNumberFor?(callSid: string): Promise<string | undefined>;
  placeCall(input: {
    to: string;
    from: string;
    twiml: string;
    statusCallback: string;
    timeout: number;
    timeLimit: number;
  }): Promise<{ sid: string }>;
  /**
   * The text that says nobody took the call: to URGENT_NOTIFICATION_NUMBER in
   * live mode, and to the test list when the chain or the rotation is in test
   * mode, so a test chain never tells a real person to call a test caller.
   * `plan` is the chain's own plan: a test chain still open after the
   * rotation is switched to live has no test list to read, and its plan's
   * numbers are test numbers by construction (review of #514, round 6).
   */
  notifyUrgent(body: string, mode: OnCallMode, plan?: ChainPlan): Promise<void>;
  /** Hang up one of our provider calls (Twilio status=completed). */
  endCall(providerCallSid: string): Promise<void>;
  now?: () => Date;
  log?: (line: string) => void;
  /** For tests: how long a tick waits for its rows. TICK_BUDGET_MS. */
  tickBudgetMs?: number;
  /** For tests: how long a late tick counts. LATE_TICK_FORGET_MS. */
  lateTickForgetMs?: number;
  /**
   * The rotation is switched off and this runner only finishes the chains
   * still open from before (review of #514, round 15). It opens no chain and
   * rings or texts no provider: a key press on one of the chain's calls still
   * takes the patient, a call's status still ends its attempt, and a chain
   * that would ring its next level is closed instead, with one text to the
   * urgent number saying nobody else will be called. Its timer stops once no
   * chain is open, or after DRAIN_WINDOW_MS.
   */
  draining?: boolean;
}

export interface OnCallRunner {
  /** True for the switched-off runner that only finishes chains left open. */
  readonly draining?: boolean;
  afterInCallTransfer(r: InCallTransferResult): Promise<EscalationRow | null>;
  tick(): Promise<void>;
  onProviderAck(attemptId: number, digits: string): Promise<AckReply>;
  onProviderStatus(attemptId: number, callStatus: string): Promise<void>;
  /**
   * Twilio's delivery status for one of our texts (smsStatus.ts). A text that
   * came back failed or undelivered, on a chain that is still looking for a
   * provider, is followed by one short fallback text.
   */
  onSmsStatus(callSid: string, messageSid: string, status: string, errorCode: string): Promise<void>;
  /** The "Taken" button from the link in a level's text (providerTakeLink.ts). */
  onProviderTap(escalationId: number, levelIndex: number): Promise<TapResult>;
  start(): void;
  stop(): void;
}

/**
 * Twilio's terminal call status, as an attempt outcome. Anything else is ignored.
 *
 * `completed` means the phone was picked up (by a person or a voicemail) and
 * the call ended with no key pressed, usually a hang-up during the prompt: the
 * same `declined` the key-press webhook records for a pickup that presses
 * nothing, not a call that rang out (review of #514, round 8). A pickup that
 * pressed a key was already ended as `accepted`, so this status moves nothing.
 */
export function outcomeForCallStatus(status: string): Exclude<AttemptOutcome, "in_progress"> | null {
  switch (status) {
    case "completed":
      return "declined";
    case "no-answer":
      return "no_answer";
    case "busy":
      return "busy";
    case "failed":
    case "canceled":
      return "failed";
    default:
      return null;
  }
}

/** The note that heads a background text: why it is coming and what to do. */
export function attemptNote(e: Pick<EscalationRow, "levelIndex" | "attemptNo" | "plan" | "routing" | "mode">): string {
  const parts: string[] = [];
  if (e.attemptNo > 1) {
    parts.push(
      e.levelIndex === 0
        ? "REMINDER: patient still waiting. Calling you again."
        : "REMINDER: calling you again.",
    );
  } else if (e.levelIndex > 0) {
    // The level rung before this one, and any between that were passed over
    // for having no number: those were never called, so they are named as
    // skipped and never as having not taken it (review of #514, round 10).
    const skipped: ChainLevel[] = [];
    let rung: ChainLevel | undefined;
    for (let i = e.levelIndex - 1; i >= 0; i--) {
      const l = e.plan.levels[i];
      if (!l) continue;
      if (isPhone(l.phone)) {
        rung = l;
        break;
      }
      skipped.unshift(l);
    }
    const said: string[] = [];
    if (rung || skipped.length === 0) said.push(`${rung?.name ?? "On-call provider"} did not take it.`);
    const skip = noNumberNote(skipped);
    if (skip) said.push(skip);
    parts.push(`ESCALATED: ${said.join(" ")}`);
  }
  parts.push(PRESS_A_KEY);
  if (e.routing.note) parts.push(e.routing.note);
  const note = parts.join(" ");
  return e.mode === "test" ? `[TEST MODE] ${note}` : note;
}

export function staleNote(e: Pick<EscalationRow, "mode">): string {
  const note =
    "THE ON-CALL ESCALATION STOPPED — it was more than two hours old when it came due, so nobody else will be called. " +
    "If no provider has reached this patient, please call them back now.";
  return e.mode === "test" ? `[TEST MODE] ${note}` : note;
}

/** A chain stopped before it rang a level it had planned. */
export function stoppedNote(e: Pick<EscalationRow, "mode">, why: string): string {
  const note =
    `THE ON-CALL ESCALATION STOPPED — ${why}, so nobody else will be called. ` +
    "If no provider has reached this patient, please call them back now.";
  return e.mode === "test" ? `[TEST MODE] ${note}` : note;
}

/**
 * What the urgent number is told when a provider presses a key on one of our
 * calls after the chain ended with nobody taking the patient. Plain text: the
 * ended row's patient details are cleared, so it names the conversation, not
 * the patient.
 */
export function lateKeyNote(e: Pick<EscalationRow, "mode" | "callSid">, who: string, time: string): string {
  const note =
    `UPDATE ${time}: ${who} pressed a key on our call after this patient's on-call escalation had ended. ` +
    `They were asked to call the patient back if they can. Conversation ${e.callSid}.`;
  return e.mode === "test" ? `[TEST MODE] ${note}` : note;
}

export function exhaustedNote(e: Pick<EscalationRow, "plan" | "mode">): string {
  const n = e.plan.levels.length;
  const note =
    `NOBODY TOOK THIS URGENT CALL — all ${n} on-call level${n === 1 ? " was" : "s were"} tried and none took it. ` +
    "Please call this patient back now.";
  return e.mode === "test" ? `[TEST MODE] ${note}` : note;
}

export function createOnCallRunner(deps: OnCallRunnerDeps): OnCallRunner {
  const { store, config } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(line));
  let running = false;
  let timer: NodeJS.Timeout | null = null;
  // A draining runner: when its timer first started, and whether it has said it stopped.
  let drainSince: number | null = null;
  let drainDone = false;
  // When a draining runner first found the tables unavailable. One answer is
  // not taken as final: a Hub error at that moment reads the same as tables
  // that are not there, so the drain waits for the store's own re-check.
  let drainUnavailableSince: number | null = null;
  // The ticks still waiting past their budget, each until its work settles or
  // LATE_TICK_FORGET_MS passes, whichever is first.
  const lateTicks = new Set<symbol>();
  let pauseLogged = false;

  const url = (path: string, attemptId: number, opts?: { textSent: boolean }) =>
    `https://${deps.host}${path}?attempt=${attemptId}${opts && !opts.textSent ? `&${NO_TEXT_PARAM}=0` : ""}`;

  /**
   * Whether a text with the patient's details reached this number on this
   * escalation: any sent text or reminder text to it (the pre-dial text, the
   * first text or a reminder all carry the details and the callback number).
   */
  async function detailsTextReached(escalationId: number, callSid: string, phone: string | null): Promise<boolean> {
    if (!phone) return false;
    return (await store.attemptsFor(callSid)).some(
      (x) =>
        x.escalationId === escalationId &&
        (x.kind === "sms" || x.kind === "nudge_sms") &&
        x.outcome === "sent" &&
        x.dialedTo === phone,
    );
  }

  /**
   * The reply to a key press that took the patient. When no details text
   * reached that number, the callback number is read on the call instead of
   * pointing at a text that never arrived (review of #514, round 12). `e` is
   * read before the escalation closes, since closing clears its details. A
   * read that fails reads the number anyway: saying it twice costs nothing.
   */
  async function acceptedReply(e: EscalationRow, a: AttemptRow): Promise<AckReply> {
    let reached = false;
    try {
      reached = await detailsTextReached(e.id, a.callSid, a.dialedTo);
    } catch (err) {
      log(`[ON-CALL] ${a.callSid}: could not read whether the details text was sent: ${(err as Error)?.message ?? err}`);
    }
    // A text the API accepted is not a text that arrived: the carrier can still
    // refuse it (2026-12-13, error 30019). So the callback number is read on
    // every accepted call, whether or not a text was sent.
    if (reached) log(`[ON-CALL] ${a.callSid}: level ${a.levelIndex} took the patient; the callback number is read aloud as well as texted`);
    const details = e.details as { callbackNumber?: string } | null;
    const callbackNumber =
      preferredCallbackNumber({ collected: details?.callbackNumber, callerId: e.callerNumber }) ?? null;
    return { result: "accepted", noText: true, callbackNumber };
  }

  // Texts whose status already drew a fallback (or are one), and the recipients
  // that already had one on an escalation: bounded, oldest first.
  const fallbackSent = new Set<string>();
  const fallbackSids = new Set<string>();
  const fallbackTo = new Set<string>();

  // Attempts whose late key press has already told the urgent number, so a
  // press that reaches us twice sends one update. Bounded, oldest first.
  const lateKeyNotified = new Set<number>();

  /**
   * The reply to a key press on a chain that ended with nobody taking the
   * patient (exhausted, failed or cancelled). The urgent number was already
   * told to call the patient back, so the provider is told that, and asked to
   * call too if they can, and the urgent number is told a provider pressed a
   * key (review of #514, round 13). Nothing is recorded as taken: the chain
   * is over and its details are cleared. A read of the texts that fails says
   * the line that points at no text.
   */
  async function tooLate(row: EscalationRow, a: AttemptRow): Promise<AckReply> {
    log(`[ON-CALL] ${a.callSid}: a key press at level ${a.levelIndex} (${a.role}) after the chain ended ${row.status}; told nobody was reached in time`);
    if (!lateKeyNotified.has(a.id)) {
      lateKeyNotified.add(a.id);
      if (lateKeyNotified.size > 500) lateKeyNotified.delete(lateKeyNotified.values().next().value as number);
      const level = row.plan.levels[a.levelIndex];
      const who = level ? levelLabel(level) : `The level ${a.levelIndex} provider`;
      // Not awaited: the reply is TwiML the provider is waiting on, and a slow
      // send must not hold it past Twilio's webhook timeout (review of #514,
      // round 14). notifyQuietly catches and logs its own failure.
      void notifyQuietly(lateKeyNote(row, who, urgentAlertTime(now())), a.callSid, row.mode, row.plan);
    }
    let reached = false;
    try {
      reached = await detailsTextReached(row.id, a.callSid, a.dialedTo);
    } catch (err) {
      log(`[ON-CALL] ${a.callSid}: could not read whether the details text was sent: ${(err as Error)?.message ?? err}`);
    }
    return reached ? "too_late" : { result: "too_late", noText: true };
  }

  /**
   * The ticket the call already holds, for the text. Raced against a short
   * wait: a slow or failing read sends the text without the id, never later.
   */
  const ticketFor = async (callSid: string): Promise<string | undefined> => {
    if (!deps.ticketNumberFor) return undefined;
    try {
      let timer: NodeJS.Timeout | undefined;
      const found = await Promise.race([
        deps.ticketNumberFor(callSid).finally(() => timer && clearTimeout(timer)),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), TICKET_LOOKUP_MS);
        }),
      ]);
      return found || undefined;
    } catch (err) {
      log(`[ON-CALL] ${callSid}: the ticket id for the text could not be read: ${(err as Error)?.message ?? err}`);
      return undefined;
    }
  };

  /** The link a level's text carries, or null (draining runner, no key, no host). */
  const linkFor = (e: Pick<EscalationRow, "id" | "levelIndex">) =>
    deps.linkEnv && !deps.draining ? takeLink(deps.linkEnv, deps.host, e.id, e.levelIndex) : null;

  /** The "Call patient" link a level's text carries, or null. Never from a draining runner. */
  const callLinkFor = (e: Pick<EscalationRow, "id" | "levelIndex">) =>
    deps.callPatientLink && !deps.draining ? deps.callPatientLink(e.id, e.levelIndex) : null;

  const textFor = (e: EscalationRow, note: string, withTakeLink = false, ticketNumber?: string) => {
    // Wayne, 2026-12-15: call the patient from a clinic number, provider joined
    // only once they answer. "There is no need for a taken button any longer":
    // once the clinic number is set, Call patient replaces Taken (it takes the
    // patient the same way). Without it, the Taken link stays (2026-12-12).
    // Only a level's own text carries either; notices about a closed chain do not.
    const callLink = withTakeLink ? callLinkFor(e) : null;
    return buildOnCallSms({
      kind: "callback",
      time: urgentAlertTime(now()),
      ...(ticketNumber ? { ticketNumber } : {}),
      callerNumber: e.callerNumber ?? undefined,
      details: (e.details ?? undefined) as any,
      note: callLink ? note.replace(PRESS_A_KEY, PRESS_A_KEY_OR_CALL) : note,
      link: withTakeLink && !callLink ? linkFor(e) : null,
      callLink,
    });
  };

  /**
   * Never rings a number outside the test list while either side is in test
   * mode. A level with no phone rings nobody either way, so it is not outside
   * the list: it is skipped below as it would be live (review of #514).
   */
  const outsideTheTestList = (e: EscalationRow, level: ChainLevel) =>
    (e.mode === "test" || config.mode === "test") &&
    isPhone(level.phone) &&
    !config.testPhones.includes(level.phone);

  async function notifyQuietly(body: string, callSid: string, mode: OnCallMode, plan: ChainPlan) {
    try {
      await deps.notifyUrgent(body, mode, plan);
    } catch (err) {
      log(`[ON-CALL] ${callSid}: the urgent notification failed: ${(err as Error)?.message ?? err}`);
    }
  }

  /**
   * Close a chain a draining runner would otherwise ring on: cancelled, with
   * one text to the urgent number. False when another move got there first.
   */
  async function closeSwitchedOff(e: EscalationRow): Promise<boolean> {
    const closed = await store.closeEscalation(e.id, e.version, { status: "cancelled", nextAt: null });
    if (!closed) return false;
    log(`[ON-CALL] ${e.callSid}: the rotation is off; closed at level ${e.levelIndex}, nobody else is called`);
    await notifyQuietly(textFor(e, stoppedNote(e, SWITCHED_OFF_REASON)), e.callSid, e.mode, e.plan);
    return true;
  }

  /** Hang up one of our calls; a failure is logged, never thrown. */
  async function hangUp(providerCallSid: string | null, callSid: string) {
    if (!providerCallSid) return;
    try {
      await deps.endCall(providerCallSid);
    } catch (err) {
      log(`[ON-CALL] ${callSid}: could not hang up a provider call: ${(err as Error)?.message ?? err}`);
    }
  }

  /**
   * Whether another call took the patient while this attempt's call was being
   * placed: the escalation was closed as accepted by another attempt.
   * (closeAsTaken writes taken_elsewhere only after that close, so the
   * escalation row alone answers it.) The attempt is ended here if the close
   * left it open, so the status its hang-up brings back moves nothing;
   * endAttempt ends only an open attempt. A key press on this very call,
   * before the dial returned, took the patient for it, and it is not hung
   * up. A read that fails answers false: the call rings as it would have,
   * and rings out on its own.
   */
  async function takenElsewhereWhileDialling(row: EscalationRow, attempt: AttemptRow): Promise<boolean> {
    let esc: EscalationRow | null;
    try {
      esc = await store.getEscalation(row.id);
    } catch (err) {
      log(
        `[ON-CALL] ${row.callSid}: could not check whether level ${row.levelIndex}'s call is still needed: ${(err as Error)?.message ?? err}`,
      );
      return false;
    }
    if (esc?.status !== "accepted" || esc.acceptedAttemptId === attempt.id) return false;
    try {
      await store.endAttempt(attempt.id, "taken_elsewhere", now());
    } catch (err) {
      log(`[ON-CALL] ${row.callSid}: could not end level ${row.levelIndex}'s unneeded call: ${(err as Error)?.message ?? err}`);
    }
    return true;
  }

  /** The attempt on this escalation that took the patient, if any. */
  async function acceptedAttempt(e: EscalationRow): Promise<AttemptRow | null> {
    const attempts = await store.attemptsFor(e.callSid);
    return attempts.find((a) => a.escalationId === e.id && a.outcome === "accepted") ?? null;
  }

  /**
   * Close the escalation as accepted by this attempt, then hang up any other
   * call of ours still ringing for it. Retries on a version race. Answers the
   * row as it ends up and whether this call closed it, or a null row when it
   * could not be closed (the next move finds the accepted attempt and closes
   * it then).
   */
  async function closeAsTaken(
    escalationId: number,
    by: AttemptRow,
  ): Promise<{ row: EscalationRow | null; byThis: boolean }> {
    let row: EscalationRow | null = null;
    let byThis = false;
    for (let i = 0; i < 5 && !row; i++) {
      const cur = await store.getEscalation(escalationId);
      if (!cur) return { row: null, byThis: false };
      if (cur.status !== "active") {
        row = cur;
        break;
      }
      row = await store.closeEscalation(cur.id, cur.version, {
        status: "accepted",
        acceptedBy: by.providerId,
        acceptedAt: by.endedAt ?? now(),
        acceptedAttemptId: by.id,
        nextAt: null,
      });
      byThis = row !== null;
    }
    if (!row) {
      log(`[ON-CALL] ${by.callSid}: taken at level ${by.levelIndex}, but the close lost five races; the next move closes it`);
      return { row: null, byThis: false };
    }
    if (row.status === "accepted") {
      const others = (await store.attemptsFor(by.callSid)).filter(
        (a) => a.escalationId === escalationId && a.id !== by.id && a.kind === "call" && a.outcome === "in_progress",
      );
      for (const a of others) {
        // Ended first, so the status the hang-up brings back moves nothing.
        await store.endAttempt(a.id, "taken_elsewhere", now());
        // Not awaited, for the same reason as the late-key update: a key
        // press's reply must not wait on Twilio hanging up another call.
        // hangUp catches and logs its own failure.
        void hangUp(a.providerCallSid, a.callSid);
      }
    }
    return { row, byThis };
  }

  /**
   * Move the chain on from (level, attempt) once that attempt's call is over.
   * Read fresh every time, and only from the attempt it names, so a late or a
   * duplicate webhook cannot move it twice.
   */
  async function advance(
    escalationId: number,
    levelIndex: number,
    attemptNo: number,
    opts: { retryThisLevel?: boolean; neverRang?: boolean; lastEndedAt?: number } = {},
  ): Promise<void> {
    // A level with no number cannot be rung on a retry either, so it goes
    // straight to the next level instead of waiting out a retry gap.
    const retryThisLevel = opts.retryThisLevel ?? true;
    // A last call that never rang gave nobody a chance to answer, so the next
    // level is rung at once rather than after NEXT_LEVEL_GAP_MS.
    const nextLevelGap = opts.neverRang ? 0 : NEXT_LEVEL_GAP_MS;
    for (let i = 0; i < 3; i++) {
      const e = await store.getEscalation(escalationId);
      if (!e || e.status !== "active" || e.levelIndex !== levelIndex || e.attemptNo !== attemptNo || e.phase !== "ringing") {
        return;
      }
      // A key press anywhere on the chain stops it, even one whose close lost a race.
      const taken = await acceptedAttempt(e);
      if (taken) {
        await closeAsTaken(e.id, taken);
        return;
      }
      const t = now().getTime();
      const retry = retryThisLevel && attemptNo < ATTEMPTS_PER_LEVEL;
      if (deps.draining && (retry || levelIndex + 1 < e.plan.levels.length)) {
        // The rotation is off: nobody else is rung, the urgent number is told.
        if (await closeSwitchedOff(e)) return;
      } else if (retry) {
        // The retry window runs from the level's first call as it actually
        // went out, not from when the level was due: a runner that resumed
        // late would otherwise find the window spent and ring the retry the
        // moment the first call ended (review of #541, round 2).
        // The gap runs from when the level's last call ended: now, or, on
        // the guard's recovery of a move that lost its races, the recorded
        // end. If the first call's start cannot be read, the window is not
        // known and the full gap is kept rather than cut to nothing (review
        // of #541, round 4).
        const ended = Math.min(t, opts.lastEndedAt ?? t);
        const clock = await levelClockStart(e, levelIndex);
        const gapEnd = ended + RETRY_GAP_MS;
        const next = Math.max(t, clock == null ? gapEnd : Math.min(gapEnd, clock + LEVEL_RETRY_DEADLINE_MS - RETRY_DIAL_SLACK_MS));
        const patch: EscalationPatch = { attemptNo: attemptNo + 1, phase: "due", nextAt: new Date(next), releaseLease: true };
        if (await store.updateEscalation(e.id, e.version, patch)) return;
      } else if (levelIndex + 1 < e.plan.levels.length) {
        // The next level starts when it is due to ring, so its own retry
        // deadline is measured from its first call, not from the gap.
        // The gap runs from the end of the level's last call that rang, as
        // recorded, whichever path moves the chain (a status, the guard's
        // recovery, a skipped retry): a call that never rang earns no gap,
        // and a gap that has already passed is not restarted (review of #541,
        // rounds 4-7). If the calls cannot be read, the caller's view holds.
        let lastRang: number | null | undefined;
        try {
          lastRang = await levelLastRangEnded(e, levelIndex);
        } catch (err) {
          log(`[ON-CALL] ${e.callSid}: could not read level ${levelIndex}'s calls: ${(err as Error)?.message ?? err}`);
        }
        const ended = Math.min(t, opts.lastEndedAt ?? t);
        const at = new Date(
          lastRang === undefined ? ended + nextLevelGap : lastRang === null ? t : Math.max(t, lastRang + NEXT_LEVEL_GAP_MS),
        );
        const patch: EscalationPatch = {
          levelIndex: levelIndex + 1,
          attemptNo: 1,
          phase: "due",
          nextAt: at,
          levelStartedAt: at,
          releaseLease: true,
        };
        if (await store.updateEscalation(e.id, e.version, patch)) {
          log(`[ON-CALL] ${e.callSid}: escalated to level ${levelIndex + 1} (${e.plan.levels[levelIndex + 1].role})`);
          return;
        }
      } else {
        const closed = await store.closeEscalation(e.id, e.version, { status: "exhausted", nextAt: null });
        if (closed) {
          log(`[ON-CALL] ${e.callSid}: every level tried, nobody took it`);
          await notifyQuietly(textFor(e, exhaustedNote(e)), e.callSid, e.mode, e.plan);
          return;
        }
      }
    }
    // Every try lost a race. Bring the row due instead of leaving it for the
    // ringing guard: the next tick reads it as a ringing row past its time and
    // runs this move again, seconds from now rather than minutes.
    log(`[ON-CALL] escalation ${escalationId}: could not advance after three tries; bringing it due`);
    try {
      await dueNow(escalationId);
    } catch (err) {
      log(`[ON-CALL] escalation ${escalationId}: could not bring it due: ${(err as Error)?.message ?? err}`);
    }
  }

  /**
   * When a level's retry window opens: its first call's logged start (taken
   * just before the dial), or levelStartedAt when no such call is recorded.
   * Never earlier than levelStartedAt. Null when the attempts cannot be read:
   * the window is then unknown, and the callers keep the full gap or ring.
   */
  async function levelClockStart(e: EscalationRow, levelIndex: number): Promise<number | null> {
    const due = e.levelStartedAt.getTime();
    try {
      const first = (await store.attemptsFor(e.callSid)).find(
        (a) =>
          a.escalationId === e.id &&
          a.kind === "call" &&
          a.levelIndex === levelIndex &&
          a.attemptNo === 1 &&
          a.dialedTo != null,
      );
      return first ? Math.max(due, first.startedAt.getTime()) : due;
    } catch (err) {
      log(`[ON-CALL] ${e.callSid}: could not read level ${levelIndex}'s first call: ${(err as Error)?.message ?? err}`);
      return null;
    }
  }

  /**
   * Skip a level's second call that would go out more than
   * after its 5-minute deadline and move the chain on, 3 minutes after
   * the level's last call ended or now. True when it was skipped.
   */
  async function skippedLateRetry(row: EscalationRow, retryDeadline: number): Promise<boolean> {
    const t = now().getTime();
    if (!(t > retryDeadline)) return false;
    log(
      `[ON-CALL] ${row.callSid}: level ${row.levelIndex}'s second call would go out ${Math.round((t - retryDeadline) / 1000)} s past its 5-minute window; skipped, moving on`,
    );
    try {
      // advance times the next level from the level's last call that rang.
      await advance(row.id, row.levelIndex, row.attemptNo, { retryThisLevel: false });
    } catch (err) {
      log(
        `[ON-CALL] ${row.callSid}: could not move on from level ${row.levelIndex}; the ringing guard moves it in ${Math.round(RING_GUARD_MS / 1000)} s: ${(err as Error)?.message ?? err}`,
      );
    }
    return true;
  }

  /**
   * When the level's last call that rang ended (a call or the in-call
   * transfer, not one that ended "failed": that one never rang), or null if
   * none did.
   */
  async function levelLastRangEnded(e: EscalationRow, levelIndex: number): Promise<number | null> {
    const ends = (await store.attemptsFor(e.callSid))
      .filter(
        (a) =>
          a.escalationId === e.id &&
          a.levelIndex === levelIndex &&
          (a.kind === "call" || a.kind === "warm_transfer") &&
          a.outcome !== "failed",
      )
      .map((a) => a.endedAt?.getTime())
      .filter((x): x is number => typeof x === "number");
    return ends.length ? Math.max(...ends) : null;
  }

  async function endAndAdvance(a: AttemptRow, outcome: Exclude<AttemptOutcome, "in_progress">) {
    const ended = await store.endAttempt(a.id, outcome, now());
    // A "failed" call never rang (Twilio refused it or could not connect it).
    if (ended) await advance(a.escalationId, a.levelIndex, a.attemptNo, { neverRang: outcome === "failed" });
  }

  /** Ring the level a due row is at: the text, then the call. */
  async function ring(row: EscalationRow): Promise<void> {
    const taken = await acceptedAttempt(row);
    if (taken) {
      await closeAsTaken(row.id, taken);
      return;
    }
    if (deps.draining) {
      await closeSwitchedOff(row);
      return;
    }
    if (now().getTime() - row.createdAt.getTime() > STALE_ESCALATION_MS) {
      const closed = await store.closeEscalation(row.id, row.version, { status: "failed", nextAt: null });
      if (closed) {
        log(`[ON-CALL] ${row.callSid}: came due more than two hours after it opened; closed as failed, nobody rung`);
        await notifyQuietly(textFor(row, staleNote(row)), row.callSid, row.mode, row.plan);
      }
      return;
    }
    const level = row.plan.levels[row.levelIndex];
    if (!level) {
      const closed = await store.closeEscalation(row.id, row.version, { status: "failed", nextAt: null });
      if (closed) {
        log(`[ON-CALL] ${row.callSid}: level ${row.levelIndex} is not in the plan; closed as failed`);
        await notifyQuietly(
          textFor(row, stoppedNote(row, "its next level could not be read")),
          row.callSid,
          row.mode,
          row.plan,
        );
      }
      return;
    }
    if (outsideTheTestList(row, level)) {
      const closed = await store.closeEscalation(row.id, row.version, { status: "cancelled", nextAt: null });
      if (closed) {
        log(`[ON-CALL] ${row.callSid}: test mode would have rung a number outside the test list; cancelled`);
        // Test mode never rings a real number, but a live chain's patient is
        // real: say so to the urgent number rather than stop in silence.
        await notifyQuietly(
          textFor(row, stoppedNote(row, "the rotation is in test mode and the next level is not a test number")),
          row.callSid,
          row.mode,
          row.plan,
        );
      }
      return;
    }
    const t = now();
    const ringing = await store.updateEscalation(row.id, row.version, {
      phase: "ringing",
      nextAt: new Date(t.getTime() + RING_GUARD_MS),
      releaseLease: true,
    });
    if (!ringing) return;

    // A retry claimed well past the level's 5-minute window (the runner was
    // down or stalled) is not rung: no reminder, no call. The chain moves to
    // the next level, 3 minutes after this level's last call ended, or now if
    // that is already past (review of #541, round 3). ringLevel checks again
    // right before the dial, after the reminder text (round 6).
    let retryDeadline = Infinity;
    if (row.attemptNo > 1 && isPhone(level.phone)) {
      const clock = await levelClockStart(row, row.levelIndex);
      if (clock != null) retryDeadline = clock + LEVEL_RETRY_DEADLINE_MS;
      if (await skippedLateRetry(row, retryDeadline)) return;
    }

    // Everything from here to the placed call reads and writes the store, and
    // any of it can throw. A throw before the call is placed must not leave the
    // row "ringing" until the guard (6.5 minutes, with nobody being called):
    // the chain moves on as it would after a call that failed (review of #514,
    // round 9). Once Twilio has the call, nothing here moves the chain; its
    // status callback does.
    const state: RingState = { call: null, placed: false };
    try {
      await ringLevel(row, level, ringing.version, t, state, retryDeadline);
    } catch (err) {
      if (state.placed) {
        log(`[ON-CALL] ${row.callSid}: level ${row.levelIndex} is ringing; a later step failed: ${(err as Error)?.message ?? err}`);
        return;
      }
      log(
        `[ON-CALL] ${row.callSid}: ringing level ${row.levelIndex} failed before its call was placed: ${(err as Error)?.message ?? err}; moving on`,
      );
      if (state.call) {
        try {
          await store.endAttempt(state.call.id, "failed", now());
        } catch {
          // The guard ends it as "no_status" if this cannot.
        }
      }
      try {
        // A level with no number is not retried, as ringLevel itself decides.
        await advance(row.id, row.levelIndex, row.attemptNo, { retryThisLevel: isPhone(level.phone), neverRang: true });
      } catch (e2) {
        log(
          `[ON-CALL] ${row.callSid}: could not move on from level ${row.levelIndex}; the ringing guard moves it in ${Math.round(RING_GUARD_MS / 1000)} s: ${(e2 as Error)?.message ?? e2}`,
        );
      }
    }
  }

  /**
   * The text and the call for one level of a row that is now "ringing". Writes
   * the call's attempt into `state` once it is logged and marks `state.placed`
   * once Twilio has the call, so `ring` knows what a throw left behind.
   */
  async function ringLevel(
    row: EscalationRow,
    level: ChainLevel,
    ringingVersion: number,
    t: Date,
    state: RingState,
    retryDeadline: number = Infinity,
  ): Promise<void> {
    const base = {
      escalationId: row.id,
      callSid: row.callSid,
      levelIndex: row.levelIndex,
      role: level.role,
      providerId: storedProviderId(level.providerId),
      attemptNo: row.attemptNo,
      mode: row.mode,
      routingReason: row.routing.reason,
    };

    if (!isPhone(level.phone)) {
      const a = await store.logAttempt({ ...base, kind: "call", dialedTo: null, outcome: "failed", endedAt: t });
      log(`[ON-CALL] ${row.callSid}: level ${row.levelIndex} (${level.role}) has no phone number; moving to the next level`);
      await advance(a.escalationId, a.levelIndex, a.attemptNo, { retryThisLevel: false, neverRang: true });
      return;
    }

    let smsSid: string | null = null;
    let smsOk = false;
    try {
      smsSid = (
        await deps.sendSms({
          to: level.phone,
          from: config.callerId,
          body: textFor(row, attemptNote(row), true, await ticketFor(row.callSid)),
          callSid: row.callSid,
        })
      ).sid;
      smsOk = true;
    } catch (err) {
      log(`[ON-CALL] ${row.callSid}: text to level ${row.levelIndex} failed: ${(err as Error)?.message ?? err}`);
    }
    await store.logAttempt({
      ...base,
      kind: row.attemptNo === 1 ? "sms" : "nudge_sms",
      dialedTo: level.phone,
      outcome: smsOk ? "sent" : "send_failed",
      smsSid,
      endedAt: now(),
    });

    // The call says the details are in a text only when one reached this
    // number on this escalation (review of #514, round 12).
    let textSent = smsOk;
    if (!textSent) {
      try {
        textSent = await detailsTextReached(row.id, row.callSid, level.phone);
      } catch (err) {
        log(`[ON-CALL] ${row.callSid}: could not read level ${row.levelIndex}'s earlier texts: ${(err as Error)?.message ?? err}`);
      }
    }
    // The text and the reads above can take a while: a second call that
    // would now go out past its window is not placed (review of #541, round 6).
    if (row.attemptNo > 1 && (await skippedLateRetry(row, retryDeadline))) return;

    // Logged last before the dial, so its start is the call's dial time to
    // within one read: the level's retry window runs from it.
    const logged = await store.logAttempt({ ...base, kind: "call", dialedTo: level.phone });
    state.call = logged;
    // The text, the writes above and the earlier-texts read can each take a
    // while (Twilio's own request timeout is 30 s, and the Hub pool has
    // none), and a ringing row is due again at the ringing guard. If the
    // chain moved on meanwhile, a call placed now would ring a level the
    // chain has left, so the row is read once more first: anything that
    // touched it since the "ringing" write bumped its version (review of
    // #514, round 4). Nothing is awaited between this read and the dial, so
    // every slow step is before it (round 18).
    const current = await store.getEscalation(row.id);
    if (!current || current.status !== "active" || current.version !== ringingVersion) {
      // The chain moved on, so nothing here moves it again, even if this
      // write fails (an attempt left open here rang nobody).
      try {
        await store.endAttempt(logged.id, "failed", now());
      } catch (err) {
        log(`[ON-CALL] ${row.callSid}: could not end level ${row.levelIndex}'s unplaced call: ${(err as Error)?.message ?? err}`);
      }
      log(
        `[ON-CALL] ${row.callSid}: the chain moved on while level ${row.levelIndex}'s text was being sent; that level is not called`,
      );
      return;
    }
    // The last check before the dial, with nothing awaited between it and
    // the dial: a second call that would now go out past its window is not
    // placed, and its unplaced attempt ends "failed" (review of #541, round 7).
    if (row.attemptNo > 1 && now().getTime() > retryDeadline) {
      try {
        await store.endAttempt(logged.id, "failed", now());
      } catch (err) {
        log(`[ON-CALL] ${row.callSid}: could not end level ${row.levelIndex}'s unplaced call: ${(err as Error)?.message ?? err}`);
      }
      await skippedLateRetry(row, retryDeadline);
      return;
    }
    let placed: { sid: string };
    try {
      placed = await deps.placeCall({
        to: level.phone,
        from: config.callerId,
        twiml: providerCallTwiml(url(ON_CALL_ACK_PATH, logged.id, { textSent }), { textSent }),
        statusCallback: url(ON_CALL_STATUS_PATH, logged.id),
        timeout: PROVIDER_RING_SECONDS,
        timeLimit: PROVIDER_CALL_LIMIT_SECONDS,
      });
    } catch (err) {
      // Only a failure that proves Twilio placed nothing ("failed") moves the
      // chain on now, without the gap. A timeout or a reset connection may
      // have left a call ringing that Twilio accepted: the attempt stays open
      // and the row stays "ringing", so that call's own status callback (its
      // URL carries the attempt id) or the ringing guard moves the chain, and
      // no other provider rings while it may still be live (review of #541,
      // rounds 2 and 3).
      if (callWasNotPlaced(err)) {
        log(`[ON-CALL] ${row.callSid}: the call to level ${row.levelIndex} was refused: ${(err as Error)?.message ?? err}`);
        await endAndAdvance(logged, "failed");
        return;
      }
      state.placed = true;
      log(
        `[ON-CALL] ${row.callSid}: the call to level ${row.levelIndex} may not have been placed (${(err as Error)?.message ?? err}); waiting for its status or the ringing guard`,
      );
      return;
    }
    state.placed = true;
    // Twilio has the call and the phone is ringing. A failed write of its sid
    // must not read as a call that was never placed: the attempt stays open,
    // and the ack and status webhooks find it by the attempt id in their URLs.
    // Without the sid it cannot be hung up if another call takes the patient;
    // it rings out on its own after PROVIDER_RING_SECONDS.
    try {
      await store.setAttemptCallSid(logged.id, placed.sid);
    } catch (err) {
      log(
        `[ON-CALL] ${row.callSid}: the call to level ${row.levelIndex} is ringing but its call sid could not be saved: ${(err as Error)?.message ?? err}`,
      );
    }
    // A key press on another call can take the patient while this dial is in
    // flight. closeAsTaken then ends this attempt as taken_elsewhere, but it
    // had no sid to hang up, so this call would ring a provider who is no
    // longer needed until it rang out. Read once more now the sid is known
    // and hang it up (review of #514, round 19).
    if (await takenElsewhereWhileDialling(row, logged)) {
      void hangUp(placed.sid, row.callSid);
      log(
        `[ON-CALL] ${row.callSid}: level ${row.levelIndex}'s call was placed while another provider took the patient; hung it up`,
      );
      return;
    }
    log(`[ON-CALL] ${row.callSid}: calling level ${row.levelIndex} (${level.role}), attempt ${row.attemptNo}`);
  }

  /** A ringing row past its guard: the call's status never came back. */
  async function guardExpired(row: EscalationRow): Promise<void> {
    const levelCalls = (await store.attemptsFor(row.callSid)).filter(
      (a) =>
        a.escalationId === row.id &&
        (a.kind === "call" || a.kind === "warm_transfer") &&
        a.levelIndex === row.levelIndex,
    );
    const attemptCalls = levelCalls.filter((a) => a.kind === "call" && a.attemptNo === row.attemptNo);
    // No call logged for this attempt (a retry skipped past its window, or a
    // ring that threw before its call was logged) is judged by the level's
    // earlier calls, so a skipped retry keeps the gap its first call earned
    // (review of #541, round 5).
    const calls = attemptCalls.length > 0 ? attemptCalls : levelCalls;
    // Only this attempt's own calls are ended and hung up here, never an
    // in-call transfer.
    const open = attemptCalls.filter((a) => a.outcome === "in_progress");
    // This path also finishes a move that lost its races (advance brings the
    // row due), so whether the call rang is read from what was recorded: no
    // call logged, or every call logged "failed", rang nobody, and the next
    // level is not held for the gap. A call still open did ring.
    const neverRang = open.length === 0 && calls.every((a) => a.outcome === "failed");
    for (const a of open) {
      // The call should be over by now (its time limit is shorter than the
      // guard), but hang it up anyway so a lost status cannot leave it ringing.
      // Ended first, so the status the hang-up brings back moves nothing.
      await store.endAttempt(a.id, "no_status", now());
      await hangUp(a.providerCallSid, a.callSid);
    }
    // The gaps run from when the level's calls actually ended: a call whose
    // status was saved before its move lost its races ended minutes ago, and
    // the next call is not held for a gap that has already passed (review of
    // #541, round 4). Calls ended just above ended now.
    const ends = calls
      .map((a) => (a.outcome === "in_progress" ? now().getTime() : a.endedAt?.getTime()))
      .filter((x): x is number => typeof x === "number");
    const lastEndedAt = ends.length ? Math.max(...ends) : undefined;
    log(`[ON-CALL] ${row.callSid}: no status for level ${row.levelIndex} attempt ${row.attemptNo}; moving on`);
    await advance(row.id, row.levelIndex, row.attemptNo, { neverRang, lastEndedAt });
  }

  /** Bring an active row due now, so the next tick reads it. */
  async function dueNow(escalationId: number): Promise<EscalationRow | null> {
    for (let i = 0; i < 3; i++) {
      const cur = await store.getEscalation(escalationId);
      if (!cur || cur.status !== "active") return cur;
      const due = await store.updateEscalation(cur.id, cur.version, { nextAt: now(), releaseLease: true });
      if (due) return due;
    }
    return await store.getEscalation(escalationId);
  }

  /**
   * Close an escalation whose in-call transfer was taken. With the transfer's
   * accepted row logged, a close that cannot land brings the row due now: the
   * next tick finds that row and closes the chain on it, instead of the row
   * sitting active for a day. Without it, the row is closed directly, and if
   * even that fails it is left for the stale guard, which rings nobody.
   */
  async function settleAccepted(
    escalationId: number,
    warm: AttemptRow | null,
    fallback: { acceptedBy: number | null; acceptedAt: Date },
  ): Promise<EscalationRow | null> {
    if (warm) {
      const { row } = await closeAsTaken(escalationId, warm);
      if (row) return row;
      log(`[ON-CALL] escalation ${escalationId}: the taken transfer's close did not land; brought due so the next tick closes it`);
      return await dueNow(escalationId);
    }
    for (let i = 0; i < 3; i++) {
      const cur = await store.getEscalation(escalationId);
      if (!cur || cur.status !== "active") return cur;
      const closed = await store.closeEscalation(cur.id, cur.version, {
        status: "accepted",
        ...fallback,
        acceptedAttemptId: null,
        nextAt: null,
      });
      if (closed) return closed;
    }
    return await store.getEscalation(escalationId);
  }

  async function step(row: EscalationRow): Promise<void> {
    if (row.phase === "ringing") await guardExpired(row);
    else await ring(row);
  }

  /** A draining runner has nothing left to finish: its timer stops for good. */
  function endDrain(why: string) {
    if (drainDone) return;
    drainDone = true;
    if (timer) clearInterval(timer);
    timer = null;
    log(`[ON-CALL] the rotation is off: ${why}; the drain stops`);
  }

  const runner: OnCallRunner = {
    draining: deps.draining === true,
    async afterInCallTransfer(r) {
      // A runner that only finishes old chains opens none (the wiring gives
      // the transfer no runner then; this is the belt to that).
      if (deps.draining) return null;
      if (r.plan.levels.length === 0) return null;
      const first = r.plan.levels[0];
      const accepted = r.warm.outcome === "accepted";
      const takenBy = { acceptedBy: storedProviderId(first.providerId), acceptedAt: r.warm.endedAt };
      let opened: EscalationRow | null = null;
      let joined: EscalationRow | null = null;
      let warm: AttemptRow | null = null;
      try {
        opened = await store.openEscalation({
          callSid: r.callSid,
          mode: r.mode,
          routing: r.routing,
          plan: r.plan,
          details: r.details,
          callerNumber: r.callerNumber,
          // An accepted transfer is closed straight away; until then nothing may claim it.
          nextAt: accepted
            ? new Date(r.warm.endedAt.getTime() + 24 * 3_600_000)
            : new Date(
                Math.min(
                  r.warm.endedAt.getTime() + RETRY_GAP_MS,
                  r.levelStartedAt.getTime() + LEVEL_RETRY_DEADLINE_MS - RETRY_DIAL_SLACK_MS,
                ),
              ),
          levelStartedAt: r.levelStartedAt,
          attemptNo: 2,
        });
        const logHandOff = async (escalationId: number): Promise<AttemptRow> => {
          const base = {
            escalationId,
            callSid: r.callSid,
            levelIndex: 0,
            role: first.role,
            providerId: storedProviderId(first.providerId),
            attemptNo: 1,
            mode: r.mode,
            routingReason: r.routing.reason,
          };
          const smsRow = (sms: { ok: boolean; sid: string | null; at: Date }) => ({
            ...base,
            kind: "sms" as const,
            dialedTo: first.phone,
            outcome: sms.ok ? ("sent" as const) : ("send_failed" as const),
            smsSid: sms.sid,
            endedAt: sms.at,
          });
          if (r.preDialSms) await store.logAttempt(smsRow(r.preDialSms));
          const warmRow = await store.logAttempt({
            ...base,
            kind: "warm_transfer",
            dialedTo: r.warm.dialedTo,
            outcome: r.warm.outcome,
            providerCallSid: r.warm.providerCallSid ?? null,
            endedAt: r.warm.endedAt,
          });
          if (!r.preDialSms && r.preDialSmsLate) {
            // Logged when it lands; the chain is not held for it.
            void r.preDialSmsLate
              .then(async (sms) => {
                if (sms) await store.logAttempt(smsRow(sms));
                else log(`[ON-CALL] ${r.callSid}: the text to level 0 had no result in time; its record is not logged`);
              })
              .catch((e) =>
                log(`[ON-CALL] ${r.callSid}: the text to level 0 could not be logged: ${(e as Error)?.message ?? e}`),
              );
          }
          return warmRow;
        };

        if (!opened) {
          /**
           * THIS CALL'S CHAIN WAS ALREADY OPEN, so this hand-off opened
           * nothing (review of #514, round 8). Reached when the call's chain
           * claim was released after `HANDOFF_SETTLE_MS` while the first
           * hand-off's open was still in flight, and a second escalation then
           * rang level 0 again. Its text and its call are still logged, on
           * the open chain, because they happened. The answer is the open
           * chain only while it is paging: a chain somebody has taken is
           * closed here rather than reported as carrying on, and when this
           * hand-off's own call was taken, the open chain is closed on it.
           */
          const existing = await store.getEscalationByCall(r.callSid);
          joined = existing;
          if (!existing) {
            log(`[ON-CALL] ${r.callSid}: the escalation could not be opened and none is on record; nothing is carried on`);
            return null;
          }
          log(
            `[ON-CALL] ${r.callSid}: this call's chain was already open (escalation ${existing.id}); this hand-off opened nothing and its attempts are logged on that chain`,
          );
          warm = await logHandOff(existing.id);
          // A chain that has finished is answered as it is: both helpers below
          // stop on a row that is no longer active and hand back its fresh read.
          if (accepted) return await settleAccepted(existing.id, warm, takenBy);
          const taken = await acceptedAttempt(existing);
          if (taken) {
            const { row } = await closeAsTaken(existing.id, taken);
            return row ?? (await store.getEscalation(existing.id));
          }
          return existing;
        }

        warm = await logHandOff(opened.id);

        if (!accepted) {
          log(`[ON-CALL] ${r.callSid}: the transfer was not taken (${r.warm.outcome}); the chain will carry on`);
          return opened;
        }
        return await settleAccepted(opened.id, warm, takenBy);
      } catch (err) {
        log(`[ON-CALL] ${r.callSid}: the escalation could not be recorded: ${(err as Error)?.message ?? err}`);
        if (accepted) {
          // The provider has the patient. Close what was opened, or the
          // open chain this hand-off joined, best effort; nothing is rung
          // either way.
          const chain = opened ?? joined;
          if (chain) {
            try {
              await settleAccepted(chain.id, warm, takenBy);
            } catch (again) {
              log(`[ON-CALL] ${r.callSid}: the taken transfer's escalation is still open: ${(again as Error)?.message ?? again}`);
            }
          }
        } else if (opened) {
          // The chain's row is open and due: the next tick rings attempt 2 and
          // the levels after it. Only the first attempt's log rows are missing,
          // so nobody is told the chain did not start.
          log(
            `[ON-CALL] ${r.callSid}: the chain is open and carries on; its first attempt may be missing from on_call_attempts`,
          );
          return opened;
        } else if (joined) {
          // Another hand-off's chain is open for this call, so the urgent
          // number is not told the escalation could not start. Whether it is
          // still paging was not confirmed, so nothing says it is.
          log(
            `[ON-CALL] ${r.callSid}: this call's chain (escalation ${joined.id}) is open; this hand-off's attempts may be missing from on_call_attempts`,
          );
        } else {
          const note =
            (r.mode === "test" ? "[TEST MODE] " : "") +
            "THE ON-CALL ESCALATION COULD NOT START — the transfer was not taken and nobody else will be called. " +
            "Please call this patient back now.";
          await notifyQuietly(
            buildOnCallSms({
              kind: "callback",
              time: urgentAlertTime(now()),
              ticketNumber: await ticketFor(r.callSid),
              callerNumber: r.callerNumber ?? undefined,
              details: (r.details ?? undefined) as any,
              note,
            }),
            r.callSid,
            r.mode,
            r.plan,
          );
        }
        return null;
      }
    },

    async tick() {
      if (running || drainDone) return;
      // The drain window runs from the first tick, whether the timer or a
      // caller started it.
      if (deps.draining && drainSince === null) drainSince = now().getTime();
      if (lateTicks.size >= MAX_LATE_TICKS) {
        if (!pauseLogged) {
          pauseLogged = true;
          log(
            `[ON-CALL] ${lateTicks.size} ticks are still waiting on a send or the store; no new rows are claimed until one of them answers`,
          );
        }
        return;
      }
      pauseLogged = false;
      running = true;
      // Each claimed row is stepped on its own, side by side: a row whose text
      // or call never answers does not hold the rows claimed with it.
      const work = (async () => {
        if (!(await store.available())) {
          if (deps.draining) {
            const t = now().getTime();
            if (drainUnavailableSince === null) drainUnavailableSince = t;
            else if (t - drainUnavailableSince > ABSENT_RECHECK_MS) {
              endDrain("the on-call tables are not on the Hub, so no chain can be open");
            }
          }
          return;
        }
        drainUnavailableSince = null;
        if (deps.draining) {
          if (!(await store.hasActive())) {
            endDrain("no chain is still open");
            return;
          }
          if (drainSince !== null && now().getTime() - drainSince > DRAIN_WINDOW_MS) {
            endDrain("a chain is still open after the drain window; nothing left would move it");
            return;
          }
        }
        const rows = await store.claimDue(now(), CLAIM_LEASE_MS, CLAIM_LIMIT);
        await Promise.allSettled(
          rows.map(async (row) => {
            try {
              await step(row);
            } catch (err) {
              log(`[ON-CALL] ${row.callSid}: step failed: ${(err as Error)?.message ?? err}`);
            }
          }),
        );
      })().catch((err) => {
        log(`[ON-CALL] tick failed: ${(err as Error)?.message ?? err}`);
      });
      let budget: NodeJS.Timeout | undefined;
      const outOfTime = new Promise<"late">((resolve) => {
        budget = setTimeout(() => resolve("late"), deps.tickBudgetMs ?? TICK_BUDGET_MS);
        budget.unref?.();
      });
      try {
        if ((await Promise.race([work.then(() => "done" as const), outOfTime])) === "late") {
          log("[ON-CALL] a tick is still waiting on a send or the store; the next tick runs without it");
          const token = Symbol("late tick");
          lateTicks.add(token);
          const forget = setTimeout(() => lateTicks.delete(token), deps.lateTickForgetMs ?? LATE_TICK_FORGET_MS);
          forget.unref?.();
          void work.finally(() => {
            clearTimeout(forget);
            lateTicks.delete(token);
          });
        }
      } finally {
        if (budget) clearTimeout(budget);
        running = false;
      }
    },

    async onProviderTap(escalationId, levelIndex) {
      const e = await store.getEscalation(escalationId);
      if (!e) return "closed";
      const level = e.plan.levels[levelIndex];
      if (!level) return "closed";
      if (e.status === "accepted") {
        const taken = await acceptedAttempt(e);
        return taken && taken.levelIndex === levelIndex ? "already_yours" : "already_taken";
      }
      if (e.status !== "active") return "closed";
      // A level that has not been reached yet has had no text, so it holds no
      // link; a signed link for it is refused all the same.
      if (levelIndex > e.levelIndex) return "closed";
      // Written as a call's key press is: started, then ended accepted through
      // the chain's row, which must still be active and whose version moves, so
      // a move read before the tap loses its race (store.endAttempt).
      const started = await store.logAttempt({
        escalationId: e.id,
        callSid: e.callSid,
        levelIndex,
        role: level.role,
        providerId: storedProviderId(level.providerId),
        kind: "link",
        attemptNo: e.attemptNo,
        mode: e.mode,
        dialedTo: null,
        routingReason: e.routing.reason,
      });
      const by = await store.endAttempt(started.id, "accepted", now());
      if (!by) {
        await store.endAttempt(started.id, "taken_elsewhere", now()).catch(() => null);
        const ended = await store.getEscalation(e.id);
        if (ended?.status === "accepted") {
          const taken = await acceptedAttempt(ended);
          return taken && taken.levelIndex === levelIndex ? "already_yours" : "already_taken";
        }
        return "closed";
      }
      const { row, byThis } = await closeAsTaken(e.id, by);
      log(`[ON-CALL] ${e.callSid}: taken by the text link at level ${levelIndex} (${level.role})`);
      if (row && row.status !== "accepted") return "closed";
      if (row && !byThis && row.acceptedAttemptId !== by.id) return "already_taken";
      return "taken";
    },

    async onProviderAck(attemptId, digits) {
      const a = await store.getAttempt(attemptId);
      if (!a || a.kind !== "call") return "closed";
      const e = await store.getEscalation(a.escalationId);
      if (!e) return "closed";
      if (e.status !== "active") {
        if (e.status !== "accepted") return digits ? await tooLate(e, a) : "closed";
        // The same call's key press arriving twice is still the call that took
        // it. Its row's details are cleared by now, so a number cannot be read
        // again; the first reply read it.
        if (e.acceptedAttemptId !== a.id) return "already_taken";
        return await acceptedReply(e, a);
      }

      if (!digits) {
        // Picked up and pressed nothing: today's warm transfer reads that as
        // declined, and so does this. Either way the chain carries on.
        await endAndAdvance(a, "declined");
        return "declined";
      }

      let by = await store.endAttempt(a.id, "accepted", now());
      if (!by) {
        // This call is already over in our records. Another of the chain's
        // calls took the patient and hung this one up; or the provider is on
        // a call we had marked over (a dial we recorded as failed that Twilio
        // placed after all, or the ringing guard); or its key press came
        // twice. A provider pressing a key while the chain is still running
        // has the patient, so the late press takes it (review of #514, round
        // 10): telling them it is closed would keep ringing the next level.
        // acceptLate refuses a call another took (taken_elsewhere), one
        // already accepted, and any call of a chain that has ended; the read
        // after it says which.
        const was = (await store.getAttempt(a.id))?.outcome;
        by = await store.acceptLate(a.id, now());
        if (by) {
          log(`[ON-CALL] ${a.callSid}: a key press on a call recorded ${was ?? "over"} at level ${a.levelIndex}; it takes the patient`);
        } else {
          const after = await store.getAttempt(a.id);
          if (after?.outcome === "taken_elsewhere") return "already_taken";
          if (after?.outcome !== "accepted") {
            // The chain ended between the read above and this press: another
            // call took the patient, or nobody did.
            const ended = await store.getEscalation(e.id);
            if (ended?.status === "accepted") return "already_taken";
            return ended && ended.status !== "active" ? await tooLate(ended, a) : "closed";
          }
          by = after;
        }
      }
      let { row, byThis } = await closeAsTaken(e.id, by);
      if (!row) {
        // The close did not land. Bring the row due, as the in-call transfer's
        // settle does, so the next tick finds this key press and closes the
        // chain on it now, instead of the row reading active until the ringing
        // guard. Nothing is rung meanwhile: every move looks for the accepted
        // attempt before it moves on.
        try {
          const due = await dueNow(e.id);
          if (due && due.status !== "active") {
            row = due;
            byThis = false;
          }
        } catch (err) {
          log(`[ON-CALL] ${a.callSid}: could not bring the taken chain due: ${(err as Error)?.message ?? err}`);
        }
      }
      if (row && row.status !== "accepted") return await tooLate(row, a);
      if (row && !byThis && row.acceptedAttemptId !== by.id) {
        // Closed by someone else: by another call's key press, or by a move
        // that found theirs. The escalation row names the call that took the
        // patient, and only that call is told it has them. It names the CALL,
        // not the provider: a test-mode chain's synthetic levels store no
        // provider id, so two of them would both read null in accepted_by.
        // (A lower attempt id is not the winner: two key presses can each
        // record `accepted` before either close lands, and the close that
        // lands first is the one the row keeps.)
        return "already_taken";
      }
      // Taken, whether or not the close won its race: the attempt says
      // accepted, and the next move closes the escalation on it.
      log(`[ON-CALL] ${a.callSid}: taken at level ${a.levelIndex} (${a.role}), attempt ${a.attemptNo}`);
      return await acceptedReply(e, a);
    },

    async onSmsStatus(callSid, messageSid, status, errorCode) {
      const s = status.trim().toLowerCase();
      if (s !== "undelivered" && s !== "failed") return;
      if (fallbackSids.has(messageSid)) {
        // The fallback itself came back refused: logged, and never followed by another.
        log(`[ON-CALL] ${callSid}: the fallback text ${messageSid} came back ${s} (${errorCode || "no code"}); no further text`);
        try {
          await store.logSmsEvent?.({
            callSid,
            escalationId: null,
            eventType: "sms_fallback_undelivered",
            detail: { messageSid, status: s, errorCode: errorCode || null },
          });
        } catch {
          /* logged above */
        }
        return;
      }
      const sms = (await store.attemptsFor(callSid)).find(
        (x) => x.smsSid === messageSid && (x.kind === "sms" || x.kind === "nudge_sms"),
      );
      const event = async (type: string, detail: Record<string, unknown>) => {
        try {
          await store.logSmsEvent?.({
            callSid,
            escalationId: sms?.escalationId ?? null,
            eventType: type,
            detail: { messageSid, status: s, errorCode: errorCode || null, ...detail },
          });
        } catch (err) {
          log(`[ON-CALL] ${callSid}: could not log ${type}: ${(err as Error)?.message ?? err}`);
        }
      };
      if (!sms || !sms.dialedTo) {
        log(`[ON-CALL] ${callSid}: text ${messageSid} came back ${s} (${errorCode || "no code"}) and matches no logged attempt; no fallback`);
        await event("sms_undelivered_unmatched", {});
        return;
      }
      log(
        `[ON-CALL] ${callSid}: the text to level ${sms.levelIndex} (${sms.role}) came back ${s} (${errorCode || "no code"})`,
      );
      await event("sms_undelivered", { level: sms.levelIndex, role: sms.role, attemptNo: sms.attemptNo, kind: sms.kind });
      if (fallbackSent.has(messageSid)) return;
      fallbackSent.add(messageSid);
      if (fallbackSent.size > 500) fallbackSent.delete(fallbackSent.values().next().value as string);
      const e = await store.getEscalation(sms.escalationId);
      // One fallback per recipient on this escalation: a reminder that failed
      // after the first text already got its short text adds nothing.
      if (!e || e.status !== "active") {
        await event("sms_fallback_skipped", { why: "chain_not_active", status: e?.status ?? "missing" });
        return;
      }
      const fallbackKey = `${e.id}:${sms.dialedTo}`;
      if (fallbackTo.has(fallbackKey)) {
        await event("sms_fallback_skipped", { why: "already_sent_to_this_number" });
        return;
      }
      fallbackTo.add(fallbackKey);
      if (fallbackTo.size > 500) fallbackTo.delete(fallbackTo.values().next().value as string);
      const callback = preferredCallbackNumber({ collected: e.details?.callbackNumber, callerId: e.callerNumber }) ?? undefined;
      const body = buildFallbackSms({
        ticketNumber: await ticketFor(callSid),
        callbackNumber: callback,
        // Signed for the level the refused text went to, not the level the
        // chain has moved on to since (Codex review).
        link: callLinkFor({ id: e.id, levelIndex: sms.levelIndex }) ? null : linkFor({ id: e.id, levelIndex: sms.levelIndex }),
        callLink: callLinkFor({ id: e.id, levelIndex: sms.levelIndex }),
      });
      try {
        const sent = await deps.sendSms({ to: sms.dialedTo, from: config.callerId, body, callSid });
        // Its own status is logged when it comes back; it is never followed by another fallback.
        fallbackSids.add(sent.sid);
        log(`[ON-CALL] ${callSid}: fallback text sent to level ${sms.levelIndex} (${sent.sid})`);
        await event("sms_fallback_sent", { fallbackSid: sent.sid, level: sms.levelIndex, role: sms.role });
      } catch (err) {
        log(`[ON-CALL] ${callSid}: the fallback text to level ${sms.levelIndex} failed: ${(err as Error)?.message ?? err}`);
        await event("sms_fallback_failed", { level: sms.levelIndex, role: sms.role });
      }
    },

    async onProviderStatus(attemptId, callStatus) {
      const outcome = outcomeForCallStatus(callStatus);
      if (!outcome) return;
      const a = await store.getAttempt(attemptId);
      if (!a || a.kind !== "call") return;
      await endAndAdvance(a, outcome);
    },

    start() {
      if (timer || drainDone) return;
      timer = setInterval(() => void runner.tick(), TICK_MS);
      timer.unref?.();
    },

    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
  return runner;
}
