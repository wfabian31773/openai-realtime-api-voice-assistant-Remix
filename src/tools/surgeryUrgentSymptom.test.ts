/**
 * ai-bridge #124 (VA-94247): two days after an injection a caller said their
 * eyes were too irritated to open, and this line filed a routine ticket that
 * sat about two hours. The line cannot transfer, so an urgent symptom files
 * to After Hours, department 8, type 34, reason 159, priority urgent (Wayne
 * 2026-12-06). Redness alone and over-time worsening stay routine; a vision
 * change of unclear timing is asked about once. Synthetic wording; no PHI.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { queueTicketOutboxMock } from '../testUtils/queueTicketOutbox';
import { TicketOutboxService, type CreateTicketOutboxPayload } from '../services/ticketOutboxService';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

import { runTool } from './registry';
import './sharedPatientTools';
import './surgeryTools';
import { resetGateAttempts } from './gateAttempts';

const SID = 'CA00000000000000000000000000500001';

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

beforeEach(async () => {
  vi.restoreAllMocks();
  const fixture = queueTicketOutboxMock().TicketOutboxService;
  vi.spyOn(TicketOutboxService, 'writeToOutbox').mockImplementation(async (payload) =>
    fixture.writeToOutbox(payload as CreateTicketOutboxPayload));
  vi.spyOn(TicketOutboxService, 'attemptSend').mockImplementation(fixture.attemptSend);
  vi.spyOn(await client(), 'lookupProviderAndLocation').mockResolvedValue({
    success: true, outcome: 'matched', providerId: 77, locationId: 5, locationMatches: [],
  } as never);
  resetGateAttempts();
});

async function filed(text: string, extra: Record<string, unknown> = {}) {
  const create = vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN-1' } as never);
  const res = await runTool('file_surgery_ticket', { ...intake(text), surgeon: 'Dr Synthetic', ...extra });
  return { create, res: res as Record<string, unknown> };
}

describe('an urgent symptom files to After Hours, urgent', () => {
  it("VA-94247's shape: too irritated to open, two days after an injection", async () => {
    const text = 'two days after the injection my eyes are too irritated to open';
    const { create, res } = await filed(text);
    const p = create.mock.calls[0][0];
    expect(p).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    // Identity and callback carried exactly as on any filing (Rule Zero).
    expect(p).toMatchObject({
      patientFirstName: 'Synthia', patientLastName: 'Example', patientPhone: '5555550142',
      patientBirthMonth: '01', patientBirthDay: '02', patientBirthYear: '1950',
    });
    // The description is a patient-facing SMS body: not annotated.
    expect(p.description).toBe(text);
    // Department 8 routes by neither surgeon nor office.
    expect(p.providerId).toBeUndefined();
    expect(p.routingAskExhausted).toBeUndefined();
    expect(res).toMatchObject({ success: true, ticket_number: 'VA-SYN-1', request_reason_id: 159, priority: 'urgent' });
    expect(String(res.message)).not.toMatch(/911|on-call|emergency/i);
  });

  it('a scheduling word beside it does not send it to the HVA Hub', async () => {
    const { create } = await filed('my vision suddenly dropped after surgery, I also need to reschedule my appointment');
    expect(create.mock.calls[0][0]).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
  });
});

describe('the SIP core keys caller speech by the OpenAI call id', () => {
  it('a caller heard under call_id, not the SID, still files urgent; call_id never rides the payload', async () => {
    const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
    const callId = 'rtc_0000aaaa1111bbbb2222cccc3333surg';
    recordCallerSpeech(callId, 'since the injection my eyes are too irritated to open');
    try {
      const { create } = await filed('question about my follow-up visit', { call_id: callId });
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
    ['redness only', 'my eye has been red since the surgery, no pain, no vision change'],
    ['gradual', 'my vision has been getting worse over the last few months, I want to talk about cataract surgery'],
  ])('%s files to Surgery as before', async (_label, text) => {
    const { create } = await filed(text);
    const p = create.mock.calls[0][0];
    expect(p.departmentId).toBe(2);
    expect(p.priority).not.toBe('urgent');
    expect(p.requestTypeId).not.toBe(34);
    expect(p.providerId).toBe(77);
  });
});

describe('unclear timing is asked once', () => {
  it('first attempt asks sudden or gradual and files nothing; the second files', async () => {
    const create = vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN-2' } as never);
    const args = { ...intake('my vision is worse in that eye'), surgeon: 'Dr Synthetic' };
    const first = await runTool('file_surgery_ticket', args);
    expect(first).toMatchObject({ success: false, missingFields: ['symptom_onset'], message: 'Did that come on suddenly, or gradually over time?' });
    expect(create).not.toHaveBeenCalled();
    const second = await runTool('file_surgery_ticket', args);
    expect(second).toMatchObject({ success: true, ticket_number: 'VA-SYN-2' });
    expect(create.mock.calls[0][0].departmentId).toBe(2);
  });

  it('a sudden answer on the second attempt files urgent', async () => {
    const create = vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN-3' } as never);
    await runTool('file_surgery_ticket', { ...intake('my vision is worse in that eye'), surgeon: 'Dr Synthetic' });
    await runTool('file_surgery_ticket', { ...intake('my vision is worse in that eye, it came on suddenly'), surgeon: 'Dr Synthetic' });
    expect(create.mock.calls[0][0]).toMatchObject({ departmentId: 8, requestReasonId: 159, priority: 'urgent' });
  });
});

describe('the durable path keeps the urgent filing', () => {
  it('the outbox row holds the triple and the priority the worker re-sends verbatim', async () => {
    const write = vi.mocked(TicketOutboxService.writeToOutbox);
    await filed('my eye is swollen shut since the surgery');
    const row = write.mock.calls[0][0] as CreateTicketOutboxPayload;
    expect(row.params).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    // No routing exit on department 8: a replay refusal cannot rewrite it.
    expect(row.refusalFallback?.routingExit).toBeUndefined();
  });
});
