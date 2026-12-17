/**
 * v336 — A BOOKING THE SURGERY OR TECH LINE SENDS TO THE HVA HUB ASKS FOR THE OFFICE, ONCE.
 *
 * Corpus (RULE THREE): Support Center, HVA Hub tickets redirected from the
 * surgery and tech lines ("taken on another line and routed here") that filed
 * with no office, 2026-12-03 to 12-16: 42 tickets, 33 of them new patients.
 * Each row is the real call SID and ticket number with SYNTHETIC words in the
 * shape the agent wrote; the ticket text stays in the Support Center.
 *
 * On main every one of these files to the Hub on the first attempt with no
 * office and no question asked (red). Here the first attempt asks "Which of
 * our offices would be easiest for you to come to?" and the next one files
 * with the office the caller named (green). A caller who names none still
 * files on the second attempt: the request is never lost for an office.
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
  return { ...actual, findByPhone: vi.fn(async () => ({ verified: false })) };
});

import { runTool } from './registry';
import './sharedPatientTools';
import './surgeryTools';
import './techTools';
import { resetGateAttempts } from './gateAttempts';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from './verifiedIdentity';
import { HUB_OFFICE_ASK } from './hubBookingOffice';

const HUB = 9;
const OFFICE_ID = 11;

async function stubLookups() {
  const sched = await import('../services/scheduleLookupService');
  // A new patient: nobody on the schedule.
  vi.spyOn(sched.scheduleLookupService, 'lookupByNameAndDOB').mockResolvedValue({
    patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0,
  } as never);
  const api = (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
  vi.spyOn(api, 'lookupProviderAndLocation').mockImplementation((async (input: any) =>
    input.locationName
      ? { success: true, outcome: 'matched', locationId: OFFICE_ID, locationMatches: [] }
      : { success: true, outcome: 'no_match', locationMatches: [] }) as never);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  sent.length = 0;
  standIn.mockClear();
  resetGateAttempts();
  resetVerifiedIdentities();
  await stubLookups();
});

type Tool = 'file_surgery_ticket' | 'file_tech_ticket';
const args = (sid: string, words: string, extra: Record<string, string> = {}) => ({
  first_name: 'Alex', last_name: 'Synthetic', date_of_birth: '01/02/1970',
  callback_number: '909-555-0147', call_sid: sid, request_description: words, ...extra,
});

/**
 * Plays the call: the agent files, answers what the tool asks, and files
 * again. The office ask is answered with `office` (or nothing). No transcript
 * is read here, so the callback read-back gate files as given. Returns every
 * spoken ask and what filed.
 */
async function play(tool: Tool, sid: string, words: string, office: string | null, extra: Record<string, string> = {}) {
  const asks: string[] = [];
  let input: Record<string, string> = args(sid, words, extra);
  for (let i = 0; i < 5; i++) {
    const out = (await runTool(tool, input)) as any;
    if (out.success) break;
    asks.push(String(out.message ?? ''));
    if (out.message === HUB_OFFICE_ASK && office) input = { ...input, location: office };
  }
  return { asks, filed: sent[sent.length - 1] };
}

type Row = [sid: string, ticket: string, tool: Tool, words: string];
const CORPUS: Row[] = [
  ['CAdcae3ec6fe73109cd697c175e45babdb', 'VA-98792', 'file_surgery_ticket', 'New patient requesting a consultation for removal of a growth on the eye.'],
  ['CAefc61e898fabc37ad82a3029a92960a4', 'VA-99163', 'file_surgery_ticket', 'New patient with a referral wants to make an appointment with a surgeon.'],
  ['CAaf2d53beea6a5f8685a1a04ca0dde316', 'VA-98645', 'file_surgery_ticket', 'New patient wants an appointment for a cataract consultation.'],
  ['CAd9d584c2be157275abb67eebfc0d4280', 'VA-98550', 'file_surgery_ticket', 'New patient requesting a cataract surgery consultation.'],
  ['CA9cae35fb7d0ca70249eaaf3b64c3b7a2', 'VA-98476', 'file_surgery_ticket', 'New patient wants to set up a consultation for LASIK surgery.'],
  ['CA5bff59a7b6ea0a923f44391adc37424a', 'VA-98322', 'file_surgery_ticket', 'New patient referred by her doctor for cataract surgery. She would like to make an appointment.'],
  ['CA903de3be0b5fee380411d90892541250', 'VA-97899', 'file_surgery_ticket', 'New patient wants an appointment for strabismus surgery.'],
  ['CA2675338a914e24407c1fed5ac654460d', 'VA-97588', 'file_surgery_ticket', 'New patient requesting a glaucoma operation consultation and appointment.'],
  ['CAc24307dbbdea9be1c45370d775eeb167', 'VA-98863', 'file_tech_ticket', 'New patient requesting a comprehensive eye exam appointment. First-time patient.'],
  ['CA7d00c5d5f3a75d77476adcd312f3cf2d', 'VA-97842', 'file_tech_ticket', 'New patient wants to schedule an eye exam appointment.'],
  ['CAee8a739f3acecc602377058d6089b5d5', 'VA-94463', 'file_tech_ticket', 'New patient would like to make an appointment for an eye exam.'],
];

describe('RESCUED — the Hub booking asks the office once, then files with it', () => {
  it.each(CORPUS)('%s %s (%s): asks, then files the named office', async (sid, _ticket, tool, words) => {
    const { asks, filed } = await play(tool, sid, words, 'Synthetic Clinic');
    expect(asks.filter((a) => a === HUB_OFFICE_ASK)).toHaveLength(1);
    expect(filed.departmentId).toBe(HUB);
    expect(filed.locationId).toBe(OFFICE_ID);
  });
});

describe('GUARDS', () => {
  it('a caller who names no office still files on the next attempt (asked once, never twice)', async () => {
    const [sid, , tool, words] = CORPUS[0];
    const { asks, filed } = await play(tool, sid, words, null);
    expect(asks.filter((a) => a === HUB_OFFICE_ASK)).toHaveLength(1);
    expect(filed.departmentId).toBe(HUB);
    expect(filed.locationId).toBeUndefined();
  });

  it('an office the caller already named is never asked', async () => {
    const [sid, , tool, words] = CORPUS[1];
    const { asks, filed } = await play(tool, sid, words, null, { location: 'Synthetic Clinic' });
    expect(asks).not.toContain(HUB_OFFICE_ASK);
    expect(filed.locationId).toBe(OFFICE_ID);
  });

  // The record's office normally reaches the tool as `location` already (the
  // ticket shows locationSource "history"); recordOfficeFor is the second guard.
  it('an office the verified record holds is never asked (RULE ZERO)', async () => {
    const [sid, , tool] = CORPUS[8];
    rememberVerifiedIdentity(sid, {
      firstName: 'Alex', lastName: 'Synthetic', dateOfBirth: '1970-01-02', certain: true, usualOffice: 'Synthetic Clinic',
    } as never);
    const { asks, filed } = await play(tool, sid, 'Patient wants to schedule an eye exam appointment.', null);
    expect(asks).not.toContain(HUB_OFFICE_ASK);
    expect(filed.departmentId).toBe(HUB);
  });

  it('a request that stays on its own line is not asked (the gate is the Hub redirect only)', async () => {
    const sid = 'CAa1b2c3d4e5f60718293a4b5c6d7e8f91';
    const { asks, filed } = await play('file_tech_ticket', sid, 'Patient needs a refill of her glaucoma drops sent to the pharmacy.', null,
      { medication: 'synthetic drops', pharmacy: 'Synthetic Pharmacy' });
    expect(asks).not.toContain(HUB_OFFICE_ASK);
    expect(filed.departmentId).not.toBe(HUB);
  });

  it.each([
    ['a cancellation', 'Patient needs to cancel her appointment next week.'],
    ['a confirmation', 'Patient wants to confirm the time of her appointment tomorrow.'],
    ['a reschedule', 'Patient needs to reschedule his eye exam.'],
  ])('%s sent to the Hub is not asked (booking reasons only, Codex P2 on #616)', async (_label, words) => {
    const sid = 'CAa1b2c3d4e5f60718293a4b5c6d7e8f93';
    const { asks, filed } = await play('file_surgery_ticket', sid, words, null);
    expect(filed.departmentId).toBe(HUB);
    expect(asks).not.toContain(HUB_OFFICE_ASK);
  });

  it('a redirect to another team (Optical) is not this ask', async () => {
    const sid = 'CAa1b2c3d4e5f60718293a4b5c6d7e8f92';
    const { asks, filed } = await play('file_tech_ticket', sid, 'Patient wants to know if her new glasses are ready for pickup.', null);
    expect(filed.departmentId).toBe(1);
    expect(asks).not.toContain(HUB_OFFICE_ASK);
  });

  it('a sentinel call id is never asked (an ask that cannot be counted would loop)', async () => {
    const { asks } = await play('file_surgery_ticket', 'test-call', CORPUS[0][3], null);
    expect(asks).not.toContain(HUB_OFFICE_ASK);
  });
});
