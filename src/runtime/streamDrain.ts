/**
 * A PUBLISH MUST NOT CUT A CALL THAT IS STILL TALKING (v310 follow-up, VF-19).
 *
 * WHY. Every Replit publish replaces the process. The old one has no SIGTERM
 * handler on the public server (server/index.ts, where the Twilio media
 * streams live), so it dies at once, and every call that was mid-conversation
 * loses its line, its teardown and its ticket floor. Measured on call_logs
 * 2026-11-10..12-10: 59 calls ended with no outcome and no call_events, 45 of
 * them inside a publish window (17 publishes, 2 to 5 calls each); on
 * 2026-12-09 the v308 and v309 publishes cut 4 calls, one of them seconds
 * after it filed a ticket.
 *
 * WHAT THIS DOES. It counts the Twilio media streams this process is serving.
 * On SIGTERM it stops being "the process" and becomes a drain:
 *
 *   1. `/voice/health` reports `draining: true` and the live count, so the
 *      pre-publish gate (scripts/wait-for-idle.mjs) and an operator can see it.
 *   2. The process keeps serving until the count reaches zero, or the cap
 *      (RUNTIME_DRAIN_MAX_MS, default 45 s) passes. The platform's own kill
 *      deadline is not documented; the cap is what we ask for, not a promise.
 *   3. At the cap, each call still up is ended through the same path a closed
 *      Twilio socket takes (teardown, request sweep, ticket floor), and the
 *      process waits (up to 6 s) for those writes before it exits. A call
 *      stays counted until its teardown has written, not only until its
 *      socket closes, so a hang-up just before SIGTERM is waited for too. The call
 *      is still cut, but its record and its filing are not lost.
 *
 * It does NOT refuse new calls while draining: refusing one means a spoken
 * line, and the wording is Wayne's. RUNTIME_DRAIN_MAX_MS=0 puts back the old
 * behaviour (exit at once).
 */

export const DEFAULT_DRAIN_MAX_MS = 45_000;
export const DRAIN_MAX_MS_CEILING = 120_000;
/** After the cap, how long the forced teardowns get before the process exits. */
export const DEFAULT_FORCE_END_GRACE_MS = 6_000;
/**
 * After the count reaches zero, one more look before the exit: the server still
 * admits calls while it drains, and the last call's telemetry writes (which the
 * count does not wait for) get this long. Only paid when a call was up when
 * the drain began.
 */
export const DEFAULT_SETTLE_MS = 2_000;
/**
 * The longest a call whose socket has closed stays counted while its teardown
 * writes. The count normally ends when the write does; this bounds a teardown
 * that never reports, so a stuck write cannot hold /voice/health at a count
 * that keeps the pre-publish gate shut for ever.
 */
export const TEARDOWN_HOLD_MS = 20_000;
const POLL_MS = 250;

export interface DrainResult {
  /** "idle": the last call ended on its own. "cap": time ran out. "immediate": drain disabled. */
  result: "idle" | "cap" | "immediate";
  startedWith: number;
  /** Calls still up at the cap, each ended through its teardown. */
  forcedEnd: number;
  waitedMs: number;
}

export function drainMaxMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.RUNTIME_DRAIN_MAX_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_DRAIN_MAX_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_DRAIN_MAX_MS;
  return Math.min(DRAIN_MAX_MS_CEILING, Math.max(0, Math.round(n)));
}

export interface DrainDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export class StreamDrain {
  private readonly streams = new Map<string, () => void>();
  private drainingSince: number | null = null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;

  constructor(deps: DrainDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = deps.log ?? ((line) => console.log(line));
  }

  /**
   * A call's Twilio stream was claimed. `forceEnd` ends the call through its
   * teardown; it is only used at the drain cap. Returns the release, which is
   * safe to call more than once.
   */
  begin(callSid: string, forceEnd: () => void = () => undefined): () => void {
    const key = callSid || `anonymous-${this.streams.size}-${this.now()}`;
    this.streams.set(key, forceEnd);
    return () => {
      this.streams.delete(key);
    };
  }

  count(): number {
    return this.streams.size;
  }

  isDraining(): boolean {
    return this.drainingSince !== null;
  }

  /** Stop being a server and wait for the calls. Resolves when it is time to exit. */
  async drain(opts: { maxMs: number; graceMs?: number; settleMs?: number }): Promise<DrainResult> {
    const startedAt = this.now();
    this.drainingSince ??= startedAt;
    const startedWith = this.count();
    const graceMs = opts.graceMs ?? DEFAULT_FORCE_END_GRACE_MS;
    const settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
    if (opts.maxMs <= 0) {
      return { result: "immediate", startedWith, forcedEnd: 0, waitedMs: 0 };
    }
    this.log(`[drain] SIGTERM with ${startedWith} call(s) up; waiting up to ${opts.maxMs} ms`);
    for (;;) {
      while (this.count() > 0 && this.now() - startedAt < opts.maxMs) {
        await this.sleep(POLL_MS);
      }
      if (this.count() > 0) break; // the cap
      // Idle. The server still admits streams while it drains, so a short settle
      // for the last call's tail, then look again: a call claimed meanwhile is
      // waited for, not cut (Codex P1 on #578).
      if (startedWith > 0 && settleMs > 0) await this.sleep(settleMs);
      if (this.count() === 0) {
        const waitedMs = this.now() - startedAt;
        this.log(`[drain] idle after ${waitedMs} ms; exiting`);
        return { result: "idle", startedWith, forcedEnd: 0, waitedMs };
      }
      if (this.now() - startedAt >= opts.maxMs) break;
    }
    // The server still admits streams during the grace, so the sweep repeats on
    // every poll: a stream claimed meanwhile is ended too (Codex P2 on #578).
    const ended = new Set<string>();
    const endTheRest = (): void => {
      for (const [key, forceEnd] of [...this.streams.entries()]) {
        if (ended.has(key)) continue;
        ended.add(key);
        try {
          forceEnd();
        } catch {
          /* one call's failure must not keep another's teardown from running */
        }
      }
    };
    this.log(`[drain] cap reached with ${this.count()} call(s) still up; ending them through teardown`);
    endTheRest();
    // A call stays counted until its teardown has written (voiceRuntime), so the
    // count says when the forced teardowns are done; the grace bounds a stuck one.
    const graceStart = this.now();
    while (this.count() > 0 && this.now() - graceStart < graceMs) {
      await this.sleep(POLL_MS);
      endTheRest();
    }
    const waitedMs = this.now() - startedAt;
    this.log(`[drain] exiting after ${waitedMs} ms; ${ended.size} call(s) ended through teardown, ${this.count()} not finished`);
    return { result: "cap", startedWith, forcedEnd: ended.size, waitedMs };
  }
}

/**
 * The one tracker this process uses. Held on globalThis, not only in module
 * scope: server/index.ts installs the SIGTERM handler from a static import
 * while the runtime reaches this module through a dynamic one, and under tsx a
 * module can be evaluated twice that way (the v115 note in voiceRuntime). Two
 * trackers would mean a handler that drains a count nobody increments.
 */
const GLOBAL_KEY = "__azulStreamDrain";
type WithDrain = typeof globalThis & { [GLOBAL_KEY]?: StreamDrain };
export const streamDrain: StreamDrain = ((globalThis as WithDrain)[GLOBAL_KEY] ??= new StreamDrain());

interface SignalHost {
  once(signal: "SIGTERM", handler: () => void): unknown;
}

/**
 * Install the SIGTERM drain. `exit` is injected so a test never ends its own
 * process. A second SIGTERM while draining is not listened for (`once`): the
 * platform's kill, if it comes, is not something this code can or should outrun.
 */
export function installSigtermDrain(
  opts: {
    drain?: StreamDrain;
    env?: Record<string, string | undefined>;
    proc?: SignalHost;
    exit?: (code: number) => void;
  } = {},
): void {
  const drain = opts.drain ?? streamDrain;
  const proc = opts.proc ?? process;
  const exit = opts.exit ?? ((code) => process.exit(code));
  const env = opts.env ?? process.env;
  proc.once("SIGTERM", () => {
    void drain
      .drain({ maxMs: drainMaxMs(env) })
      .catch(() => undefined)
      .finally(() => exit(0));
  });
}
