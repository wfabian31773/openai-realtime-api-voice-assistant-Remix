/**
 * A PHARMACY ON THE LINE IS ASKED WHICH MEDICATION (v343).
 *
 * Daybook 2026-12-17, refill and medication tickets missing the drug: on the
 * tech line a pharmacy (or a plan's prescription desk) called about a refill,
 * a prior authorization, a coverage change or a clarification, and the ticket
 * went in with no drug although nobody asked for it. VA-99634 reads
 * "medication name not provided by the pharmacy". Overnight fix pass corpus:
 * every first file_tech_ticket call in the 14 days to 2026-12-17 (1,308)
 * whose medication field was empty, read by the new check: 13 ask, 12 of them
 * the tickets below and one (VA-93862) where the agent had asked and the
 * pharmacy had no drug to name. VA-97974 ("pharmacy needs a consent form") is
 * not read as a pharmacy calling and is left as it was.
 *
 * Indexed by the real call SIDs and ticket numbers; the request wording is a
 * synthetic stand-in for the shape of each one. No patient data here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});
import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';
import { resetGateAttempts } from './gateAttempts';
import { aPharmacyIsCalling, pharmacyCallerDrugAsk } from './medicationAsk';

const CORPUS: Array<[sid: string, ticket: string, request: string]> = [
  ['CA93acca3d6ef23731b844fc7740f32deb', 'VA-93790', 'RX Advocate calling on behalf of a health plan to confirm the doctors received the prescription request.'],
  ['CA82ab08a100ab6c09f35e5d35e2d4df64', 'VA-95029', 'Pharmacy technician from a specialty pharmacy calling for clarification on a prescription.'],
  ['CAb36ace1ee189a51645073259e7fee0de', 'VA-95094', 'Pharmacy calling on behalf of the patient requesting a referral from the doctor.'],
  ['CA59c9742e9ef8a886a06760ca05eb653d', 'VA-97618', 'Pharmacy calling to clarify the quantity to dispense on a prescription.'],
  ['CAb73a8d2f2d2a146c2d977ef629546a89', 'VA-96746', 'Mail order pharmacy calling about prior authorizations for the patient.'],
  ['CA6edce8d95d0c0d59b5da366be717ed02', 'VA-96782', 'A pharmacy is calling about the patient. They need a form filled out to enroll the patient in a program.'],
  ['CA0103f10c246993a3bb80b85cf7676623', 'VA-98103', 'Pharmacy calling about the patient, requesting a phone number so they can call back.'],
  ['CAb869403a9e58a3756b27b5aca7621430', 'VA-98421', 'Pharmacy calling to verify the location where the patient will be infused for a medication.'],
  ['CA37a7880941e9583731b8b08cacf43f1e', 'VA-98573', 'Pharmacy calling to request confirmation of prior authorization submission.'],
  ['CA345217fee809adec8669d97c424a15aa', 'VA-99027', 'Pharmacist calling to verify a medication for the patient.'],
  ['CA2d2a48d8b3b95ba87817e5143cea5cbd', 'VA-99634', 'Walmart pharmacy calling for a prescription refill. Medication name and prescribing doctor not provided by the pharmacy.'],
  ['CA1696e62f7c022b3acefd88b65abdef7a', 'VA-99674', "Pharmacy calling: patient's medication is not covered by insurance and needs to be changed to a covered alternative."],
];

const BASE = {
  location: 'Testville',
  first_name: 'Alex',
  last_name: 'Synthetic',
  date_of_birth: '01/02/1970',
  callback_number: '555-555-0100',
};

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

beforeEach(async () => {
  resetGateAttempts();
  vi.restoreAllMocks();
  const api = await client();
  vi.spyOn(api, 'lookupProviderAndLocation').mockResolvedValue({ success: true, locationId: 31 } as never);
  vi.spyOn(api, 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-T1' } as never);
});

describe('file_tech_ticket asks a pharmacy caller which medication, once, before filing', () => {
  it.each(CORPUS)('%s (%s)', async (call_sid, _ticket, request_description) => {
    const first = (await runTool('file_tech_ticket', { ...BASE, call_sid, request_description })) as Record<string, unknown>;
    expect(first.success).toBe(false);
    expect(first.missingFields).toEqual(['medication']);
    expect(first.message).toBe('Which medication is it?');

    // Never a second time, whatever the agent sends back.
    const again = (await runTool('file_tech_ticket', { ...BASE, call_sid, request_description })) as Record<string, unknown>;
    expect((again.missingFields as string[] | undefined) ?? []).not.toContain('medication');
  });

  it('the drug the pharmacy names goes on its own line', async () => {
    const [call_sid, , request_description] = CORPUS[10];
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    await runTool('file_tech_ticket', { ...BASE, call_sid, request_description });
    // Then the callback read-back, then the same call again once the caller says yes.
    let out: Record<string, unknown> = {};
    for (let i = 0; i < 3 && out.success !== true; i++) {
      out = (await runTool('file_tech_ticket', { ...BASE, call_sid, request_description, medication: 'latanoprost' })) as Record<string, unknown>;
    }
    expect(out.success).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(String((create.mock.calls[0][0] as { description: string }).description)).toMatch(/Medication: latanoprost/);
  });
});

describe('who is a pharmacy caller', () => {
  it.each([
    'The caller is a CVS pharmacist asking about a prescription',
    'Caller is from the pharmacy about a prior authorization',
    'Caller is a pharmacy technician calling about a refill',
    'Bond pharmacy calling for a refill',
    'Calling from CVS pharmacy about a prior authorization',
    'Calling from Bond pharmacy.',
    'The caller is the pharmacy.',
    'La farmacia esta llamando por una receta',
  ])('%s', (text) => {
    expect(aPharmacyIsCalling(text)).toBe(true);
  });
});

describe('who is not asked', () => {
  const sid = 'CA' + 'f'.repeat(32);
  it('a patient asking about a refill (the existing prompt ask covers it)', () => {
    expect(pharmacyCallerDrugAsk(sid, 't', { departmentId: 3, text: 'I need a refill of my eye drops', medication: '' })).toBeNull();
  });
  it('a pharmacy that already named the drug', () => {
    expect(pharmacyCallerDrugAsk(sid, 't', { departmentId: 3, text: 'CVS pharmacy calling about a refill of latanoprost', medication: '' })).toBeNull();
  });
  it('a medication field the agent filled', () => {
    expect(pharmacyCallerDrugAsk(sid, 't', { departmentId: 3, text: 'Pharmacy calling about a prior authorization', medication: 'Rhopressa' })).toBeNull();
  });
  it('a ticket that is not filed into Technicians', () => {
    expect(pharmacyCallerDrugAsk(sid, 't', { departmentId: 9, text: 'Pharmacy calling about a prior authorization', medication: '' })).toBeNull();
  });
  it('a call with no real call id (the once-only count cannot be kept)', () => {
    expect(pharmacyCallerDrugAsk('', 't', { departmentId: 3, text: 'Pharmacy calling about a prior authorization', medication: '' })).toBeNull();
  });
  it('"not known" after the ask files', () => {
    expect(pharmacyCallerDrugAsk(sid, 't', { departmentId: 3, text: 'Pharmacy calling about a prior authorization', medication: '' })).not.toBeNull();
    expect(pharmacyCallerDrugAsk(sid, 't', { departmentId: 3, text: 'Pharmacy calling about a prior authorization', medication: 'not known' })).toBeNull();
  });
  it.each([
    'Patient says the pharmacy has not called her about her drops',
    'Patient wants the prescription sent to her pharmacy',
    'Caller is the patient; the pharmacy told her the drops need approval',
    'She is going to the pharmacy tomorrow and needs the refill sent',
    'The pharmacy is not calling her back about the drops',
    'La farmacia no me ha llamado',
    // Codex P2 on #624: a pharmacy's staff named only as someone the patient spoke to.
    'Patient spoke with a pharmacy technician about insurance coverage',
    'Patient spoke with a pharmacy advocate about insurance coverage',
    'Patient spoke with an RX advocate about insurance coverage',
    // Codex P2 on #624 r3: a reported call is not the current caller.
    'Patient received a call from CVS pharmacy about insurance coverage',
    'Patient says the pharmacy is calling her every day about the drops',
    'She was calling from the pharmacy parking lot about her refill',
    'Wants the drops refilled. CVS pharmacy calling her has not helped',
    // Codex P2 on #624 r4: only pharmacy roles stand between the pharmacy and "calling".
    'A pharmacy customer is calling about insurance coverage',
    'Pharmacy delivery driver calling about a missed drop-off',
    // Codex P2 on #624 r5: the same patient in the "caller is" form.
    'Caller is a pharmacy customer calling about insurance coverage',
    'The caller is a CVS pharmacy patient asking about a refill',
    // Codex P2 on #624 r6: reported speech.
    'Caller reports the pharmacy is calling about a refill',
    'Daughter states CVS pharmacy is calling about the drops',
    'Husband thinks the pharmacy is calling back today',
    // Codex P2s on #624 r7.
    'Calling from the pharmacy parking lot about my refill',
    'Patient says the caller is a CVS pharmacist asking about insurance',
    // Codex P2 on #624 r8.
    'Pharmacist not calling me back about my refill',
    'Pharmacy technician never calling back about the drops',
  ])('a patient talking about the pharmacy: %s', (text) => {
    expect(aPharmacyIsCalling(text)).toBe(false);
  });
});
