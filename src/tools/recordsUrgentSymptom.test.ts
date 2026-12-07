/**
 * ai-bridge #124: the records line cannot transfer, so an urgent symptom
 * files to After Hours, department 8, type 34, reason 159, priority urgent
 * (Wayne 2026-12-06), and the records gates (requester, form, destination)
 * stand down for it as they do for a redirect. A records REQUEST is never
 * judged urgent: records name eye conditions, and records requests never ring
 * (operator ruling 2026-11-09). Synthetic wording; no PHI.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runTool } from './registry';
import './sharedPatientTools';
import './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});

const SID = 'CA00000000000000000000000000500004';

const intake = (request_description: string, extra: Record<string, unknown> = {}) => ({
  first_name: 'Synthia',
  last_name: 'Example',
  date_of_birth: '01/02/1950',
  callback_number: '555-555-0142',
  request_description,
  call_sid: SID,
  ...extra,
});

/** What a patient's routine request also needs to get past the records gates. */
const PATIENT_RECORDS = {
  requester: 'the patient',
  form_channel: 'declined',
  delivery_method: 'unspecified',
  deliver_to: 'mail to the home address',
  date_range: 'the last year',
};

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

async function createSpy() {
  return vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN-1' } as never);
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetGateAttempts();
  resetVerifiedIdentities();
});

describe('an urgent symptom files to After Hours, urgent', () => {
  it('eyes swollen shut, with no requester asked', async () => {
    const create = await createSpy();
    const text = 'my eyes are swollen shut since the injection two days ago';
    const res = await runTool('file_records_ticket', intake(text));
    const p = create.mock.calls[0][0];
    expect(p).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    expect(p).toMatchObject({ patientFirstName: 'Synthia', patientLastName: 'Example', patientPhone: '5555550142', patientBirthYear: '1950' });
    // Not annotated, and no records-case fields on a ticket that left Medical Records.
    expect(p.description).toBe(text);
    expect(p.requestPathway).toBeUndefined();
    expect(p.formChannel).toBeUndefined();
    expect(res).toMatchObject({ success: true, request_reason_id: 159 });
    expect(String((res as { message?: string }).message)).toBe(
      'Filed as VA-SYN-1. Read the ticket number back to the caller. Do not promise a date or say the records have been sent.',
    );
  });
});

describe('the SIP core keys caller speech by the OpenAI call id', () => {
  it('a caller heard under call_id, not the SID, still files urgent', async () => {
    const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
    const callId = 'rtc_0000aaaa1111bbbb2222cccc3333recd';
    recordCallerSpeech(callId, 'my eyes are swollen shut since the injection two days ago');
    try {
      const create = await createSpy();
      await runTool('file_records_ticket', intake('caller has a question for the office', { call_id: callId }));
      const p = create.mock.calls[0][0];
      expect(p).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
      expect(JSON.stringify(p)).not.toContain(callId);
    } finally {
      releaseCallerSpeech(callId);
    }
  });
});

describe('routine stays in Medical Records', () => {
  it.each([
    ['redness only', 'I need a copy of my medical records, my eye is red'],
    ['gradual', 'I need a copy of my medical records, my vision has been getting worse over the years'],
    ['a records request naming an eye condition', 'requesting my records for my retinal detachment repair'],
  ])('%s', async (_label, text) => {
    const create = await createSpy();
    await runTool('file_records_ticket', intake(text, PATIENT_RECORDS));
    const p = create.mock.calls[0][0];
    expect(p.departmentId).toBe(16);
    expect(p.priority).not.toBe('urgent');
  });
});

describe('unclear timing is asked once', () => {
  it('first attempt asks, second files', async () => {
    const create = await createSpy();
    const args = intake('my vision is worse and I do not know who to talk to', PATIENT_RECORDS);
    expect(await runTool('file_records_ticket', args)).toMatchObject({ success: false, missingFields: ['symptom_onset'] });
    expect(create).not.toHaveBeenCalled();
    await runTool('file_records_ticket', args);
    expect(create).toHaveBeenCalled();
    expect(create.mock.calls[0][0].departmentId).not.toBe(8);
  });
});
