/**
 * THE PRE-PUBLISH GATE (VF-19): publish only when nobody is on a call.
 *
 * A publish replaces the process, and the calls it holds go with it. The
 * SIGTERM drain (streamDrain.ts) saves what a short wait can save; this gate
 * is the part that does not depend on how long the platform lets the old
 * process live. It reads the published runtime's own /voice/health and waits
 * until the number of media streams in flight is zero, several polls in a
 * row, before saying "go".
 *
 * `activeStreams` is the count of Twilio streams being served. A runtime from
 * before VF-19 does not report it. Its `activeCalls` is webhook entries, which
 * expire after 30 minutes, so it can read zero with a long call still up: the
 * gate refuses to rely on it unless told to (`allowLegacy`), once, for the
 * publish that ships `activeStreams`.
 *
 * A gate is a check, not a lock: a call can arrive the second after it says
 * go. The consecutive polls shrink that window; they do not close it.
 */

export interface HealthReading {
  activeStreams?: unknown;
  activeCalls?: unknown;
  draining?: unknown;
  marker?: unknown;
}

export interface GateOptions {
  /** Reads /voice/health. Throws on a network error or a non-JSON answer. */
  readHealth: () => Promise<HealthReading>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Seconds between polls. */
  pollMs?: number;
  /**
   * Trust the legacy `activeCalls` counter when the runtime does not report
   * `activeStreams`. Off by default: `activeCalls` is webhook entries, which
   * expire after 30 minutes, so a call longer than that reads as zero (Codex
   * P2 on #578). Turn it on only for the one publish that ships `activeStreams`,
   * after checking call_logs for an open call by hand.
   */
  allowLegacy?: boolean;
  /** Consecutive polls that must read zero. */
  idlePolls?: number;
  /** Give up waiting after this long. */
  maxWaitMs?: number;
  log?: (line: string) => void;
}

export type GateResult =
  | { verdict: "idle"; polls: number; waitedMs: number; source: "activeStreams" | "activeCalls" }
  | { verdict: "busy"; polls: number; waitedMs: number; lastCount: number; source: "activeStreams" | "activeCalls" }
  | { verdict: "unreadable"; polls: number; waitedMs: number; reason: string };

export const DEFAULT_GATE_POLL_MS = 5_000;
export const DEFAULT_GATE_IDLE_POLLS = 3;
export const DEFAULT_GATE_MAX_WAIT_MS = 10 * 60_000;
/** Consecutive unreadable polls before the gate stops guessing. */
const MAX_UNREADABLE = 3;

function validCount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * The legacy counter is used only when `activeStreams` is ABSENT (a runtime
 * from before VF-19). A present but malformed `activeStreams` is unreadable,
 * never a reason to trust the older, looser counter (Codex P2 on #578).
 */
function countOf(
  h: HealthReading,
  allowLegacy: boolean,
): { n: number; source: "activeStreams" | "activeCalls" } | { unreadable: string } {
  if (h.activeStreams !== undefined) {
    return validCount(h.activeStreams)
      ? { n: h.activeStreams, source: "activeStreams" }
      : { unreadable: "activeStreams is not a count" };
  }
  if (!allowLegacy) {
    return { unreadable: "this runtime predates activeStreams; its activeCalls misses calls over 30 minutes (pass allowLegacy only after checking call_logs for an open call)" };
  }
  if (validCount(h.activeCalls)) return { n: h.activeCalls, source: "activeCalls" };
  return { unreadable: "/voice/health carried neither activeStreams nor activeCalls" };
}

export async function waitForIdle(opts: GateOptions): Promise<GateResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  const pollMs = opts.pollMs ?? DEFAULT_GATE_POLL_MS;
  const need = Math.max(1, opts.idlePolls ?? DEFAULT_GATE_IDLE_POLLS);
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_GATE_MAX_WAIT_MS;
  const log = opts.log ?? (() => undefined);
  const startedAt = now();
  let polls = 0;
  let idleRun = 0;
  let unreadable = 0;
  let last: { n: number; source: "activeStreams" | "activeCalls" } | null = null;
  let lastReason = "no reading";

  for (;;) {
    polls += 1;
    let reading: { n: number; source: "activeStreams" | "activeCalls" } | null = null;
    try {
      // Bounded by the time left, so one hung read cannot outlive the wait.
      const remaining = Math.max(1, maxWaitMs - (now() - startedAt));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("health read timed out")), remaining);
      });
      let body: HealthReading;
      try {
        body = await Promise.race([opts.readHealth(), timedOut]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      const got = countOf(body, opts.allowLegacy ?? false);
      if ("unreadable" in got) lastReason = got.unreadable;
      else reading = got;
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }
    if (reading === null) {
      unreadable += 1;
      idleRun = 0;
      log(`poll ${polls}: unreadable (${lastReason})`);
      if (unreadable >= MAX_UNREADABLE) {
        return { verdict: "unreadable", polls, waitedMs: now() - startedAt, reason: lastReason };
      }
    } else {
      unreadable = 0;
      last = reading;
      idleRun = reading.n === 0 ? idleRun + 1 : 0;
      // A reading that landed after the deadline is not a verdict to publish on.
      if (now() - startedAt > maxWaitMs) idleRun = 0;
      log(`poll ${polls}: ${reading.n} (${reading.source}); idle run ${idleRun}/${need}`);
      if (idleRun >= need) {
        return { verdict: "idle", polls, waitedMs: now() - startedAt, source: reading.source };
      }
    }
    if (now() - startedAt + pollMs > maxWaitMs) {
      if (last === null) return { verdict: "unreadable", polls, waitedMs: now() - startedAt, reason: lastReason };
      return { verdict: "busy", polls, waitedMs: now() - startedAt, lastCount: last.n, source: last.source };
    }
    await sleep(pollMs);
  }
}
