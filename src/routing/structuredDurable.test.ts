import { afterEach, beforeEach, expect, it, vi } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

const createTicket = vi.fn();
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: { createTicket: (...a: unknown[]) => createTicket(...a) },
}));
const writeToOutbox = vi.fn();
const attemptSend = vi.fn();
vi.mock('../services/ticketOutboxService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/ticketOutboxService')>();
  return { ...actual, TicketOutboxService: { writeToOutbox, attemptSend, storedFiling: vi.fn() } };
});

const { createTicketDurable } = await import('../services/durableTicketFiling');
const { noteCallLanguage, resetCallLanguagesForTests } = await import('../services/callLanguage');
const { withStructuredRouting } = await import('./structuredRouting');

// Fake data only.
const SID = 'CA' + 'd'.repeat(32);
const hva = () => ({
  departmentId: 9, requestTypeId: 32, requestReasonId: 146, priority: 'medium' as const,
  patientFirstName: 'Test', patientLastName: 'Caller', patientPhone: '5555550100',
  description: 'Wants an eye exam.', callData: { agentUsed: 'optical', callSid: SID }, idempotencyKey: `call-${SID}`,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetCallLanguagesForTests();
  vi.stubEnv('STRUCTURED_ROUTING_MODE', 'optical');
  writeToOutbox.mockResolvedValue({ outboxId: 'ob-1', alreadyExists: false });
  attemptSend.mockResolvedValue({ success: true, ticketNumber: 'VA-1' });
});
afterEach(() => vi.unstubAllEnvs());

it('a structured Spanish scheduling filing stores the OCS triple for a rollback replay, table fields intact (Codex P2 on #576)', async () => {
  noteCallLanguage(SID, 'Spanish');
  const params = withStructuredRouting(hva() as never, { line: 'optical', pair: { requestReasonId: 146 }, text: 'exam', urgent: false });
  await createTicketDurable(params);
  const stored = JSON.stringify(writeToOutbox.mock.calls[0][0]);
  expect(stored).toContain('"departmentId":15');
  expect(stored).toContain('"requestTypeId":57');
  expect(stored).toContain('"entry_line":"optical"');
  expect(stored).toContain('"caller_language":"es"');
});

it('an English structured filing keeps its triple as the tool built it', async () => {
  const params = withStructuredRouting(hva() as never, { line: 'optical', pair: { requestReasonId: 146 }, text: 'exam', urgent: false });
  await createTicketDurable(params);
  expect(JSON.stringify(writeToOutbox.mock.calls[0][0])).toContain('"departmentId":9');
});

it('a table decline on a later need of a call that already has a ticket reaches the tool with its script (Codex P2 on #576)', async () => {
  writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-1', alreadyExists: true, status: 'sent', ticketNumber: 'VA-1' });
  writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-2', alreadyExists: false });
  const { TicketOutboxService } = await import('../services/ticketOutboxService');
  (TicketOutboxService as unknown as { storedFiling: ReturnType<typeof vi.fn> }).storedFiling
    .mockResolvedValue({ params: undefined, priority: 'medium' });
  attemptSend.mockResolvedValue({ success: true, filed: false, reasonCode: 'DF-06', ruleId: 'R-031', script: 'Fake script.', scriptLanguage: 'en' });
  const params = withStructuredRouting(hva() as never, { line: 'optical', pair: { requestReasonId: 146 }, text: 'exam', urgent: false });
  const res = await createTicketDurable(params);
  expect(res).toMatchObject({ success: true, filed: false, reasonCode: 'DF-06', script: 'Fake script.', terminal: true });
  expect(res.ticketNumber).toBeUndefined();
});

it('an addition row the table already declined repeats the decline instead of reporting the earlier ticket (Codex P2 on #576)', async () => {
  writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-1', alreadyExists: true, status: 'sent', ticketNumber: 'VA-1' });
  writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-2', alreadyExists: true, status: 'sent' });
  const { TicketOutboxService } = await import('../services/ticketOutboxService');
  const stored = (TicketOutboxService as unknown as { storedFiling: ReturnType<typeof vi.fn> }).storedFiling;
  stored.mockResolvedValue({ params: undefined, priority: 'medium', notFiled: { reasonCode: 'DF-06', script: 'Fake script.', scriptLanguage: 'en' } });
  const params = withStructuredRouting(hva() as never, { line: 'optical', pair: { requestReasonId: 146 }, text: 'exam', urgent: false });
  const res = await createTicketDurable(params);
  expect(res).toMatchObject({ success: true, filed: false, reasonCode: 'DF-06', script: 'Fake script.', terminal: true });
  expect(attemptSend).not.toHaveBeenCalled();
});
