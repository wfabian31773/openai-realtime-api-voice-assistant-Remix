/**
 * v320 (Wayne, 2026-12-11): THE CALLER'S LANGUAGE DOES NOT PICK THE DEPARTMENT.
 *
 * Staff decide OCS placement. A Spanish caller's ticket goes where an English
 * caller's would for the same need (scheduling and reschedules: HVA Hub, type
 * 32, rule R-005), and the caller is told the team it went to. Before this the
 * shared filing point (v297 `spanishSchedulingToOcs`, R-028 / R-030 / R-038)
 * moved a Spanish appointment, consult, cancel or confirm to the OCS Hub (15 /
 * type 57 / reason 299). Every case below is red on main for that reason.
 *
 * Real tools and the real filing point run; only the outbox, the ticketing
 * client and the schedule lookup are stand-ins. Words are synthetic, in the
 * shape of the ask (reason ids as filed). The corpus ids are real filings the
 * OCS move took (VA-numbers only).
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
  lookup: vi.fn(),
}));

vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: {
    createTicket: h.createTicket,
    submitTicket: h.submitTicket,
    lookupProviderAndLocation: async () => ({ success: true, locationId: 31, providerId: 77 }),
  },
  lookupWasUnavailable: () => false,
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
vi.mock('./ticketFieldSanitizers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ticketFieldSanitizers')>();
  return { ...actual, resolveTicketLookupFields: h.resolveTicketLookupFields, sanitizeTicketLookupFields: vi.fn((x: unknown) => x) };
});
vi.mock('./scheduleLookupService', () => ({ scheduleLookupService: { lookupPatient: h.lookup } }));
vi.mock('./consoleDirectory', () => ({
  isDirectoryConfigured: () => false,
  lookupLocation: async (name: string) => ({ canonical: name, fileAs: name, facilityKind: 'clinic' }),
}));

const { createTicketDurable } = await import('./durableTicketFiling');
const { SyncAgentService } = await import('./syncAgentService');
const { noteCallLanguage, resetCallLanguagesForTests } = await import('./callLanguage');
const { URGENT_NON_TRANSFER_FILING } = await import('../config/urgentSymptomList');
const { runTool } = await import('../tools/registry');
await import('../tools/sharedPatientTools');
await import('../tools/techTools');
await import('../tools/surgeryTools');
await import('../tools/opticalTools');
await import('../tools/medicalRecordsTools');
const { resetGateAttempts } = await import('../tools/gateAttempts');
const { resetVerifiedIdentities } = await import('../tools/verifiedIdentity');
const { resetSpokenDobs } = await import('../tools/spokenDob');
const { resetStatedNames } = await import('../tools/statedName');

const SID = 'CA' + 'a'.repeat(31) + '1';

beforeEach(() => {
  vi.resetAllMocks();
  resetCallLanguagesForTests();
  resetVerifiedIdentities(); resetGateAttempts(); resetSpokenDobs(); resetStatedNames();
  h.createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-1' });
  h.submitTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-2' });
  h.writeToOutbox.mockResolvedValue({ outboxId: 'o1', alreadyExists: false, status: 'pending' });
  h.attemptSend.mockResolvedValue({ success: true, ticketNumber: 'VA-3' });
  h.claimTicketCreation.mockResolvedValue({ claimed: true });
  h.releaseTicketCreationLock.mockResolvedValue(undefined);
  h.getCallLogBySid.mockResolvedValue(undefined);
  h.resolveTicketLookupFields.mockResolvedValue({});
  h.lookup.mockResolvedValue({ patientFound: false });
});

const HVA = (reason: number) => ({
  departmentId: 9, requestTypeId: 32, requestReasonId: reason,
  patientFirstName: 'Test', patientLastName: 'Sample', patientPhone: '5555550100',
  description: 'Scheduling request - taken on another line and routed here.',
  priority: 'medium' as const, callData: { callSid: SID, agentUsed: 'optical' },
});

/** What the filing point sent to the app, for a call in `lang`. */
async function posted(lang: 'es' | 'en', params: Record<string, unknown>) {
  h.createTicket.mockClear();
  resetCallLanguagesForTests();
  noteCallLanguage(SID, lang);
  await createTicketDurable(params as never);
  return h.createTicket.mock.calls[0][0] as Record<string, any>;
}

describe('the shared filing point: a Spanish call files exactly like an English one', () => {
  it.each([
    [146, 'new appointment'],
    [147, 'reschedule'],
    [150, 'availability'],
    [151, 'same-day'],
    [152, 'consult / specialist referral (was R-038)'],
    [148, 'cancel (was R-030)'],
    [149, 'confirm (was R-030)'],
  ])('HVA 9/32 reason %i (%s): Spanish posts what English posts, not OCS 15/57/299', async (reason) => {
    const es = await posted('es', HVA(reason));
    const en = await posted('en', HVA(reason));
    expect(es).toEqual(en);
    expect(es).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: reason });
  });

  it('the outbox row (what a replay sends) carries the HVA Hub too', async () => {
    noteCallLanguage(SID, 'es');
    await createTicketDurable({ ...HVA(147), idempotencyKey: `call-${SID}` } as never);
    const stored = h.writeToOutbox.mock.calls[0][0];
    expect(stored.params ?? stored).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 147 });
    expect(JSON.stringify(stored)).not.toContain('"departmentId":15');
  });

  it('a Spanish surgery request with no surgeon refiles as an HVA appointment request, as English does', async () => {
    const noSurgeon = { ...HVA(146), departmentId: 2, requestTypeId: undefined, requestReasonId: undefined, routingAskExhausted: true };
    const es = await posted('es', noSurgeon);
    const en = await posted('en', noSurgeon);
    expect(es.departmentId).not.toBe(15);
    expect(es).toEqual(en);
  });

  it('urgent still files After Hours 8/34/159 (unchanged)', async () => {
    const es = await posted('es', { ...HVA(146), ...URGENT_NON_TRANSFER_FILING });
    expect(es).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
  });

  it('records stays in Medical Records 16 (unchanged)', async () => {
    const es = await posted('es', { ...HVA(146), departmentId: 16, requestTypeId: 58, requestReasonId: 280 });
    expect(es).toMatchObject({ departmentId: 16 });
  });
});

describe('submitSimplifiedTicket (the after-hours line)', () => {
  const SUBMIT = {
    patientFullName: 'Test Sample', patientDOB: '1950-01-01', reasonForCalling: 'Quiere una cita nueva.',
    preferredContactMethod: 'phone' as const, patientPhone: '5555550100', callSid: SID, agentUsed: 'no-ivr',
  };

  it("a Spanish caller's appointment on the HVA route stays HVA 9 / type 32, like English", async () => {
    noteCallLanguage(SID, 'es');
    await SyncAgentService.submitSimplifiedTicket({
      ...SUBMIT, departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 146, suggestedRequestReason: 'New Appointment Request',
    });
    expect(h.submitTicket.mock.calls[0][0]).toMatchObject({ departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 146 });
  });

  it('a Spanish urgent post-op stays After Hours', async () => {
    noteCallLanguage(SID, 'es');
    await SyncAgentService.submitSimplifiedTicket({
      ...SUBMIT, departmentId: 8, priority: 'urgent', suggestedRequestTypeId: 34, suggestedRequestReasonId: 159, suggestedUrgent: true,
    });
    expect(h.submitTicket.mock.calls[0][0]).toMatchObject({ departmentId: 8, priority: 'urgent' });
  });
});

/**
 * RESCUED: 29 real calls the OCS move took, 2026-12-09 to 2026-12-10 (ticket,
 * line tool, reason as filed). Each is run as a Spanish call through the real
 * tool and the real filing point; it posts HVA 9/32 and the caller is told the
 * HVA Hub, the same as the English run of the same words.
 */
const WORDS: Record<string, string> = {
  '146': 'Caller wants to make an appointment for an eye exam.',
  '147': 'Caller wants to reschedule her appointment to another day.',
  '151': 'Caller wants to schedule a follow-up appointment.',
  '152': 'Caller would like to schedule an appointment with a glaucoma specialist.',
};
type Row = [ticket: string, tool: string, reason: string];
const CORPUS: Row[] = [
  ['VA-95507', 'file_optical_ticket', '146'], ['VA-95509', 'file_surgery_ticket', '146'],
  ['VA-95516', 'file_optical_ticket', '146'], ['VA-94568', 'file_optical_ticket', '146'],
  ['VA-95610', 'file_optical_ticket', '146'], ['VA-95619', 'file_optical_ticket', '146'],
  ['VA-95646', 'file_optical_ticket', '146'], ['VA-95699', 'file_optical_ticket', '146'],
  ['VA-95704', 'file_optical_ticket', '146'], ['VA-95781', 'file_optical_ticket', '147'],
  ['VA-95810', 'file_optical_ticket', '146'], ['VA-95814', 'file_optical_ticket', '146'],
  ['VA-95830', 'file_optical_ticket', '147'], ['VA-95839', 'file_optical_ticket', '147'],
  ['VA-95897', 'file_optical_ticket', '146'], ['VA-95896', 'file_optical_ticket', '151'],
  ['VA-95900', 'file_optical_ticket', '146'], ['VA-95921', 'file_tech_ticket', '152'],
  ['VA-95946', 'file_optical_ticket', '146'], ['VA-95954', 'file_optical_ticket', '146'],
  ['VA-95971', 'file_optical_ticket', '146'], ['VA-95989', 'file_optical_ticket', '147'],
  ['VA-96005', 'file_surgery_ticket', '146'], ['VA-96036', 'file_optical_ticket', '146'],
  ['VA-96056', 'file_optical_ticket', '147'], ['VA-96067', 'file_optical_ticket', '146'],
  ['VA-96085', 'file_optical_ticket', '146'], ['VA-96117', 'file_optical_ticket', '146'],
  ['VA-96144', 'file_optical_ticket', '146'],
];

function toolArgs(sid: string, reason: string) {
  return {
    call_sid: sid, first_name: 'Test', last_name: 'Sample', date_of_birth: '01/02/1960',
    callback_number: '5555550100', request_description: WORDS[reason],
    // v336: a Hub booking with no office asks for one first; the office is not what this pins.
    location: 'Synthetic Clinic',
  };
}

describe('RESCUED: a Spanish caller of the line tools files HVA and is told the HVA Hub', () => {
  CORPUS.forEach(([ticket, tool, reason], i) => {
    it(`${ticket} (${tool})`, async () => {
      const sid = 'CA' + String(i).padStart(2, '0').repeat(16);
      const run = async (lang: 'es' | 'en') => {
        h.createTicket.mockClear(); h.writeToOutbox.mockClear();
        resetCallLanguagesForTests(); resetVerifiedIdentities(); resetGateAttempts(); resetSpokenDobs(); resetStatedNames();
        noteCallLanguage(sid, lang);
        const out = (await runTool(tool, toolArgs(sid, reason))) as Record<string, any>;
        const sent = (h.createTicket.mock.calls[0]?.[0] ?? h.writeToOutbox.mock.calls[0]?.[0]) as Record<string, any>;
        const params = sent?.params ?? sent;
        return { out, dept: params?.departmentId, type: params?.requestTypeId };
      };
      const es = await run('es');
      const en = await run('en');
      expect(es.out.success).toBe(true);
      expect(es.dept).not.toBe(15);
      expect(es.dept).toBe(en.dept);
      expect(es.type).toBe(en.type);
      expect(es.out.routed_to).toBe(en.out.routed_to);
      expect(String(es.out.message)).not.toContain('OCS');
      if (es.dept === 9) {
        expect(es.type).toBe(32);
        expect(es.out.routed_to).toBe('HVA Hub');
        expect(String(es.out.message)).toContain('HVA Hub');
      }
    });
  });
});
