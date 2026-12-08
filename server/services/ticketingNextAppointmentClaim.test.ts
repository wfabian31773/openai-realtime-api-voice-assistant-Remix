import { beforeEach, expect, it, vi } from 'vitest';
import { TicketingApiClient } from './ticketingApiClient';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from '../../src/tools/verifiedIdentity';
import fixture from '../../src/services/__fixtures__/va-95061-next-appointment.json';

// Optical routing can drop the validated next appointment from the payload
// (surgery-centre or office-less visit). Modelled here so the test does not
// depend on the office directory.
let dropNextInRouting = false;
vi.mock('../../src/tools/acceptableLocation', async (orig) => {
  const real = await orig<typeof import('../../src/tools/acceptableLocation')>();
  return { ...real, filterTicketRouting: async (p: any, fill?: boolean) => {
    const out = await real.filterTicketRouting(p, fill);
    return dropNextInRouting && out.validatedPatient
      ? { ...out, validatedPatient: { ...out.validatedPatient, nextAppointment: undefined } } : out;
  } };
});

const sid = 'CA' + 'e'.repeat(32);
beforeEach(() => {
  dropNextInRouting = false;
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

it('the check uses the record next appointment even when routing filters drop it from the payload', async () => {
  dropNextInRouting = true;
  hold();
  const { api, send } = client();
  await api.createTicket({ departmentId: 1, requestTypeId: 1, requestReasonId: 1, patientFirstName: 'Alex', patientLastName: 'Synthetic',
    patientPhone: '5555550100', description: 'Her next appointment is March 2, 2027.', callData: { callSid: sid } });
  const sent = send.mock.calls[0][2] as { description: string; validatedPatient?: { nextAppointment?: unknown } };
  expect(sent.validatedPatient?.nextAppointment).toBeUndefined(); // routing really dropped it
  expect(sent.description).toMatch(/Next appointment on record: January 4, 2027/);
  await api.submitTicket({ patientFullName: 'Alex Synthetic', patientDOB: '1970-01-02',
    reasonForCalling: 'Her next appointment is March 2, 2027.', preferredContactMethod: 'phone', callData: { callSid: sid } });
  expect(String((send.mock.calls[1][2] as { reasonForCalling: string }).reasonForCalling)).toMatch(/Next appointment on record: January 4, 2027/);
});

it('no validated record: the description is sent exactly as written', async () => {
  const { api, send } = client();
  const description = 'Her next appointment is March 2, 2027.';
  await api.createTicket({ departmentId: 9, requestTypeId: 32, requestReasonId: 1, patientFirstName: 'Alex', patientLastName: 'Synthetic',
    patientPhone: '5555550100', description, callData: { callSid: sid } });
  expect((send.mock.calls[0][2] as { description: string }).description).toBe(description);
});
