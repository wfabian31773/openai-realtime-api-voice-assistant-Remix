/**
 * ai-bridge #124: the tech line cannot transfer, so an urgent symptom files to
 * After Hours, department 8, type 34, reason 159, priority urgent (Wayne
 * 2026-12-06). Redness alone and over-time worsening stay routine refills.
 * Synthetic wording; no PHI.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { queueTicketOutboxMock } from '../testUtils/queueTicketOutbox';
import { TicketOutboxService, type CreateTicketOutboxPayload } from '../services/ticketOutboxService';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';
import { resetGateAttempts } from './gateAttempts';

const SID = 'CA00000000000000000000000000500003';

const intake = (request_description: string) => ({
  first_name: 'Synthia',
  last_name: 'Example',
  date_of_birth: '01/02/1950',
  callback_number: '555-555-0142',
  request_description,
  call_sid: SID,
});

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

beforeEach(() => {
  vi.restoreAllMocks();
  const fixture = queueTicketOutboxMock().TicketOutboxService;
  vi.spyOn(TicketOutboxService, 'writeToOutbox').mockImplementation(async (payload) =>
    fixture.writeToOutbox(payload as CreateTicketOutboxPayload));
  vi.spyOn(TicketOutboxService, 'attemptSend').mockImplementation(fixture.attemptSend);
  resetGateAttempts();
});

async function createSpy() {
  return vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN-1' } as never);
}

describe('an urgent symptom files to After Hours, urgent', () => {
  it('new pain and discharge after a laser', async () => {
    const create = await createSpy();
    const text = 'after my laser yesterday I have new pain and discharge, and I need my drops refilled';
    const res = await runTool('file_tech_ticket', intake(text));
    const p = create.mock.calls[0][0];
    expect(p).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    expect(p).toMatchObject({ patientFirstName: 'Synthia', patientLastName: 'Example', patientPhone: '5555550142', patientBirthYear: '1950' });
    expect(p.description).toBe(text);
    expect(res).toMatchObject({ success: true, request_reason_id: 159 });
  });
});

describe('the SIP core keys caller speech by the OpenAI call id', () => {
  it('a caller heard under call_id, not the SID, still files urgent', async () => {
    const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
    const callId = 'rtc_0000aaaa1111bbbb2222cccc3333tech';
    recordCallerSpeech(callId, 'something hit me in the eye and now it is swollen shut');
    try {
      const create = await createSpy();
      await runTool('file_tech_ticket', { ...intake('I need my drops refilled'), call_id: callId });
      const p = create.mock.calls[0][0];
      expect(p).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
      expect(JSON.stringify(p)).not.toContain(callId);
    } finally {
      releaseCallerSpeech(callId);
    }
  });
});

describe('routine stays routine', () => {
  it.each([
    ['redness only', 'I need a refill of my eye drops, my eye is red'],
    ['gradual', 'my vision has been getting worse over the months, I need a refill of my drops'],
  ])('%s files to Clinical Tech as before', async (_label, text) => {
    const create = await createSpy();
    await runTool('file_tech_ticket', intake(text));
    const p = create.mock.calls[0][0];
    expect(p.departmentId).toBe(3);
    expect(p.priority).not.toBe('urgent');
    expect(p.requestTypeId).not.toBe(34);
  });
});

describe('unclear timing is asked once', () => {
  it('first attempt asks, second files', async () => {
    const create = await createSpy();
    const args = intake('my vision is worse since I started the new drops');
    expect(await runTool('file_tech_ticket', args)).toMatchObject({ success: false, missingFields: ['symptom_onset'] });
    expect(create).not.toHaveBeenCalled();
    expect(await runTool('file_tech_ticket', args)).toMatchObject({ success: true });
    expect(create.mock.calls[0][0].departmentId).toBe(3);
  });
});
