/**
 * #577, Wayne 2026-12-10: a number the caller rejected is never filed. Codez
 * (Dec 10): /create-ticket stores "not provided" as null, but /submit-ticket
 * treats the string as a filled-in contact and then saves callData.callerPhone,
 * which is the caller ID the caller declined. Every /submit-ticket POST (the
 * after-hours line, its teardown floor, the answering service, the urgent
 * ring-out record) goes through `submitTicket`, so the guard is there.
 * Synthetic numbers only.
 */
import { beforeEach, expect, it, vi } from 'vitest';
import { TicketingApiClient } from './ticketingApiClient';
import { noteSpokenCallback, resetSpokenCallbacks } from '../../src/tools/spokenCallback';

const sid = 'CA' + 'e'.repeat(32);
const CALLER_ID = '+19095550100';
const DECLINED = ['AGENT: Is the number you are calling from, ending in 0100, the best one to reach you?', 'CALLER: No.'];

beforeEach(() => resetSpokenCallbacks());

async function sentFor(patientPhone: string | undefined, transcript?: string) {
  const api = new TicketingApiClient();
  vi.spyOn(api as any, 'warmUpIfStale').mockResolvedValue(true);
  const send = vi.spyOn(api as any, 'makeRequest').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN', ticketId: 1 });
  await api.submitTicket({
    patientFullName: 'Alex Synthetic', patientDOB: '1970-01-02', reasonForCalling: 'Synthetic after-hours request',
    preferredContactMethod: 'phone', ...(patientPhone ? { patientPhone } : {}),
    callData: { callSid: sid, callerPhone: CALLER_ID, ...(transcript ? { transcript } : {}) },
  });
  return send.mock.calls[0][2] as { patientPhone?: string; callData?: { callerPhone?: string; transcript?: string } };
}
const digitsOf = (p?: { patientPhone?: string; callData?: { callerPhone?: string } }) =>
  [p?.patientPhone, p?.callData?.callerPhone].map((x) => (x ?? '').replace(/\D/g, '')).join('|');

it('the declined caller ID is sent as neither patientPhone nor callData.callerPhone, and the ticket still posts', async () => {
  noteSpokenCallback(sid, DECLINED);
  const p = await sentFor(CALLER_ID);
  expect(digitsOf(p)).not.toContain('5550100');
  expect(p.patientPhone, 'non-empty, so /submit-ticket does not refuse it for a missing phone').toBe('not provided');
  expect(String(p.callData?.transcript)).toContain('staff need to get a good callback number');
});

it('"not provided" with a declined caller ID beside it: the caller ID is stripped', async () => {
  noteSpokenCallback(sid, DECLINED);
  const p = await sentFor('not provided', 'AGENT: hello');
  expect(digitsOf(p)).not.toContain('5550100');
  expect(String(p.callData?.transcript)).toMatch(/^AGENT: hello/);
});

it('control: a caller ID nobody declined goes as before', async () => {
  const p = await sentFor(CALLER_ID);
  expect(p.patientPhone).toBe(CALLER_ID);
  expect(p.callData?.callerPhone).toBe(CALLER_ID);
});

it('/create-ticket: a declined patientPhone is never sent either', async () => {
  noteSpokenCallback(sid, DECLINED);
  const api = new TicketingApiClient();
  vi.spyOn(api as any, 'warmUpIfStale').mockResolvedValue(true);
  const send = vi.spyOn(api as any, 'makeRequest').mockResolvedValue({ success: false, error: 'controlled' });
  await api.createTicket({ departmentId: 3, requestTypeId: 1, requestReasonId: 1, patientFirstName: 'Alex', patientLastName: 'Synthetic',
    patientPhone: CALLER_ID, description: 'Synthetic request', callData: { callSid: sid, callerPhone: CALLER_ID } });
  expect((send.mock.calls[0][2] as { patientPhone: string }).patientPhone).toBe('not provided');
});
