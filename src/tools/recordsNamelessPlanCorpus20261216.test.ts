/**
 * A HEALTH PLAN THAT WON'T NAME THE PATIENT: NO TICKET, AND NO "CALL BACK".
 *
 * Wayne, 2026-12-16 (card, "No ticket, but stop 'call back'"). Observatory
 * `records:actionable_request_needs_ticket` (brief of 2026-12-14). In the 30
 * days to 2026-12-16, 11 of 114 health-plan calls on the records line were
 * not filed because the plan would not name a member on a recorded line. On
 * the four read below the model closed by improvising a call-back ("if you
 * can call back with that information", "share it with a live representative
 * when one is available") or a claim the recording would reach the team.
 *
 * The tool now hands the model one fixed close. Each case is a real Hub
 * `call_logs.id`; the plan, names and numbers are invented. Transcripts never
 * enter git.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});
import { runTool } from './registry';
import './sharedPatientTools';
import './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';

type Out = Record<string, unknown>;

let turnClock = 1_790_000_000_000;
beforeEach(() => {
  vi.restoreAllMocks();
  resetGateAttempts();
  resetVerifiedIdentities();
  vi.spyOn(Date, 'now').mockImplementation(() => (turnClock += 5_000));
});

const PLAN_CALLS: Array<[id: string, sid: string, description: string]> = [
  ['b4db514a-13d2-4425-9990-1b1d7794b7d3', `CA${'b4db514a'.padStart(32, '0')}`, 'Example Health Plan requesting records for one member, reference L-0000001'],
  ['2956fe5c-9c1c-4f83-b24f-bf7ece5d8a1d', `CA${'2956fe5c'.padStart(32, '0')}`, 'Sample Plan Services verifying information, reference 1234567'],
  ['7d80cf3f-327a-4dd8-bc5b-383cb4346a39', `CA${'7d80cf3f'.padStart(32, '0')}`, 'Placeholder Plan records retrieval, reference L-0000002, cannot disclose member name'],
  ['bbaafb11-daf8-4a78-99e1-191c1391363a', `CA${'bbaafb11'.padStart(32, '0')}`, 'Synthetic Health Plan remote access follow-up for many patients'],
];

async function refuseTwice(sid: string, description: string) {
  const input = {
    requester: 'a health plan',
    callback_number: '855-555-0100',
    request_description: description,
    call_sid: sid,
  };
  const api = (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
  const create = vi.spyOn(api, 'createTicket');
  await runTool('file_records_ticket', input);
  const second = (await runTool('file_records_ticket', input)) as Out;
  return { second, create };
}

describe('records: a nameless health-plan request closes without "call back" (Wayne, 2026-12-16)', () => {
  it.each(PLAN_CALLS)('%s: nothing filed, and the close is fixed', async (_id, sid, description) => {
    const { second, create } = await refuseTwice(sid, description);
    expect(second.success).toBe(false);
    expect(second.error).toBe('patient_name_not_given');
    expect(create).not.toHaveBeenCalled();
    const fix = String(second.fix);
    expect(fix).toContain("so this one was not filed. Thank you for calling Azul Vision.");
    expect(fix).toMatch(/never tell them to call back/i);
    expect(fix).toMatch(/live representative/i);
    expect(fix).toMatch(/recording/i);
    // The words the model reads out are the close itself: no second invitation to give the name.
    expect(String(second.message)).toBe(
      "I'm sorry, I can't put in a records request without the patient's name, so this one was not filed. Thank you for calling Azul Vision.",
    );
  });
});
