import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
});

import { robotBriefCategories, robotConfig, summarizeRobotRun } from './robotCallers';
import type { PersonaCallResult } from '../../src/runtime/regression/personaCaller';

const result = (over: Partial<PersonaCallResult>): PersonaCallResult =>
  ({
    personaId: 'p', lane: 'tech', title: 't', keyStatus: 'draft', transcript: '', toolCalls: [], graders: [],
    criticalGraders: [], keyMisses: [], pass: true, callerTurns: 1, modelCalls: 1, endedBy: 'hangup', ...over,
  }) as PersonaCallResult;

describe('robot callers: config', () => {
  it('defaults to OpenAI with the existing key and gpt-5.6-luna', () => {
    expect(robotConfig({ OPENAI_API_KEY: 'o' })).toEqual({ provider: 'openai', apiKey: 'o', model: 'gpt-5.6-luna' });
    expect(robotConfig({ OPENAI_API_KEY: 'o', ROBOT_CALLERS_MODEL: 'm' })).toEqual({ provider: 'openai', apiKey: 'o', model: 'm' });
    expect('off' in robotConfig({})).toBe(true);
  });
  it('switches to Grok only when asked, and then needs its key and a model', () => {
    expect('off' in robotConfig({ ROBOT_CALLERS_PROVIDER: 'xai', XAI_API_KEY: 'k' })).toBe(true);
    expect(robotConfig({ ROBOT_CALLERS_PROVIDER: 'xai', XAI_API_KEY: 'k', ROBOT_CALLERS_MODEL: 'm' })).toEqual({ provider: 'xai', apiKey: 'k', model: 'm' });
  });
  it('ROBOT_CALLERS=off wins', () => {
    expect('off' in robotConfig({ OPENAI_API_KEY: 'o', ROBOT_CALLERS: 'off' })).toBe(true);
  });
});

describe('robot failures join the Daily Brief work list', () => {
  const summary = summarizeRobotRun('2026-12-13', 'm', [
    result({ personaId: 'a', pass: true }),
    result({ personaId: 'b', pass: false, keyMisses: [{ check: 'key_must_file', detail: '' }] }),
    result({ personaId: 'c', lane: 'records', pass: false, criticalGraders: ['question_repetition'] }),
    { personaId: 'd', lane: 'pcp', error: 'lane refused' },
  ]);
  it('counts pass / fail / error', () => {
    expect([summary.passed, summary.failed, summary.errored]).toEqual([1, 2, 1]);
  });
  it('as robot-<lane>:<check> categories the fix loop and badges already read', () => {
    const cats = robotBriefCategories(summary, { tech: 2, records: 1 });
    expect(cats.map((c) => [c.key, c.fails, c.totalGraded])).toEqual([
      ['robot-tech:key_must_file', 1, 2],
      ['robot-records:question_repetition', 1, 1],
    ]);
  });
  it('a persona that errored before grading is not in the failure-rate denominator', () => {
    const s2 = summarizeRobotRun('2026-12-13', 'm', [
      result({ personaId: 'x', lane: 'tech', pass: false, keyMisses: [{ check: 'key_must_file', detail: '' }] }),
      { personaId: 'y', lane: 'tech', error: 'model timeout' },
    ]);
    const [cat] = robotBriefCategories(s2, { tech: 2 });
    expect([cat.fails, cat.totalGraded, cat.failRate]).toEqual([1, 1, 1]);
  });
  it('no run, no categories', () => {
    expect(robotBriefCategories(null, {})).toEqual([]);
  });
});

describe('the current brief shows the newest robot results', () => {
  it('replaces stored robot-* categories and keeps the rest', async () => {
    const { withRobotCategories } = await import('./dailyBrief.logic');
    const stored = { categories: [{ key: 'tech:question_repetition' }, { key: 'robot-tech:key_must_file' }] };
    expect(withRobotCategories(stored, [{ key: 'robot-records:key_must_file' }]).categories.map((c) => c.key)).toEqual([
      'tech:question_repetition',
      'robot-records:key_must_file',
    ]);
  });
});
