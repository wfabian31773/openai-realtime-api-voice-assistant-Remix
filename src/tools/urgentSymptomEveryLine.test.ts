/**
 * Dec 8 2026 Support Desk run (VA-94954, VA-94826): urgent eye symptoms on a
 * line that cannot transfer filed routine and sat overnight. Every
 * non-transfer filing tool reads the one check (urgentSymptomOnLine); this
 * suite runs the same matrix through each of them:
 * - a list symptom, English and Spanish, files After Hours: dept 8, type 34,
 *   reason 159, priority urgent (Wayne 2026-12-06);
 * - the VA-94954 caller's words (redacted fixture) file urgent;
 * - plain eye pain and blood ask the gate's one question, then file;
 * - redness alone and gradual worsening stay routine, English and Spanish.
 * The PCP patient path has its own suite (src/pcp/patientUrgentPainAndBlood.test.ts).
 * Synthetic wording beyond the redacted fixtures; no PHI.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});

import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';
import './opticalTools';
import './surgeryTools';
import './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';
import { VA_94826, VA_94954 } from '../services/fixtures/urgentReplayDec8';

const SID = 'CA00000000000000000000000000d8e8f8';

const LINES = [
  { line: 'tech', tool: 'file_tech_ticket', extra: {} },
  { line: 'optical', tool: 'file_optical_ticket', extra: { location: 'Synthetic Clinic' } },
  { line: 'surgery', tool: 'file_surgery_ticket', extra: { surgeon: 'Dr Synthetic' } },
  { line: 'records', tool: 'file_records_ticket', extra: {} },
] as const;

const intake = (request_description: string, extra: Record<string, unknown>) => ({
  first_name: 'Synthia',
  last_name: 'Example',
  date_of_birth: '01/02/1950',
  callback_number: '555-555-0142',
  request_description,
  call_sid: SID,
  ...extra,
});

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(await client(), 'lookupProviderAndLocation').mockResolvedValue({
    success: true, outcome: 'matched', providerId: 77, locationId: 5, locationMatches: [],
  } as never);
  resetGateAttempts();
  resetVerifiedIdentities();
});

async function file(tool: string, text: string, extra: Record<string, unknown>) {
  const create = vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN-8' } as never);
  const res = (await runTool(tool, intake(text, extra))) as Record<string, unknown>;
  return { res, p: create.mock.calls[0]?.[0] as unknown as Record<string, unknown> | undefined, create };
}

const AFTER_HOURS_URGENT = { departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' };

describe.each(LINES)('$line line', ({ tool, extra }) => {
  it.each([
    ['English: severe eye pain', 'I have terrible eye pain and I need someone to call me'],
    ['English: pain after surgery', 'I had surgery on my eye last week and now it hurts, please call me'],
    ['Spanish: pain after surgery', 'después de la cirugía me duele mucho el ojo, por favor llámenme'],
    ['Spanish: severe pain', 'tengo un dolor insoportable en el ojo'],
    ['VA-94954 redacted caller words', VA_94954.callerTurns.join(' ')],
  ])('%s files After Hours, urgent', async (_label, text) => {
    const { p, res } = await file(tool, text, extra);
    expect(res.success).toBe(true);
    expect(p).toMatchObject(AFTER_HOURS_URGENT);
  });

  it('plain eye pain asks how bad once; "severe" then files urgent', async () => {
    const first = await file(tool, 'my eye hurts, please have someone call me', extra);
    expect(first.res).toMatchObject({ success: false, missingFields: ['symptom_severity'] });
    expect(first.create).not.toHaveBeenCalled();
    const second = await file(tool, 'my eye hurts, please have someone call me. Severe.', extra);
    expect(second.p).toMatchObject(AFTER_HOURS_URGENT);
  });

  it('Spanish plain pain asks once; "leve" then files routine', async () => {
    const first = await file(tool, 'me duele el ojo, quiero que me llamen', extra);
    expect(first.res).toMatchObject({ success: false, missingFields: ['symptom_severity'] });
    const second = await file(tool, 'me duele el ojo, quiero que me llamen. Leve.', extra);
    expect(second.res.success).toBe(true);
    expect(second.p?.departmentId).not.toBe(8);
    expect(second.p?.priority).not.toBe('urgent');
  });

  it('VA-94826 redacted caller words ask the blood question once, then file', async () => {
    const text = VA_94826.callerTurns.join(' ');
    const first = await file(tool, text, extra);
    expect(first.res).toMatchObject({ success: false, missingFields: ['symptom_details'] });
    const second = await file(tool, `${text} Yes, the pain is severe.`, extra);
    expect(second.p).toMatchObject(AFTER_HOURS_URGENT);
  });

  it.each([
    ['English: redness alone', 'my eye is red, please have someone call me'],
    ['Spanish: redness alone', 'tengo el ojo rojo, por favor llámenme'],
    ['English: gradual worsening, wants an appointment', 'my vision has been getting worse over the months and I want an appointment'],
    ['Spanish: gradual worsening, wants an appointment', 'mi vista ha empeorado poco a poco y quiero una cita'],
  ])('%s stays routine, with no question', async (_label, text) => {
    // v336: a Hub booking with no office asks for one first; the office is not what this pins.
    const { p, res } = await file(tool, text, { location: 'Synthetic Clinic', ...extra });
    expect(res.missingFields ?? []).not.toEqual(expect.arrayContaining(['symptom_severity']));
    expect(res.missingFields ?? []).not.toEqual(expect.arrayContaining(['symptom_details']));
    expect(res.missingFields ?? []).not.toEqual(expect.arrayContaining(['symptom_onset']));
    expect(p, JSON.stringify(res)).toBeDefined();
    expect(p!.departmentId).not.toBe(8);
    expect(p!.priority).not.toBe('urgent');
  });
});
