/**
 * A SURGERY TICKET NEEDS A SURGEON TIE - Wayne, 2026-12-07.
 *
 *   Rule 1: not enough to complete the ticket -> do not file it.
 *   Rule 2: no cataract-consult surgeon and no past-surgery surgeon -> it is not
 *           Surgery. File by the other need (HVA Hub, type 32) or not at all.
 *
 * The bug (2026-12-08, 8 replayed calls, see surgeryNoSurgeonReplay.test.ts):
 * the ticketing app refused these as department 2 for want of a surgeon, and
 * this tool answered the refusal by sending `routingAskExhausted` so the app
 * took them UNASSIGNED into Surgery. These tests drive the real tool against a
 * stand-in for the app that refuses exactly as the app does.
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

const SID = 'CAa1b2c3d4e5f60718293a4b5c6d7e8f90';

const BASE = {
  first_name: 'Alex',
  last_name: 'Synthetic',
  date_of_birth: '01/02/1970',
  location: 'Synthetic Clinic',
  callback_number: '909-555-0147',
  call_sid: SID,
};

const SURGEON_REFUSAL = {
  success: false,
  statusCode: 400,
  error: 'Missing required information: surgeon. Surgery tickets are assigned by surgeon.',
} as never;

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

/** The app's routing gate for department 2: no providerId and no exit flag -> refused. */
async function appThatGatesSurgery() {
  const api = await client();
  const sent: Array<Record<string, any>> = [];
  vi.spyOn(api, 'createTicket').mockImplementation((async (p: any) => {
    sent.push(p);
    if (p.departmentId === 2 && !p.providerId && !p.routingAskExhausted) return SURGEON_REFUSAL;
    return { success: true, ticketNumber: `VA-T-${sent.length}` };
  }) as never);
  return sent;
}

/** What the record holds about who operated on / consulted this patient. */
async function recordHolds(rec: { physician?: string; clinician?: string }) {
  const sched = await import('../services/scheduleLookupService');
  vi.spyOn(sched.scheduleLookupService, 'lookupByNameAndDOB').mockResolvedValue({
    patientFound: true,
    identity: { unique: true },
    lastPhysicianSeen: rec.physician,
    lastProviderSeen: rec.clinician,
    upcomingAppointments: [],
    pastAppointments: [],
    totalAppointmentsFound: 1,
  } as never);
  const api = await client();
  vi.spyOn(api, 'lookupProviderAndLocation').mockImplementation((async (input: any) =>
    ({ success: true, outcome: 'matched', ...(input.providerName ? { providerId: 106 } : { locationId: 11 }) })) as never);
}

async function nobodyOnTheRecord() {
  const sched = await import('../services/scheduleLookupService');
  vi.spyOn(sched.scheduleLookupService, 'lookupByNameAndDOB').mockResolvedValue({
    patientFound: false, identity: { unique: false }, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0,
  } as never);
  const api = await client();
  vi.spyOn(api, 'lookupProviderAndLocation').mockResolvedValue({
    success: true, outcome: 'no_match', locationMatches: [], locationId: 11,
  } as never);
}

beforeEach(() => {
  vi.restoreAllMocks();
  const fixture = queueTicketOutboxMock().TicketOutboxService;
  vi.spyOn(TicketOutboxService, 'writeToOutbox').mockImplementation(async (payload) =>
    fixture.writeToOutbox(payload as CreateTicketOutboxPayload));
  vi.spyOn(TicketOutboxService, 'attemptSend').mockImplementation(fixture.attemptSend);
  resetGateAttempts();
});

const NEW_PATIENT_EN = 'Referred by my eye doctor for cataract surgery, no surgery date yet, wants the next available appointment';
const NEW_PATIENT_ES = 'Necesito una cita para la cirugia de cataratas, me la recomendo mi doctor, todavia no tengo fecha';

describe('no surgeon: the first attempt is still the ask, the second is the appointment request', () => {
  it("English: the app's refusal asks for the surgeon, then the ticket files as an HVA appointment request", async () => {
    await nobodyOnTheRecord();
    const sent = await appThatGatesSurgery();

    const first = (await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_EN })) as any;
    expect(first.missingFields).toEqual(['surgeon']);
    expect(sent[0].departmentId).toBe(2);

    const second = (await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_EN })) as any;
    expect(second.success).toBe(true);
    const filed = sent[1];
    expect(filed.departmentId).toBe(9);
    expect(filed.requestTypeId).toBe(32);
    expect([146, 152]).toContain(filed.requestReasonId);
    // Nothing Surgery-only travels with it.
    expect(filed.providerId).toBeUndefined();
    expect(filed.lastProviderSeen).toBeUndefined();
    expect(filed.routingAskExhausted).toBeUndefined();
    // Staff are told why, in the staff-only field, never in the SMS body.
    expect(filed.callData.transcript).toMatch(/NO SURGEON/);
    expect(filed.description).not.toMatch(/NO SURGEON|unassigned|advisory/i);
    expect(second.routed_to).toBe('HVA Hub');
    expect(second.provider_id).toBeNull();
    // VA-95049: the model is told, in words, never to say a surgeon is not needed.
    expect(second.fix).toMatch(/NEVER tell the caller a surgeon is not needed/);
  });

  describe('the language rule wins (R-028 / R-038): a Spanish call files to the OCS Hub, type 57', () => {
    it('a call the agent switched to Spanish files to OCS Hub (15), type 57, no reason, nothing Surgery-only', async () => {
      const { noteCallLanguage, resetCallLanguagesForTests } = await import('../services/callLanguage');
      resetCallLanguagesForTests();
      noteCallLanguage(SID, 'es');
      await nobodyOnTheRecord();
      const sent = await appThatGatesSurgery();

      const first = (await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_ES })) as any;
      expect(first.missingFields).toEqual(['surgeon']);
      const second = (await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_ES })) as any;
      expect(second.success).toBe(true);
      const filed = sent[1];
      expect(filed.departmentId).toBe(15);
      expect(filed.requestTypeId).toBe(57);
      expect(filed.requestReasonId).toBeUndefined();
      expect(filed.providerId).toBeUndefined();
      expect(filed.routingAskExhausted).toBeUndefined();
      expect(filed.callData.transcript).toMatch(/NO SURGEON/);
      expect(second.routed_to).toBe('OCS Hub');
      expect(second.routed_department_id).toBe(15);
      expect(second.request_reason_id).toBeNull();
      resetCallLanguagesForTests();
    });

    it('a Spanish request with no language tag (never switched) is still read as Spanish', async () => {
      const { resetCallLanguagesForTests } = await import('../services/callLanguage');
      resetCallLanguagesForTests();
      await nobodyOnTheRecord();
      const sent = await appThatGatesSurgery();
      await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_ES });
      await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_ES });
      expect(sent[1].departmentId).toBe(15);
      expect(sent[1].requestTypeId).toBe(57);
    });

    it('an English call stays HVA even if the language tag is English', async () => {
      const { noteCallLanguage, resetCallLanguagesForTests } = await import('../services/callLanguage');
      resetCallLanguagesForTests();
      noteCallLanguage(SID, 'en');
      await nobodyOnTheRecord();
      const sent = await appThatGatesSurgery();
      await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_EN });
      await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_EN });
      expect(sent[1].departmentId).toBe(9);
      resetCallLanguagesForTests();
    });

    it('a Spanish call WITH a surgeon still files to Surgery', async () => {
      const { noteCallLanguage, resetCallLanguagesForTests } = await import('../services/callLanguage');
      resetCallLanguagesForTests();
      noteCallLanguage(SID, 'es');
      await recordHolds({ physician: 'Synthetic, Sam' });
      const sent = await appThatGatesSurgery();
      await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_ES });
      expect(sent[0].departmentId).toBe(2);
      expect(sent[0].providerId).toBe(106);
      resetCallLanguagesForTests();
    });
  });

  it('a visit the caller already holds keeps its own HVA reason (reschedule 147)', async () => {
    await nobodyOnTheRecord();
    const sent = await appThatGatesSurgery();
    const text = 'Caller wants to reschedule her appointment to an earlier date because her husband has a cataract';
    await runTool('file_surgery_ticket', { ...BASE, request_description: text });
    await runTool('file_surgery_ticket', { ...BASE, request_description: text });
    expect(sent[sent.length - 1].departmentId).toBe(9);
    expect(sent[sent.length - 1].requestTypeId).toBe(32);
    expect(sent[sent.length - 1].requestReasonId).toBe(147);
  });

  it('never sends the unassigned exit into Surgery for a call with no surgeon', async () => {
    await nobodyOnTheRecord();
    const sent = await appThatGatesSurgery();
    for (let i = 0; i < 3; i++) await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_EN });
    expect(sent.filter((p) => p.departmentId === 2 && p.routingAskExhausted)).toHaveLength(0);
  });
});

describe('a surgeon tie keeps the ticket in Surgery', () => {
  it('consult surgeon: the caller names a surgeon the roster resolves', async () => {
    await nobodyOnTheRecord();
    const api = await client();
    vi.spyOn(api, 'lookupProviderAndLocation').mockImplementation((async (input: any) =>
      ({ success: true, outcome: 'matched', ...(input.providerName ? { providerId: 31 } : { locationId: 11 }) })) as never);
    const sent = await appThatGatesSurgery();

    const res = (await runTool('file_surgery_ticket', {
      ...BASE, surgeon: 'Synthetic Surgeon', request_description: 'My cataract surgery is next month, I need the drops',
    })) as any;

    expect(res.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].departmentId).toBe(2);
    expect(sent[0].providerId).toBe(31);
    expect(res.surgeon_source).toBe('caller');
  });

  it('past-surgery surgeon: the record shows a physician (MD or retina)', async () => {
    await recordHolds({ physician: 'Synthetic Surgeon, MD', clinician: 'Synthetic Optometrist, OD' });
    const sent = await appThatGatesSurgery();

    const res = (await runTool('file_surgery_ticket', {
      ...BASE, request_description: 'I had cataract surgery last month and my eye is gritty',
    })) as any;

    expect(res.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].departmentId).toBe(2);
    expect(sent[0].providerId).toBe(106);
    expect(res.surgeon_source).toBe('patient_record');
  });

  it('an optometrist on the record is NOT a surgeon tie (the ladder no longer falls back to any clinician)', async () => {
    await recordHolds({ physician: undefined, clinician: 'Synthetic Optometrist, OD' });
    const sent = await appThatGatesSurgery();
    const text = 'Patient needs to schedule a cataract surgery appointment, next available date. No surgery date set yet.';

    await runTool('file_surgery_ticket', { ...BASE, request_description: text });
    // The first attempt did not borrow the optometrist's id.
    expect(sent[0].providerId).toBeUndefined();
    const res = (await runTool('file_surgery_ticket', { ...BASE, request_description: text })) as any;

    expect(res.success).toBe(true);
    expect(sent[sent.length - 1].departmentId).toBe(9);
    expect(sent[sent.length - 1].requestTypeId).toBe(32);
    expect(sent[sent.length - 1].providerId).toBeUndefined();
  });

  it('a surgeon the app derives on its own still files in Surgery on the first attempt', async () => {
    await nobodyOnTheRecord();
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-T-APP' } as never);
    const res = (await runTool('file_surgery_ticket', { ...BASE, request_description: NEW_PATIENT_EN })) as any;
    expect(res.ticket_number).toBe('VA-T-APP');
    expect(create.mock.calls[0][0].departmentId).toBe(2);
  });
});

describe('Rule 1: not enough information files nothing', () => {
  it('no date of birth, asked and still none: nothing is filed, however many times it is tried', async () => {
    await nobodyOnTheRecord();
    const sent = await appThatGatesSurgery();
    const { date_of_birth: _omit, ...noDob } = BASE;
    for (let i = 0; i < 3; i++) {
      const res = (await runTool('file_surgery_ticket', { ...noDob, request_description: NEW_PATIENT_EN })) as any;
      expect(res.success).toBe(false);
      expect(res.missingFields).toEqual(['date_of_birth']);
    }
    expect(sent).toHaveLength(0);
  });

  it('no callback number: nothing is filed', async () => {
    await nobodyOnTheRecord();
    const sent = await appThatGatesSurgery();
    const res = (await runTool('file_surgery_ticket', { ...BASE, callback_number: '555', request_description: NEW_PATIENT_EN })) as any;
    expect(res.missingFields).toEqual(['callback_number']);
    expect(sent).toHaveLength(0);
  });

  it('the HVA consult needs an office: with none anywhere it asks and files nothing', async () => {
    const sched = await import('../services/scheduleLookupService');
    vi.spyOn(sched.scheduleLookupService, 'lookupByNameAndDOB').mockResolvedValue({
      patientFound: false, identity: { unique: false }, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0,
    } as never);
    const api = await client();
    vi.spyOn(api, 'lookupProviderAndLocation').mockResolvedValue({ success: true, outcome: 'no_match', locationMatches: [] } as never);
    const sent = await appThatGatesSurgery();
    const { location: _omit, ...noOffice } = BASE;

    await runTool('file_surgery_ticket', { ...noOffice, request_description: NEW_PATIENT_EN }); // the app's surgeon ask
    const res = (await runTool('file_surgery_ticket', { ...noOffice, request_description: NEW_PATIENT_EN })) as any;

    expect(res.success).toBe(false);
    expect(res.missingFields).toEqual(['location']);
    expect(sent.filter((p) => p.departmentId === 9)).toHaveLength(0);
  });

  it('an urgent symptom is never held back for a missing date of birth', async () => {
    await nobodyOnTheRecord();
    const sent = await appThatGatesSurgery();
    const { date_of_birth: _omit, ...noDob } = BASE;
    const text = 'I had surgery last week and suddenly I cannot see out of that eye';
    await runTool('file_surgery_ticket', { ...noDob, request_description: text });
    const res = (await runTool('file_surgery_ticket', { ...noDob, request_description: text })) as any;
    expect(res.success).toBe(true);
    expect(sent[sent.length - 1].departmentId).toBe(8);
  });
});
