/**
 * THE PRESCRIBER IS ASKED ONCE.
 *
 * Observatory `tech:question_repetition` (briefs of 2026-12-14 and 2026-12-15).
 * In the 14 days to 2026-12-17, 14 tech calls asked "which doctor prescribed
 * it?" again AFTER reading the ticket number, although the caller had already
 * answered that they did not know. The tool's own note told the agent to ask
 * "if there is still time" on every ticket filed without a prescriber. The ids
 * are real Hub `call_logs.id`s (prov = the agent passed a provider value, which
 * the sanitizer dropped as "not known"); nothing else of the calls is here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});
import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';

const CORPUS: Array<[id: string, passedAProvider: boolean]> = [
  ['59bb029b-7fa5-4b05-9834-dedb5757fa7f', false],
  ['418c88b8-7c69-4f97-b6a1-196e791fb9e5', false],
  ['c6e66a72-c880-402e-94b7-675585fba074', true],
  ['57e3eedc-a2a7-47af-818a-787378c8eeb7', true],
  ['c13a367e-ff3d-4de8-9e4d-c96a358c2cc9', false],
  ['13306777-fcaa-4750-bf9b-762249d223ff', false],
  ['ad4774c0-bdd7-416a-8248-d7554536761a', false],
  ['f51379d4-a329-45a9-9d70-9274c0d6e72a', false],
  ['99f7636e-4741-4d37-86fb-afcb1a3113be', true],
  ['9e7fab01-8131-4652-8acd-5d4bf2100db1', false],
  ['75304166-0b15-450a-bb2f-57fe00a13a29', false],
  ['7f8e4ac4-5ed1-4fe8-b669-9dd97e6d0a3b', true],
  ['dc68e630-7686-4a1b-a045-f19a41139214', true],
  ['72d2230b-e740-4fa3-bbe6-42f9f47fa68b', true],
];

const BASE = {
  location: 'Testville',
  first_name: 'Alex',
  last_name: 'Synthetic',
  date_of_birth: '01/02/1970',
  callback_number: '555-555-0100',
  request_description: 'refill my eye drops',
};

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  const api = await client();
  vi.spyOn(api, 'lookupProviderAndLocation').mockResolvedValue({ success: true, locationId: 31 } as never);
  vi.spyOn(api, 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-T1' } as never);
});

describe('file_tech_ticket never sends the agent back for a prescriber the caller does not know', () => {
  it.each(CORPUS)('%s (passed a provider: %s)', async (_id, passedAProvider) => {
    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      ...(passedAProvider ? { provider: 'unknown' } : {}),
    })) as Record<string, unknown>;
    expect(out.success).toBe(true);
    if (passedAProvider) {
      // The agent asked and wrote down "unknown": nothing more to ask.
      expect(out.note).toBeUndefined();
    } else {
      // The tool cannot tell whether it was asked: one ask, never a second.
      expect(String(out.note)).toMatch(/only if you have not asked/i);
      expect(String(out.note)).toMatch(/do not ask again/i);
    }
  });

  it('"not specified" is an answer too', async () => {
    const out = (await runTool('file_tech_ticket', { ...BASE, provider: 'not specified' })) as Record<string, unknown>;
    expect(out.note).toBeUndefined();
  });

  it.each(['first available', 'on-call', 'any doctor'])('a scheduling wish (%s) is not an answer: still one ask (Codex #618 r2)', async (provider) => {
    const out = (await runTool('file_tech_ticket', { ...BASE, provider })) as Record<string, unknown>;
    expect(String(out.note)).toMatch(/only if you have not asked/i);
  });

  it.each(['A-Scan', 'technician'])('a schedule word dropped as not-a-provider (%s) still gets the one ask (Codex #618)', async (provider) => {
    const out = (await runTool('file_tech_ticket', { ...BASE, provider })) as Record<string, unknown>;
    expect(String(out.note)).toMatch(/only if you have not asked/i);
  });

  it('a named prescriber still goes on the ticket with no note', async () => {
    const api = await client();
    vi.spyOn(api, 'lookupProviderAndLocation').mockResolvedValueOnce({ success: true, providerId: 49 } as never);
    const out = (await runTool('file_tech_ticket', { ...BASE, provider: 'Dwayne Logan, MD' })) as Record<string, unknown>;
    expect(out.provider_id).toBe(49);
    expect(out.note).toBeUndefined();
  });
});
