import { beforeEach, expect, it, vi } from 'vitest';
import { TicketingApiClient } from './ticketingApiClient';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from '../../src/tools/verifiedIdentity';
import fixture from '../../src/services/__fixtures__/va-95061-next-appointment.json';

const sid = 'CA' + 'e'.repeat(32);
beforeEach(() => {
  resetVerifiedIdentities();
  // The real call's date, so "upcoming" means what it meant on that call.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-08T16:59:00Z'));
});

function hold() {
  rememberVerifiedIdentity(sid, { firstName: 'Alex', lastName: 'Synthetic', dateOfBirth: '1970-01-02', certain: true,
    personId: '00000000-0000-4000-8000-000000000002', nextAppointment: fixture.validatedRecordNextAppointment });
}
function client() {
  const api = new TicketingApiClient();
  vi.spyOn(api as any, 'warmUpIfStale').mockResolvedValue(true);
  const send = vi.spyOn(api as any, 'makeRequest').mockResolvedValue({ success: false, error: 'controlled failure' });
  return { api, send };
}

it('VA-95061 (real, redacted): create-ticket no longer files "next appointment is March 2" when the record says Jan 4', async () => {
  hold();
  const { api, send } = client();
  await api.createTicket({ departmentId: 9, requestTypeId: 32, requestReasonId: 1, patientFirstName: 'Alex', patientLastName: 'Synthetic',
    patientPhone: '5555550100', description: fixture.filedDescription, callData: { callSid: sid } });
  const sent = String((send.mock.calls[0][2] as { description: string }).description);
  expect(sent).not.toMatch(/next appointment is March 2/i);
  expect(sent).toMatch(/Next appointment on record: January 4, 2027/);
});

it('the simplified endpoint checks reasonForCalling the same way', async () => {
  hold();
  const { api, send } = client();
  await api.submitTicket({ patientFullName: 'Alex Synthetic', patientDOB: '1970-01-02',
    reasonForCalling: 'Her next appointment is March 2, 2027. Wants a text reminder.', preferredContactMethod: 'phone', callData: { callSid: sid } });
  const sent = String((send.mock.calls[0][2] as { reasonForCalling: string }).reasonForCalling);
  expect(sent).toMatch(/^Her upcoming appointment is March 2, 2027\. Wants a text reminder\. Next appointment on record: January 4, 2027/);
});

it('no validated record: the description is sent exactly as written', async () => {
  const { api, send } = client();
  const description = 'Her next appointment is March 2, 2027.';
  await api.createTicket({ departmentId: 9, requestTypeId: 32, requestReasonId: 1, patientFirstName: 'Alex', patientLastName: 'Synthetic',
    patientPhone: '5555550100', description, callData: { callSid: sid } });
  expect((send.mock.calls[0][2] as { description: string }).description).toBe(description);
});
