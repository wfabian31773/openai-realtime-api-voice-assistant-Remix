/**
 * "NOT KNOWN" BEFORE THE ASK IS NOT AN ANSWER.
 *
 * Corpus (RULE THREE): the Daybook's refill bucket for 2026-12-14, the four
 * optical tickets that still lacked the drug or the pharmacy on v328 although
 * #587/#589 ask for them. Each call was read against its ticket: the agent
 * passed "not known" on its FIRST file_optical_ticket call for a field it had
 * never asked, so the one-time ask never fired. Words are synthetic
 * stand-ins; the SIDs and ticket numbers are the real ones.
 *
 *   VA-97718  CA802a67f6ada2649c60f67380bdd43bd6  drug asked (caller did not know), pharmacy never asked
 *   VA-97723  CAa6b35f34f4bdf42a807b4ec82a757bba  Spanish; drug asked, pharmacy never asked
 *   VA-97782  CAd618e4732c5e1e8ef36052e442fa5fa8  drug named, pharmacy never asked
 *   VA-97792  CA5e9096b50f7f88f05a7c60a7d41a8b4f  pharmacy given, drug never asked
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
import { answered, medicationAskBeforeFiling } from './medicationAsk';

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
  { ticket: 'VA-97718', sid: 'CA802a67f6ada2649c60f67380bdd43bd6', request: 'Patient needs the doctor to send prescriptions for two eye drops he used before to a pharmacy for pickup.', medication: 'not known', pharmacy: 'not known', ask: ['medication', 'pharmacy'] },
  { ticket: 'VA-97723', sid: 'CAa6b35f34f4bdf42a807b4ec82a757bba', request: 'La doctora le receto una pomada y unas gotas, pero la farmacia solo le dio la pomada.', medication: 'eye drops - name not known', pharmacy: 'not known', ask: ['medication', 'pharmacy'] },
  { ticket: 'VA-97782', sid: 'CAd618e4732c5e1e8ef36052e442fa5fa8', request: 'Patient needs a refill of his drops sent to the pharmacy for pickup.', medication: 'Synthetic drops', pharmacy: 'not known', ask: ['pharmacy'] },
  { ticket: 'VA-97792', sid: 'CA5e9096b50f7f88f05a7c60a7d41a8b4f', request: 'Patient needs a refill of her eye drops sent to the pharmacy.', medication: 'not known', pharmacy: 'Synthetic Pharmacy on Main Street', ask: ['medication'] },
];

describe('the corpus: optical refills filed "not known" with no question asked', () => {
  it.each(CORPUS)('$ticket: a placeholder on the first call is asked once, then files', async (c) => {
    const first = (await runTool('file_optical_ticket', { ...base(c.sid, c.request), medication: c.medication, pharmacy: c.pharmacy })) as any;
    expect(first.success).toBe(false);
    expect(first.missingFields).toEqual(c.ask);
    expect(String(first.instructions ?? first.error ?? JSON.stringify(first))).toMatch(/already told you on this call they do not know/);
    expect(sent).toHaveLength(0);

    // The caller still does not know: the same placeholders file on the second call.
    const second = (await runTool('file_optical_ticket', { ...base(c.sid, c.request), medication: c.medication, pharmacy: c.pharmacy })) as any;
    expect(second.success).toBe(true);
    const filed = sent[sent.length - 1];
    expect(filed.departmentId).toBe(3);
    expect(filed.description).toContain(`Medication: ${c.medication}`);
    expect(filed.description).toContain(`Pharmacy: ${c.pharmacy}`);
  });
});

describe('guards', () => {
  it('a real answer is never treated as a placeholder', () => {
    for (const v of ['latanoprost', 'CVS on Foothill', 'Walgreens near Mason', 'the one on file', 'Know-Rx Pharmacy',
      // A partial answer keeps what the caller did say (Codex P2 on #608).
      'latanoprost, dosage unknown', 'CVS on Main, phone number not known', 'timolol (strength not sure)']) {
      expect(answered(v), v).toBe(true);
    }
  });

  it('placeholders the agent writes are not answers', () => {
    for (const v of ['not known', 'Not Known', 'unknown', 'not specified', 'caller not sure', 'N/A', 'none', 'eye drops - name not known', 'no lo sabe', 'desconocida', '', '   ', '-', '?',
      // Qualified placeholders (Codex P2 on #608, round 2).
      'medication name and dosage unknown', 'pharmacy name not known by the caller yet', 'dosage unknown', 'which one not sure',
      // "Does not know" in its spellings (Codex P2 on #608, round 3).
      'patient does not know', "caller doesn't know", "don't remember", 'no sé', 'no se', 'no lo recuerda',
      // Round 4.
      'pharmacy unknown to caller', 'medication name unknown to patient', "patient's pharmacy unknown", 'patient’s drops not known', 'nombre de las gotas desconocido', 'el paciente no sabe el nombre de la farmacia', 'gotas desconocidas', 'medicamentos desconocidos', 'unknown (not asked)', 'pharmacy not yet provided', 'not asked', 'TBD']) {
      expect(answered(v), v).toBe(false);
    }
  });

  it('after the one ask, "not known" files and is never asked again', () => {
    const sid = 'CAa1b2c3d4e5f60718293a4b5c6d7e8f93';
    const input = { departmentId: 3, text: 'Needs a refill of her drops.', medication: 'not known', pharmacy: 'not known' };
    expect(medicationAskBeforeFiling(sid, 'file_optical_ticket', input)?.missingFields).toEqual(['medication', 'pharmacy']);
    expect(medicationAskBeforeFiling(sid, 'file_optical_ticket', input)).toBeNull();
  });

  it('a request not sent to Technicians, or not a pharmacy ask, is never asked', () => {
    expect(medicationAskBeforeFiling('CAa1b2c3d4e5f60718293a4b5c6d7e8f94', 'file_optical_ticket',
      { departmentId: 1, text: 'Needs a refill of her drops.', medication: 'not known', pharmacy: 'not known' })).toBeNull();
    expect(medicationAskBeforeFiling('CAa1b2c3d4e5f60718293a4b5c6d7e8f95', 'file_optical_ticket',
      { departmentId: 3, text: 'Asking how to use the drops after the exam.', medication: 'not known', pharmacy: 'not known' })).toBeNull();
  });
});
