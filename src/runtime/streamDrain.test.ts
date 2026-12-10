import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DRAIN_MAX_MS,
  StreamDrain,
  drainMaxMs,
  installSigtermDrain,
  streamDrain as processDrain,
} from "./streamDrain";

/** A clock the test moves by hand; sleep advances it and lets a hook run. */
function clock(onTick?: (nowMs: number) => void) {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      onTick?.(t);
    },
    at: () => t,
  };
}

describe("StreamDrain counts the streams a process serves", () => {
  it("counts a claimed stream and drops it on release, once", () => {
    const d = new StreamDrain({ log: () => undefined });
    const release = d.begin("CA1");
    d.begin("CA2");
    expect(d.count()).toBe(2);
    release();
    release();
    expect(d.count()).toBe(1);
  });

  it("is not draining until asked", () => {
    const d = new StreamDrain({ log: () => undefined });
    expect(d.isDraining()).toBe(false);
  });
});

describe("a SIGTERM drain lets a call finish before the process exits", () => {
  it("exits as soon as the last call ends on its own, without ending anyone", async () => {
    const forced = vi.fn();
    let release: () => void = () => undefined;
    const c = clock((t) => {
      if (t >= 1_000_000 + 3_000) release();
    });
    const d = new StreamDrain({ now: c.now, sleep: c.sleep, log: () => undefined });
    release = d.begin("CA1", forced);
    const out = await d.drain({ maxMs: 45_000 });
    expect(out.result).toBe("idle");
    expect(out.startedWith).toBe(1);
    expect(out.forcedEnd).toBe(0);
    expect(out.waitedMs).toBeGreaterThanOrEqual(3_000 + 2_000); // one more look after the last call
    expect(forced).not.toHaveBeenCalled();
    expect(d.isDraining()).toBe(true);
  });

  it("a call that ends on its own is given time to write its record before the exit (Codex P1, #578)", async () => {
    let release: () => void = () => undefined;
    const c = clock((t) => {
      if (t >= 1_000_000 + 250) release();
    });
    const d = new StreamDrain({ now: c.now, sleep: c.sleep, log: () => undefined });
    release = d.begin("CA1");
    const started = c.at();
    const out = await d.drain({ maxMs: 45_000, settleMs: 7_000 });
    expect(out.result).toBe("idle");
    expect(c.at() - started).toBeGreaterThanOrEqual(7_000);
  });

  it("a call claimed while the drain settles is waited for, not cut (Codex P1, #578)", async () => {
    const d = new StreamDrain({ log: () => undefined });
    let release: () => void = () => undefined;
    const first = d.begin("CA1");
    let claimedLate = false;
    const c = clock((t) => {
      if (t >= 1_000_000 + 250 && !claimedLate) {
        first();
        // the settle's first sleep is the 2 s one; claim a new stream during it
      }
      if (t >= 1_000_000 + 2_250 && !claimedLate) {
        claimedLate = true;
        release = d.begin("CA2");
      }
      if (claimedLate && t >= 1_000_000 + 9_000) release();
    });
    (d as unknown as { now: () => number; sleep: (ms: number) => Promise<void> }).now = c.now;
    (d as unknown as { sleep: (ms: number) => Promise<void> }).sleep = c.sleep;
    const out = await d.drain({ maxMs: 45_000, settleMs: 2_000 });
    expect(out.result).toBe("idle");
    expect(out.forcedEnd).toBe(0);
    expect(out.waitedMs).toBeGreaterThanOrEqual(9_000);
  });

  it("exits at once with nothing up", async () => {
    const c = clock();
    const d = new StreamDrain({ now: c.now, sleep: c.sleep, log: () => undefined });
    const out = await d.drain({ maxMs: 45_000 });
    expect(out).toMatchObject({ result: "idle", startedWith: 0, forcedEnd: 0, waitedMs: 0 });
  });

  it("at the cap ends each call still up through its teardown, then waits the grace", async () => {
    const forced = vi.fn();
    const c = clock();
    const d = new StreamDrain({ now: c.now, sleep: c.sleep, log: () => undefined });
    d.begin("CA1", forced);
    d.begin("CA2", forced);
    const started = c.at();
    const out = await d.drain({ maxMs: 10_000, graceMs: 6_000 });
    expect(out.result).toBe("cap");
    expect(out.forcedEnd).toBe(2);
    expect(forced).toHaveBeenCalledTimes(2);
    expect(c.at() - started).toBeGreaterThanOrEqual(16_000);
  });

  it("a stream claimed during the grace is ended too, not left to the exit (Codex P2, #578)", async () => {
    const late = vi.fn();
    const first = vi.fn();
    let claimed = false;
    const d = new StreamDrain({ log: () => undefined });
    const c = clock((t) => {
      if (!claimed && t >= 1_000_000 + 1_000) {
        claimed = true;
        d.begin("CA2", late);
      }
    });
    (d as unknown as { now: () => number; sleep: (ms: number) => Promise<void> }).now = c.now;
    (d as unknown as { sleep: (ms: number) => Promise<void> }).sleep = c.sleep;
    d.begin("CA1", first);
    const out = await d.drain({ maxMs: 500, graceMs: 5_000 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledTimes(1);
    expect(out.forcedEnd).toBe(2);
  });

  it("one call's failing teardown does not stop another's", async () => {
    const second = vi.fn();
    const c = clock();
    const d = new StreamDrain({ now: c.now, sleep: c.sleep, log: () => undefined });
    d.begin("CA1", () => {
      throw new Error("boom");
    });
    d.begin("CA2", second);
    const out = await d.drain({ maxMs: 1_000, graceMs: 100 });
    expect(out.forcedEnd).toBe(2);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("RUNTIME_DRAIN_MAX_MS=0 puts back the old behaviour: no waiting, nobody ended", async () => {
    const forced = vi.fn();
    const d = new StreamDrain({ log: () => undefined });
    d.begin("CA1", forced);
    const out = await d.drain({ maxMs: 0 });
    expect(out).toMatchObject({ result: "immediate", startedWith: 1, forcedEnd: 0, waitedMs: 0 });
    expect(forced).not.toHaveBeenCalled();
  });
});

describe("the cap comes from RUNTIME_DRAIN_MAX_MS", () => {
  it("defaults, clamps and ignores junk", () => {
    expect(drainMaxMs({})).toBe(DEFAULT_DRAIN_MAX_MS);
    expect(drainMaxMs({ RUNTIME_DRAIN_MAX_MS: "" })).toBe(DEFAULT_DRAIN_MAX_MS);
    expect(drainMaxMs({ RUNTIME_DRAIN_MAX_MS: "abc" })).toBe(DEFAULT_DRAIN_MAX_MS);
    expect(drainMaxMs({ RUNTIME_DRAIN_MAX_MS: "0" })).toBe(0);
    expect(drainMaxMs({ RUNTIME_DRAIN_MAX_MS: "30000" })).toBe(30_000);
    expect(drainMaxMs({ RUNTIME_DRAIN_MAX_MS: "9999999" })).toBe(120_000);
    expect(drainMaxMs({ RUNTIME_DRAIN_MAX_MS: "-5" })).toBe(0);
  });
});

describe("installSigtermDrain", () => {
  it("drains on SIGTERM and only then exits 0", async () => {
    let handler: () => void = () => undefined;
    const exit = vi.fn();
    const c = clock();
    const d = new StreamDrain({ now: c.now, sleep: c.sleep, log: () => undefined });
    let release: () => void = () => undefined;
    release = d.begin("CA1");
    const sleep = c.sleep;
    // end the call after the drain has waited a little
    (d as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async (ms) => {
      await sleep(ms);
      release();
    };
    installSigtermDrain({
      drain: d,
      env: { RUNTIME_DRAIN_MAX_MS: "20000" },
      proc: { once: (_sig, h) => void (handler = h) },
      exit,
    });
    expect(exit).not.toHaveBeenCalled();
    handler();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(d.isDraining()).toBe(true);
  });

  it("registers for SIGTERM only", () => {
    const seen: string[] = [];
    installSigtermDrain({
      drain: new StreamDrain({ log: () => undefined }),
      proc: { once: (sig) => void seen.push(sig) },
      exit: () => undefined,
    });
    expect(seen).toEqual(["SIGTERM"]);
  });
});

describe("one tracker per process", () => {
  it("is the same object whichever way the module was reached", async () => {
    const again = await import("./streamDrain");
    expect(again.streamDrain).toBe(processDrain);
    expect((globalThis as Record<string, unknown>).__azulStreamDrain).toBe(processDrain);
  });
});
