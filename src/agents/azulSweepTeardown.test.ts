/**
 * Source pins for the azul teardown in voiceAgentRoutes: the route is too
 * large to drive here, so these pin the two load-bearing lines.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const routes = readFileSync(new URL('../voiceAgentRoutes.ts', import.meta.url), 'utf8');
const agent = readFileSync(new URL('./azulSchedulingAgent.ts', import.meta.url), 'utf8');

describe('azul sweep teardown', () => {
  it('saves the timeline again when a sweep that outlived the deadline finishes', () => {
    const extra = routes.indexOf('void sweep.then(() => flushAzulTimeline(callId))');
    const race = routes.indexOf('Promise.race([\n            sweep,');
    expect(extra).toBeGreaterThan(-1);
    expect(race).toBeGreaterThan(extra);
  });

  it('still saves the timeline once at the teardown deadline', () => {
    const race = routes.indexOf('Promise.race([\n            sweep,');
    const flush = routes.indexOf('.then(() => flushAzulTimeline(callId))', race);
    expect(flush).toBeGreaterThan(race);
  });

  it('sizes one filing attempt for an urgent filing: three 15 s POSTs plus two warm-ups', () => {
    const ms = Number(/filingTimeoutMs: ([\d_]+)/.exec(agent)![1].replace(/_/g, ''));
    expect(ms).toBeGreaterThanOrEqual(3 * 15_000 + 2 * 6_500);
  });
});
