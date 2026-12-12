/**
 * A REFILL TAKEN ON THE SURGERY OR OPTICAL LINE IS ASKED ITS DRUG AND PHARMACY.
 *
 * Corpus (RULE THREE): the Daybook's refill bucket for 2026-12-10 and 2026-12-11,
 * the calls the surgery and optical lines sent to Clinical Tech Support. Each was
 * read against its ticket; in each the agent never asked which medication or
 * which pharmacy, because the filing tool had no field for either. Words here are
 * synthetic stand-ins; the SIDs and ticket numbers are the real ones.
 *
 *   VA-97173  CA5db180b788b70f57a5471cf1a9ee7db5  surgery  "prescription refill", nothing asked
 *   VA-97198  CA2ef0b1b3bf97fc12ba37cff909e97a06  surgery  caller wanted to GIVE a new pharmacy, never asked
 *   VA-96402  CAc17e6bdc667c4d05ab82b969d902547f  optical  Spanish, out of drops, renewal, nothing asked
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

const { sent, standIn } = vi.hoisted(() => {
  const sent: Array<Record<string, any>> = [];
  const standIn = vi.fn(async (p: Record<string, any>) => {
    sent.push(p);
    return { success: true as const, ticketNumber: `VA-T-${sent.length}` };
  });
  return { sent, standIn };
});
vi.mock('../services/durableTicketFiling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/durableTicketFiling')>();
  return { ...actual, createTicketDurable: (p: Record<string, any>) => standIn(p) };
});
vi.mock('../services/patientVerification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/patientVerification')>();
  return { ...actual, findByPhone: vi.fn(async () => ({ verified: true, patient: { firstName: 'Alex', lastName: 'Synthetic' } })) };
});

import { runTool } from './registry';
import './sharedPatientTools';
import './surgeryTools';
import './opticalTools';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';
import { medicationAskBeforeFiling, medicationLines } from './medicationAsk';

async function seed() {
  const sched = await import('../services/scheduleLookupService');
  vi.spyOn(sched.scheduleLookupService, 'lookupByNameAndDOB').mockResolvedValue({
    patientFound: true, identity: { unique: true },
    lastPhysicianSeen: 'Synthetic Surgeon MD', lastProviderSeen: 'Synthetic Surgeon MD',
    upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 1,
  } as never);
  const api = (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
  vi.spyOn(api, 'lookupProviderAndLocation').mockImplementation((async (input: any) =>
    input.providerName
      ? { success: true, outcome: 'matched', providerId: 31 }
      : { success: true, outcome: 'matched', locationId: 11 }) as never);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  sent.length = 0;
  standIn.mockClear();
  resetGateAttempts();
  resetVerifiedIdentities();
  await seed();
});

const base = (sid: string, request: string) => ({
  first_name: 'Alex', last_name: 'Synthetic', date_of_birth: '01/02/1970', location: 'Synthetic Clinic',
  callback_number: '909-555-0147', call_sid: sid, request_description: request,
});

const CORPUS = [
  { ticket: 'VA-97173', sid: 'CA5db180b788b70f57a5471cf1a9ee7db5', tool: 'file_surgery_ticket', request: 'Patient needs a prescription refill.', ask: ['medication', 'pharmacy'] },
  { ticket: 'VA-97198', sid: 'CA2ef0b1b3bf97fc12ba37cff909e97a06', tool: 'file_surgery_ticket', request: 'Patient needs to give new pharmacy information for a prescription.', ask: ['medication', 'pharmacy'] },
  { ticket: 'VA-96402', sid: 'CAc17e6bdc667c4d05ab82b969d902547f', tool: 'file_optical_ticket', request: 'Se le acabaron las gotas de los ojos y necesita que le renueven la receta.', ask: ['medication', 'pharmacy'] },
];

describe('the corpus: refills the surgery and optical lines sent to Technicians', () => {
  it.each(CORPUS)('$ticket: asked once, then filed to Technicians with the drug and the pharmacy on their own lines', async (c) => {
    const first = (await runTool(c.tool, base(c.sid, c.request))) as any;
    expect(first.success).toBe(false);
    expect(first.missingFields).toEqual(c.ask);
    expect(sent).toHaveLength(0);

    const second = (await runTool(c.tool, { ...base(c.sid, c.request), medication: 'Synthetic drops', pharmacy: 'Synthetic Pharmacy on Main Street' })) as any;
    expect(second.success).toBe(true);
    const filed = sent[sent.length - 1];
    expect(filed.departmentId).toBe(3);
    expect(filed.description).toMatch(/\n\nMedication: Synthetic drops\nPharmacy: Synthetic Pharmacy on Main Street/);
  });
});

describe('guards', () => {
  it('a caller who cannot say is filed on the second try, not asked again', async () => {
    const c = CORPUS[0];
    expect(((await runTool(c.tool, base(c.sid, c.request))) as any).success).toBe(false);
    const again = (await runTool(c.tool, base(c.sid, c.request))) as any;
    expect(again.success).toBe(true);
    expect(sent[sent.length - 1].departmentId).toBe(3);
  });

  it('what the caller already said in the request is not asked again', async () => {
    const out = (await runTool('file_surgery_ticket', base('CAa1b2c3d4e5f60718293a4b5c6d7e8f91', 'Needs a refill of latanoprost sent to CVS.'))) as any;
    expect(out.success).toBe(true);
    expect(sent[sent.length - 1].departmentId).toBe(3);
  });

  it('only what is missing is asked', () => {
    const ask = medicationAskBeforeFiling('CAa1b2c3d4e5f60718293a4b5c6d7e8f92', 'file_surgery_ticket',
      { departmentId: 3, text: 'Ran out of timolol, needs a refill.', medication: '', pharmacy: '' });
    expect(ask?.missingFields).toEqual(['pharmacy']);
    expect(ask?.message).toBe('Which pharmacy should it go to?');
  });

  it('a pharmacy being left is not the destination (Codex P2 on #587)', () => {
    for (const text of [
      'I need my timolol refill sent to a new pharmacy because I no longer use CVS.',
      'Wants to switch her pharmacy from Walgreens for the latanoprost refill.',
      'Quiere cambiar la farmacia, ya no usa CVS, para su receta de timolol.',
      "I need a timolol refill, don't send it to CVS.",
      'Refill of latanoprost, not Walgreens this time.',
      'My timolol refill went to CVS by mistake, please send it somewhere else.',
      'Please transfer my timolol refill from CVS.',
      'I usually fill at CVS. Please transfer my timolol refill from CVS.',
    ]) {
      const ask = medicationAskBeforeFiling(`CAa1b2c3d4e5f60718293a4b5c6d7e8f9${text.length % 10}`, 'file_surgery_ticket',
        { departmentId: 3, text, medication: '', pharmacy: '' });
      expect(ask?.missingFields, text).toEqual(['pharmacy']);
      resetGateAttempts();
    }
  });

  it('a drug named only to be ruled out is not the medication (Codex P2 on #587, round 3)', () => {
    const ask = medicationAskBeforeFiling('CAa1b2c3d4e5f60718293a4b5c6d7e8f97', 'file_surgery_ticket',
      { departmentId: 3, text: 'I need a refill of my other drops, not timolol, sent to CVS.', medication: '', pharmacy: '' });
    expect(ask?.missingFields).toEqual(['medication']);
  });

  it('a refill filled at a pharmacy, or moved to a named one, is not asked (Codex P2 on #589)', () => {
    for (const text of ['I need my timolol refill from CVS.', 'Transfer my timolol refill from CVS to Walgreens.']) {
      expect(medicationAskBeforeFiling('CAa1b2c3d4e5f60718293a4b5c6d7e8f98', 'file_surgery_ticket',
        { departmentId: 3, text, medication: '', pharmacy: '' }), text).toBeNull();
    }
  });

  it('with no real call id the ask is skipped, so a retry can never be refused forever (Codex P2 on #587)', () => {
    for (const sid of [undefined, '', 'unknown']) {
      expect(medicationAskBeforeFiling(sid, 'file_surgery_ticket',
        { departmentId: 3, text: 'Needs a prescription refill.', medication: '', pharmacy: '' })).toBeNull();
    }
  });

  it('a question about drops that no pharmacy acts on is not asked', () => {
    expect(medicationAskBeforeFiling('CAa1b2c3d4e5f60718293a4b5c6d7e8f93', 'file_surgery_ticket',
      { departmentId: 3, text: 'How many times a day should she use her eye drops?', medication: '', pharmacy: '' })).toBeNull();
  });

  it('a request that stays off Technicians is never asked', () => {
    expect(medicationAskBeforeFiling('CAa1b2c3d4e5f60718293a4b5c6d7e8f94', 'file_optical_ticket',
      { departmentId: 1, text: 'Wants a refill of contact lenses.', medication: '', pharmacy: '' })).toBeNull();
    expect(medicationLines(1, 'x', 'y')).toBe('');
  });

  it('a surgery request stays on Surgery and is not asked', async () => {
    const out = (await runTool('file_surgery_ticket', { ...base('CAa1b2c3d4e5f60718293a4b5c6d7e8f95', 'Wants to know what time to arrive for cataract surgery.'), surgeon: 'Synthetic Surgeon' })) as any;
    expect(out.missingFields ?? []).not.toContain('medication');
    expect(sent.every((p) => !/Medication:/.test(p.description))).toBe(true);
  });

  it('the identity gates come first: a refill with no date of birth is asked for the date, not the drug', async () => {
    const { date_of_birth: _d, ...noDob } = base('CAa1b2c3d4e5f60718293a4b5c6d7e8f96', 'Patient needs a prescription refill.');
    const out = (await runTool('file_optical_ticket', noDob)) as any;
    expect(out.success).toBe(false);
    expect(out.missingFields).toContain('date_of_birth');
    expect(out.missingFields).not.toContain('medication');
  });
});
