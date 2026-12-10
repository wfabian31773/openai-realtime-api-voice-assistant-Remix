import { describe, expect, it } from "vitest";
import { waitForIdle, type HealthReading } from "./publishGate";

function rig(readings: Array<HealthReading | Error>) {
  let t = 0;
  let i = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    opts: {
      readHealth: async () => {
        const r = readings[Math.min(i, readings.length - 1)];
        i += 1;
        if (r instanceof Error) throw r;
        return r;
      },
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
      pollMs: 5_000,
      idlePolls: 3,
      maxWaitMs: 60_000,
    },
  };
}

describe("the pre-publish gate", () => {
  it("says go after three idle polls in a row", async () => {
    const r = rig([{ activeStreams: 0 }]);
    const out = await waitForIdle(r.opts);
    expect(out).toMatchObject({ verdict: "idle", polls: 3, source: "activeStreams" });
  });

  it("a call arriving mid-wait restarts the run", async () => {
    const r = rig([{ activeStreams: 0 }, { activeStreams: 0 }, { activeStreams: 1 }, { activeStreams: 0 }]);
    const out = await waitForIdle(r.opts);
    expect(out).toMatchObject({ verdict: "idle", polls: 6 });
  });

  it("waits for a live call to finish, then goes", async () => {
    const r = rig([{ activeStreams: 2 }, { activeStreams: 2 }, { activeStreams: 1 }, { activeStreams: 0 }]);
    const out = await waitForIdle(r.opts);
    expect(out.verdict).toBe("idle");
    expect((out as { waitedMs: number }).waitedMs).toBeGreaterThanOrEqual(5_000 * 5);
  });

  it("says busy, with the count, when calls outlast the wait", async () => {
    const r = rig([{ activeStreams: 3 }]);
    const out = await waitForIdle(r.opts);
    expect(out).toMatchObject({ verdict: "busy", lastCount: 3, source: "activeStreams" });
    expect((out as { waitedMs: number }).waitedMs).toBeLessThanOrEqual(60_000);
  });

  it("does not trust activeCalls on a runtime that predates activeStreams unless told to (Codex P2, #578)", async () => {
    const r = rig([{ activeCalls: 0, marker: "voice-runtime-v309" }]);
    const out = await waitForIdle(r.opts);
    expect(out.verdict).toBe("unreadable");
    expect((out as { reason: string }).reason).toMatch(/predates activeStreams/);
  });

  it("with allowLegacy, uses activeCalls and says which it used", async () => {
    const r = rig([{ activeCalls: 0, marker: "voice-runtime-v309" }]);
    const out = await waitForIdle({ ...r.opts, allowLegacy: true });
    expect(out).toMatchObject({ verdict: "idle", source: "activeCalls" });
  });

  it("prefers activeStreams when both are present", async () => {
    const r = rig([{ activeStreams: 0, activeCalls: 4 }]);
    const out = await waitForIdle(r.opts);
    expect(out).toMatchObject({ verdict: "idle", source: "activeStreams" });
  });

  it("never says go when /voice/health cannot be read", async () => {
    const r = rig([new Error("HTTP 503")]);
    const out = await waitForIdle(r.opts);
    expect(out).toMatchObject({ verdict: "unreadable", reason: "HTTP 503" });
  });

  it("never says go on an answer with no count", async () => {
    const r = rig([{ marker: "voice-runtime-v309" }]);
    const out = await waitForIdle({ ...r.opts, allowLegacy: true });
    expect(out.verdict).toBe("unreadable");
  });

  it("a malformed activeStreams is unreadable, never a reason to trust activeCalls (Codex P2, #578)", async () => {
    const r = rig([{ activeStreams: "0" as unknown as number, activeCalls: 0 }]);
    const out = await waitForIdle(r.opts);
    expect(out.verdict).toBe("unreadable");
    const r2 = rig([{ activeStreams: null as unknown as number, activeCalls: 0 }]);
    expect((await waitForIdle(r2.opts)).verdict).toBe("unreadable");
  });

  it("a negative or junk count is not idle", async () => {
    const r = rig([{ activeStreams: -1 }, { activeStreams: "0" as unknown as number }]);
    const out = await waitForIdle(r.opts);
    expect(out.verdict).toBe("unreadable");
  });

  it("one blip does not end the wait", async () => {
    const r = rig([{ activeStreams: 0 }, new Error("timeout"), { activeStreams: 0 }, { activeStreams: 0 }, { activeStreams: 0 }]);
    const out = await waitForIdle(r.opts);
    expect(out.verdict).toBe("idle");
  });

  it("an idle reading that lands after the deadline is not a go (Codex P2 #578)", async () => {
    let t = 0;
    const out = await waitForIdle({
      readHealth: async () => {
        t += 70_000; // the read itself takes longer than the whole wait
        return { activeStreams: 0 };
      },
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
      pollMs: 5_000,
      idlePolls: 1,
      maxWaitMs: 60_000,
    });
    expect(out.verdict).not.toBe("idle");
  });

  it("a health read that hangs is cut off at the deadline, not waited on forever", async () => {
    const out = await waitForIdle({
      readHealth: () => new Promise<HealthReading>(() => undefined),
      sleep: async () => undefined,
      pollMs: 10,
      idlePolls: 1,
      maxWaitMs: 50,
    });
    expect(out.verdict).toBe("unreadable");
  });
});
