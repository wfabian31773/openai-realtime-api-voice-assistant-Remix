import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  ticketing: { systemUrl: 'https://routing.example/', apiKey: 'synthetic-key' },
  file: vi.fn(),
}));
vi.mock('../config/environment', () => ({ getEnvironmentConfig: () => ({ ticketing: state.ticketing }) }));
vi.mock('../services/durableTicketFiling', () => ({
  createTicketDurable: state.file,
  postFailureToolResult: vi.fn(),
  repeatFilingFields: () => ({}),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: {
    lookupProviderAndLocation: vi.fn(async () => ({ success: true, providerId: 5, locationId: 4 })),
  },
  lookupWasUnavailable: () => false,
}));
vi.mock('../../server/services/scheduleLookupService', () => ({
  scheduleLookupService: { lookupByNameAndDOB: vi.fn(async () => ({ success: false, found: false })) },
}));

import { decideRoute } from './routeDecision';
import { detectCrossQueue } from './queueRouting';
import { getTool } from './registry';
import './opticalTools';
import './surgeryTools';
import './techTools';
import './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';

const TABLE = {
  mode: 'live', rulesetVersion: 7, ruleId: 'synthetic-rule', intent: 'billing_question',
  departmentId: 12, requestTypeId: 80, requestReasonId: 600, spokenTeamName: 'billing support',
};
const INPUT = { line: 'tech', homeDepartmentId: 3, homeRequestTypeId: 72, homeRequestReasonId: 542,
  description: 'My glasses broke at the hinge.', requestReasonId: 542, locationId: 4, providerId: 5 };
let fetchMock: ReturnType<typeof vi.fn>;
let testId = 0;

beforeEach(() => {
  vi.stubEnv('ROUTING_TABLE_MODE', 'off');
  state.ticketing.systemUrl = `https://routing-${++testId}.example/`;
  state.ticketing.apiKey = 'synthetic-key';
  state.file.mockReset().mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
  fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(TABLE)));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetGateAttempts();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('shared routing decision', () => {
  it.each([undefined, 'off', 'unknown'])('%s preserves the detector and never calls fetch', async mode => {
    vi.stubEnv('ROUTING_TABLE_MODE', mode);
    const redirect = detectCrossQueue(INPUT.description, INPUT.homeDepartmentId)!;
    expect(await decideRoute(INPUT)).toEqual({
      redirect, departmentId: redirect.departmentId, requestTypeId: redirect.requestTypeId, requestReasonId: redirect.requestReasonId,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves the home triple and the surgery-date context', async () => {
    const input = { ...INPUT, line: 'surgery', homeDepartmentId: 2,
      homeRequestTypeId: 65, homeRequestReasonId: 535, description: 'New patient calling to make an appointment for cataract surgery.' };
    expect((await decideRoute(input)).departmentId).toBe(9);
    const route = await decideRoute({ ...input, surgeryDateGiven: true });
    expect(route).toMatchObject({ departmentId: 2, requestTypeId: 65, requestReasonId: 535, redirect: null });
  });

  it('shadow returns before a stalled fetch and logs only the comparison when it completes', async () => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'shadow');
    let answer!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve; }));
    const route = await decideRoute(INPUT);
    expect(route.departmentId).toBe(1);
    expect(console.info).not.toHaveBeenCalled();
    answer(new Response(JSON.stringify(TABLE)));
    await vi.waitFor(() => expect(console.info).toHaveBeenCalledTimes(1));
    const line = vi.mocked(console.info).mock.calls[0][0] as string;
    expect(JSON.parse(line.slice('[ROUTING TABLE] shadow '.length))).toEqual({
      local: { departmentId: route.departmentId, requestTypeId: route.requestTypeId, requestReasonId: route.requestReasonId },
      table: { departmentId: 12, requestTypeId: 80, requestReasonId: 600 }, intent: 'billing_question', rulesetVersion: 7,
    });
    expect(line).not.toContain(INPUT.description);
    expect(line).not.toContain('synthetic-rule');
    expect(line).not.toContain('billing support');
  });

  it('live uses the table triple and speech, and reads mode at call time', async () => {
    expect((await decideRoute(INPUT)).departmentId).toBe(1);
    vi.stubEnv('ROUTING_TABLE_MODE', 'live');
    expect(await decideRoute(INPUT)).toMatchObject({ departmentId: 12, requestTypeId: 80, requestReasonId: 600, spokenTeamName: 'billing support' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      agentUsed: 'tech', description: INPUT.description, requestReasonId: 542, locationId: 4, providerId: 5,
    });
  });

  it('keeps the classified home reason as a hint when no reason was supplied', async () => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'live');
    await decideRoute({ ...INPUT, requestReasonId: undefined });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).requestReasonId).toBe(542);
  });

  it.each(['500', 'bad JSON', 'missing URL', 'missing key', 'network', 'timeout'])('live falls back on %s', async failure => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'live');
    if (failure === 'missing URL') state.ticketing.systemUrl = '';
    if (failure === 'missing key') state.ticketing.apiKey = '';
    if (failure === '500') fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    if (failure === 'bad JSON') fetchMock.mockResolvedValueOnce(new Response('synthetic invalid JSON'));
    if (failure === 'network') fetchMock.mockRejectedValueOnce(new Error('synthetic failure'));
    if (failure === 'timeout') {
      vi.useFakeTimers();
      fetchMock.mockReturnValueOnce(new Promise(() => {}));
    }
    const result = decideRoute(INPUT);
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(1500);
    expect((await result).redirect).toEqual(detectCrossQueue(INPUT.description, INPUT.homeDepartmentId));
  });
});

const CALLER = { first_name: 'Synthetic', last_name: 'Caller', date_of_birth: '01/02/1950',
  callback_number: '202-555-0142', location: 'Synthetic Clinic', provider: 'Synthetic Provider', surgeon: 'Synthetic Surgeon',
  requester: 'I am the patient', delivery_method: 'unspecified', form_channel: 'sms' };
const lines = ['optical', 'surgery', 'tech', 'records'] as const;

async function file(line: typeof lines[number], description: string, extra: Record<string, unknown> = {}) {
  const tool = getTool(`file_${line}_ticket`)!;
  const result = await tool.handler({ ...CALLER, request_description: description,
    call_sid: `CA${testId.toString(16).padStart(32, '0')}`, ...extra });
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(state.file).toHaveBeenCalledTimes(1);
  return result as unknown as Record<string, unknown>;
}

describe('filing handlers use the shared decision', () => {
  it.each(lines)('%s off files locally without fetch', async line => {
    const result = await file(line, 'I need to reschedule an eye exam.');
    expect(state.file.mock.calls[0][0]).toMatchObject({ departmentId: 9, callData: { agentUsed: line } });
    expect(String(result.message)).toContain('HVA Hub');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['optical', 'surgery', 'tech'] as const)('%s shadow files locally while fetch is still pending', async line => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'shadow');
    vi.useFakeTimers();
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    const result = await file(line, 'I need to reschedule an eye exam.');
    expect(state.file.mock.calls[0][0]).toMatchObject({ departmentId: 9 });
    expect(String(result.message)).toContain('HVA Hub');
    await vi.advanceTimersByTimeAsync(1500);
    expect(vi.mocked(console.info).mock.calls.some(([message]) => String(message).startsWith('[ROUTING TABLE] shadow '))).toBe(true);
  });

  it.each(['optical', 'surgery', 'tech'] as const)('%s live files the table answer and speaks its team name', async line => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'live');
    const result = await file(line, 'I need to reschedule an eye exam.', { request_reason_id: '542' });
    expect(state.file.mock.calls[0][0]).toMatchObject({
      departmentId: 12, requestTypeId: 80, requestReasonId: 600, callData: { agentUsed: line },
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ agentUsed: line, requestReasonId: 542 });
    expect(String(result.message)).toContain('billing support');
  });

  it.each(['optical', 'surgery', 'tech'] as const)('%s honors a table answer for its own department', async line => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'live');
    const departmentId = { optical: 1, surgery: 2, tech: 3 }[line];
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ...TABLE, departmentId })));
    const result = await file(line, 'A question for my care team.');
    expect(state.file.mock.calls[0][0]).toMatchObject({ departmentId, requestTypeId: 80, requestReasonId: 600 });
    expect(String(result.message)).toContain('billing support');
  });

  it.each(['500', 'bad JSON', 'missing URL', 'missing key', 'network', 'timeout'])('still files locally when the table has %s', async failure => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'live');
    if (failure === 'missing URL') state.ticketing.systemUrl = '';
    if (failure === 'missing key') state.ticketing.apiKey = '';
    if (failure === '500') fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    if (failure === 'bad JSON') fetchMock.mockResolvedValueOnce(new Response('synthetic invalid JSON'));
    if (failure === 'network') fetchMock.mockRejectedValueOnce(new Error('synthetic failure'));
    if (failure === 'timeout') {
      vi.useFakeTimers();
      fetchMock.mockReturnValueOnce(new Promise(() => {}));
    }
    const pending = file('tech', 'I need to reschedule an eye exam.');
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(1500);
    const result = await pending;
    expect(state.file.mock.calls[0][0]).toMatchObject({ departmentId: 9, requestTypeId: 32, callData: { agentUsed: 'tech' } });
    expect(String(result.message)).toContain('HVA Hub');
  });

  it('uses a cached table answer for a second filing with the same hints', async () => {
    vi.stubEnv('ROUTING_TABLE_MODE', 'live');
    await file('tech', 'I need to reschedule an eye exam.');
    state.file.mockClear();
    await file('tech', 'I need to reschedule an eye exam.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['shadow', 'live'])('records keeps its own decision and never asks the table (%s)', async mode => {
    vi.stubEnv('ROUTING_TABLE_MODE', mode);
    const result = await file('records', 'I need to reschedule an eye exam.');
    expect(state.file.mock.calls[0][0]).toMatchObject({ departmentId: 9, callData: { agentUsed: 'records' } });
    expect(String(result.message)).toContain('HVA Hub');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
