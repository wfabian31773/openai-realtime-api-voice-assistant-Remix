import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  row: {} as Record<string, unknown>,
}));
vi.mock('../../server/db', () => ({ db: {
  update: () => ({ set: () => ({ where: async () => [] }) }),
  select: (fields: Record<string, unknown>) => ({ from: () => ({ where: () => ({
    limit: async () => [Object.fromEntries(Object.keys(fields).map(k => [k, h.row[k]]))],
  }) }) }),
} }));
vi.mock('./structuredLogger', () => ({ createLogger: () => ({
  warn: h.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn(),
  callStarted: vi.fn(), callEnded: vi.fn(), callStateTransition: vi.fn(),
}) }));
vi.mock('./callSessionService', () => ({ callSessionService: { deleteSession: vi.fn() } }));
vi.mock('./twilioInsightsService', () => ({ twilioInsightsService: {} }));
vi.mock('../lib/twilioClient', () => ({ getTwilioClient: vi.fn() }));

let coordinator: typeof import('./callLifecycleCoordinator').callLifecycleCoordinator;
beforeAll(async () => {
  vi.useFakeTimers();
  coordinator = (await import('./callLifecycleCoordinator')).callLifecycleCoordinator;
});
afterAll(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('missing-ticket warning at finalization', () => {
  const outcome = { success: true, ticketCreated: false, callbackRequired: false };
  it.each([
    ['answered-at-threshold', 45, { events: [{ tool: 'create_ticket', outcome }] }, 0],
    ['answered-long-call', 60, { events: [{ tool: 'create_ticket', outcome }] }, 0],
    ['normal-answered-at-threshold', 45, { events: [{ tool: 'record_answered_question', outcome }] }, 0],
    ['normal-answered-long-call', 60, { events: [{ tool: 'record_answered_question', outcome }] }, 0],
    ['answered-and-failed', 60, { events: [{ tool: 'create_ticket', outcome }, { tool: 'create_ticket', outcome: { success: false } }] }, 1],
    ['no-disposition-below-threshold', 44, { events: [] }, 0],
    ['no-disposition-at-threshold', 45, { events: [] }, 1],
    ['unfiled', 60, { events: [{ tool: 'create_ticket', outcome: { success: false } }] }, 1],
    ['callback-still-required', 60, { events: [{ tool: 'create_ticket', outcome: { ...outcome, callbackRequired: true } }] }, 1],
    ['callback-unspecified', 60, { events: [{ tool: 'create_ticket', outcome: { success: true, ticketCreated: false } }] }, 1],
  ] as const)('%s', async (id, duration, timeline, expectedWarnings) => {
    h.warn.mockClear();
    h.row = { agentUsed: 'no-ivr', duration, ticketNumber: null, toolTimeline: timeline };
    coordinator.registerCall({ callLogId: id, agentSlug: 'no-ivr' });
    await coordinator.finalizeCall(id, 'completed');
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.warn.mock.calls.filter(([message]) => String(message).includes('[MISSING TICKET]'))).toHaveLength(expectedWarnings);
  });

  it('reads the disposition persisted during the finalization grace period', async () => {
    const id = 'answered-after-finalization';
    h.warn.mockClear();
    h.row = { agentUsed: 'no-ivr', duration: 60, ticketNumber: null, toolTimeline: { events: [] } };
    coordinator.registerCall({ callLogId: id, agentSlug: 'no-ivr' });
    await coordinator.finalizeCall(id, 'completed');

    h.row.toolTimeline = { events: [{ tool: 'record_answered_question', outcome }] };
    await vi.advanceTimersByTimeAsync(5000);

    expect(h.warn.mock.calls.filter(([message]) => String(message).includes('[MISSING TICKET]'))).toHaveLength(0);
  });
});
