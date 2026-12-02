import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({ ticketing: {
  systemUrl: 'https://ticketing.example/', apiKey: 'synthetic-key',
} }));
vi.mock('../config/environment', () => ({ getEnvironmentConfig: () => config }));

const TABLE = {
  mode: 'live', rulesetVersion: 7, ruleId: 'synthetic-rule', intent: 'billing_question',
  departmentId: 12, requestTypeId: 80, requestReasonId: 600, spokenTeamName: 'billing support',
};
const input = { agentUsed: 'tech', description: 'Synthetic request', requestReasonId: 153, locationId: 4, providerId: 5 };
let resolveViaTable: typeof import('./routingTableClient').resolveViaTable;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.resetModules();
  config.ticketing.systemUrl = 'https://ticketing.example/';
  config.ticketing.apiKey = 'synthetic-key';
  fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(TABLE)));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  ({ resolveViaTable } = await import('./routingTableClient'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('routing table transport', () => {
  it('uses create-ticket configuration/auth, sends hints and normalizes only the cache key', async () => {
    expect(await resolveViaTable(input)).toEqual(TABLE);
    expect(fetchMock).toHaveBeenCalledWith('https://ticketing.example/api/voice-agent/route', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'synthetic-key' },
      body: JSON.stringify(input), signal: expect.any(AbortSignal),
    });
    await resolveViaTable({ ...input, description: '  SYNTHETIC   request\n' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['agentUsed', 'requestReasonId', 'locationId', 'providerId'] as const)('keys separately by %s', async field => {
    await resolveViaTable(input);
    await resolveViaTable({ ...input, [field]: field === 'agentUsed' ? 'optical' : 99 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('expires a hit after five minutes', async () => {
    vi.useFakeTimers();
    await resolveViaTable(input);
    vi.advanceTimersByTime(5 * 60 * 1000);
    await resolveViaTable(input);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest entry at 500 and never caches failures', async () => {
    fetchMock.mockRejectedValueOnce(new Error('synthetic secret must not be logged'));
    expect(await resolveViaTable(input)).toBeNull();
    await resolveViaTable(input);
    for (let i = 0; i < 500; i++) await resolveViaTable({ ...input, description: `Synthetic request ${i}` });
    await resolveViaTable(input);
    expect(fetchMock).toHaveBeenCalledTimes(503);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[ROUTING TABLE] lookup failed; using local routing');
  });

  it.each(['systemUrl', 'apiKey'] as const)('returns null without %s, even after a cached success', async field => {
    await resolveViaTable(input);
    config.ticketing[field] = '';
    expect(await resolveViaTable(input)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[ROUTING TABLE] missing config');
  });

  it.each([
    ['HTTP 500', () => new Response('synthetic failure', { status: 500 })],
    ['bad JSON', () => new Response('synthetic invalid JSON')],
    ['wrong shape', () => new Response(JSON.stringify({ ...TABLE, departmentId: '12' }))],
    ['missing fields', () => new Response('{}')],
  ])('returns null on %s with one log line', async (_, response) => {
    fetchMock.mockResolvedValueOnce(response());
    expect(await resolveViaTable(input)).toBeNull();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[ROUTING TABLE] lookup failed; using local routing');
  });

  it.each(['fetch', 'body'])('bounds a stalled %s at 1500ms even if it ignores abort', async phase => {
    vi.useFakeTimers();
    const never = new Promise(() => {});
    fetchMock.mockReturnValueOnce(phase === 'fetch' ? never : Promise.resolve({ ok: true, json: () => never }));
    const pending = resolveViaTable(input);
    await vi.advanceTimersByTimeAsync(1499);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
