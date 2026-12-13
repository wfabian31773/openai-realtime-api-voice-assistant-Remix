import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { raceSweepWithDeadline } from './azulSweepDeadline';

describe('the teardown waits for the Azul sweep up to a deadline (round 17)', () => {
  afterEach(() => vi.useRealTimers());

  it('a sweep that finishes before the deadline gets no extra flush', async () => {
    vi.useFakeTimers();
    const flushLate = vi.fn(async () => {});
    let finish!: () => void;
    const sweep = new Promise<void>((r) => { finish = r; });
    const waited = raceSweepWithDeadline(sweep, flushLate, 45_000);
    await vi.advanceTimersByTimeAsync(1_000);
    finish();
    await waited;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(flushLate).not.toHaveBeenCalled();
  });

  it('a sweep that outlives the deadline is flushed once, when it finishes', async () => {
    vi.useFakeTimers();
    const flushLate = vi.fn(async () => {});
    let finish!: () => void;
    const sweep = new Promise<void>((r) => { finish = r; });
    let resolved = false;
    void raceSweepWithDeadline(sweep, flushLate, 45_000).then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(resolved).toBe(true);
    expect(flushLate).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(flushLate).toHaveBeenCalledTimes(1);
  });

  it('the voice teardown uses it, with no unconditional second flush', () => {
    const src = readFileSync(join(__dirname, '..', 'voiceAgentRoutes.ts'), 'utf8');
    expect(src).toMatch(/raceSweepWithDeadline\(sweepAzulUnresolvedCall\(callId\), \(\) => flushAzulTimeline\(callId\), 45_000\)/);
    expect(src).not.toMatch(/sweep\.then\(\(\) => flushAzulTimeline/);
  });
});
