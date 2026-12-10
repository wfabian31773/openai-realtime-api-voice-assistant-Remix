/**
 * v297 wiring: the two places every patient-line filing passes through carry
 * the Spanish-to-OCS rule (spanishSchedulingToOcs.ts). createTicketDurable is
 * optical, surgery, tech and records; submitSimplifiedTicket is the
 * after-hours line. Same mock preambles as durableTicketFiling.test.ts and
 * syncAgentRoutingExit.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
vi.mock('../../server/db', () => ({ db: {} }));

const h = vi.hoisted(() => ({
  createTicket: vi.fn(),
  submitTicket: vi.fn(),
  writeToOutbox: vi.fn(),
  attemptSend: vi.fn(),
  claimTicketCreation: vi.fn(),
  releaseTicketCreationLock: vi.fn(),
  getCallLogBySid: vi.fn(),
  resolveTicketLookupFields: vi.fn(),
}));

vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: { createTicket: h.createTicket, submitTicket: h.submitTicket },
}));
vi.mock('./ticketOutboxService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ticketOutboxService')>();
  return { ...actual, TicketOutboxService: { writeToOutbox: h.writeToOutbox, attemptSend: h.attemptSend, storedFiling: vi.fn() } };
});
vi.mock('../../server/storage', () => ({
  storage: {
    claimTicketCreation: h.claimTicketCreation,
    releaseTicketCreationLock: h.releaseTicketCreationLock,
    getCallLogBySid: h.getCallLogBySid,
  },
}));
vi.mock('./ticketFieldSanitizers', () => ({
  resolveTicketLookupFields: h.resolveTicketLookupFields,
  sanitizeTicketLookupFields: vi.fn((x: unknown) => x),
}));

const { createTicketDurable } = await import('./durableTicketFiling');
const { SyncAgentService } = await import('./syncAgentService');
const { noteCallLanguage, resetCallLanguagesForTests } = await import('./callLanguage');
const { URGENT_NON_TRANSFER_FILING } = await import('../config/urgentSymptomList');

const SID = 'CA' + 'a'.repeat(31) + '1';

beforeEach(() => {
  vi.resetAllMocks();
  resetCallLanguagesForTests();
  h.createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-1' });
  h.submitTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-2' });
  h.writeToOutbox.mockResolvedValue({ outboxId: 'o1', alreadyExists: false, status: 'pending' });
  h.attemptSend.mockResolvedValue({ success: true, ticketNumber: 'VA-3' });
  h.claimTicketCreation.mockResolvedValue({ claimed: true });
  h.releaseTicketCreationLock.mockResolvedValue(undefined);
  h.getCallLogBySid.mockResolvedValue(undefined);
  h.resolveTicketLookupFields.mockResolvedValue({});
});

/** What `detectCrossQueue` hands the optical tool for "wants to move up an appointment" (VA-95039's shape). */
const HVA_RESCHEDULE = {
  departmentId: 9, requestTypeId: 32, requestReasonId: 147,
  patientFirstName: 'Test', patientLastName: 'Sample', patientPhone: '5555550100',
  description: 'Scheduling request - taken on another line and routed here.\n\nWants an earlier appointment.',
  priority: 'medium' as const, callData: { callSid: SID, agentUsed: 'optical' },
};

describe('createTicketDurable (optical, surgery, tech, records)', () => {
  it('a Spanish call: the outbox row and the POST both carry OCS 15 / 57 / 299', async () => {
    noteCallLanguage(SID, 'es');
    await createTicketDurable({ ...HVA_RESCHEDULE, idempotencyKey: `call-${SID}` });
    const stored = h.writeToOutbox.mock.calls[0][0];
    expect(JSON.stringify(stored)).toContain('"departmentId":15');
    expect(stored.params ?? stored).toMatchObject({ departmentId: 15, requestTypeId: 57, requestReasonId: 299 });
  });

  it('a Spanish call on the unkeyed path posts OCS too', async () => {
    noteCallLanguage(SID, 'es');
    await createTicketDurable(HVA_RESCHEDULE);
    expect(h.createTicket.mock.calls[0][0]).toMatchObject({ departmentId: 15, requestTypeId: 57, requestReasonId: 299 });
  });

  it('reports the department it filed to, so the tool names that team (Dec 10 triage)', async () => {
    noteCallLanguage(SID, 'es');
    expect(await createTicketDurable({ ...HVA_RESCHEDULE, idempotencyKey: `call-${SID}` })).toMatchObject({ filedDepartmentId: 15 });
    expect(await createTicketDurable(HVA_RESCHEDULE)).toMatchObject({ filedDepartmentId: 15 });
  });

  it('an English call reports the department the tool asked for', async () => {
    expect(await createTicketDurable(HVA_RESCHEDULE)).toMatchObject({ filedDepartmentId: 9 });
  });

  it('a stored row sent again reports no department: its payload may predate this request (Codex P2 on #584)', async () => {
    noteCallLanguage(SID, 'es');
    h.writeToOutbox.mockResolvedValue({ outboxId: 'o1', alreadyExists: true, status: 'pending' });
    const r = await createTicketDurable({ ...HVA_RESCHEDULE, idempotencyKey: `call-${SID}` });
    expect(r.success).toBe(true);
    expect(r.filedDepartmentId).toBeUndefined();
  });

  it('a cached answer from the app (an earlier ticket for this key) reports the department as unknown (Codex P2 on #584)', async () => {
    noteCallLanguage(SID, 'es');
    h.attemptSend.mockResolvedValue({ success: true, ticketNumber: 'VA-3', cached: true });
    const r = await createTicketDurable({ ...HVA_RESCHEDULE, idempotencyKey: `call-${SID}` });
    expect(r.filedDepartmentId).toBeUndefined();
    expect(r.filedDepartmentUnknown).toBe(true);
  });

  it('a repeat answered with the existing ticket reports no department', async () => {
    noteCallLanguage(SID, 'es');
    h.writeToOutbox.mockResolvedValue({ outboxId: 'o1', alreadyExists: true, status: 'sent', ticketNumber: 'VA-9' });
    const r = await createTicketDurable({ ...HVA_RESCHEDULE, idempotencyKey: `call-${SID}` });
    expect(r.filedDepartmentId).toBeUndefined();
  });

  it('an English call posts exactly what the tool built', async () => {
    await createTicketDurable(HVA_RESCHEDULE);
    expect(h.createTicket.mock.calls[0][0]).toEqual(HVA_RESCHEDULE);
  });

  it('a Spanish caller with an urgent-list symptom still files After Hours 8 / 34 / 159 urgent', async () => {
    noteCallLanguage(SID, 'es');
    const urgent = { ...HVA_RESCHEDULE, ...URGENT_NON_TRANSFER_FILING };
    await createTicketDurable(urgent);
    expect(h.createTicket.mock.calls[0][0]).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
  });

  it('a Spanish records request stays in Medical Records (R-008)', async () => {
    noteCallLanguage(SID, 'es');
    await createTicketDurable({ ...HVA_RESCHEDULE, departmentId: 16, requestTypeId: 58, requestReasonId: 280 });
    expect(h.createTicket.mock.calls[0][0]).toMatchObject({ departmentId: 16 });
  });
});

describe('submitSimplifiedTicket (the after-hours line)', () => {
  const SUBMIT = {
    patientFullName: 'Test Sample', patientDOB: '1950-01-01', reasonForCalling: 'Quiere una cita nueva.',
    preferredContactMethod: 'phone' as const, patientPhone: '5555550100', callSid: SID, agentUsed: 'no-ivr',
  };

  it("a Spanish caller's appointment on the HVA scheduling route goes to OCS with the type-57 hint", async () => {
    noteCallLanguage(SID, 'es');
    await SyncAgentService.submitSimplifiedTicket({
      ...SUBMIT, departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 146, suggestedRequestReason: 'New Appointment Request',
    });
    expect(h.submitTicket.mock.calls[0][0]).toMatchObject({
      departmentId: 15, suggestedRequestTypeId: 57, suggestedRequestReasonId: 299,
    });
  });

  it('English, and a Spanish post-op urgent, file as before', async () => {
    await SyncAgentService.submitSimplifiedTicket({ ...SUBMIT, departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 146 });
    expect(h.submitTicket.mock.calls[0][0]).toMatchObject({ departmentId: 9, suggestedRequestTypeId: 32 });
    noteCallLanguage(SID, 'es');
    await SyncAgentService.submitSimplifiedTicket({
      ...SUBMIT, departmentId: 8, priority: 'urgent', suggestedRequestTypeId: 34, suggestedRequestReasonId: 159, suggestedUrgent: true,
    });
    expect(h.submitTicket.mock.calls[1][0]).toMatchObject({ departmentId: 8, priority: 'urgent' });
  });
});
