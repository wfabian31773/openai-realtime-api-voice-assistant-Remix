/**
 * v314 (Support Desk, Dec 10): the four queue filing tools run only with a date
 * of birth AND a stated need. Nine tickets closed as unworkable for missing key
 * fields; the live tools already refuse (v303) and this pins it per tool, with
 * the sweep as the only way a hang-up files (sweepCompleteness.test.ts).
 * Synthetic callers only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { queueTicketOutboxMock } from '../testUtils/queueTicketOutbox';
import { TicketOutboxService, type CreateTicketOutboxPayload } from '../services/ticketOutboxService';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';
import './opticalTools';
import './surgeryTools';
import './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';
import { resetSpokenCallbacks } from './spokenCallback';

let n = 0x9000;
const sid = () => `CA${(++n).toString(16).padStart(32, '0')}`;
const client = async () => (await import('../../server/services/ticketingApiClient')).ticketingApiClient;

beforeEach(async () => {
  vi.restoreAllMocks();
  const fixture = queueTicketOutboxMock().TicketOutboxService;
  vi.spyOn(TicketOutboxService, 'writeToOutbox').mockImplementation(async (p) => fixture.writeToOutbox(p as CreateTicketOutboxPayload));
  vi.spyOn(TicketOutboxService, 'attemptSend').mockImplementation(fixture.attemptSend);
  vi.spyOn(await client(), 'lookupProviderAndLocation').mockResolvedValue({ success: true, outcome: 'matched', locationId: 5, locationMatches: [] } as never);
  resetGateAttempts();
  resetSpokenCallbacks();
});

const FULL = {
  first_name: 'Synthia', last_name: 'Example', date_of_birth: '01/02/1950', callback_number: '909-555-0100',
  location: 'Synthetic Clinic', request_description: 'I need a refill on my timolol eye drops at CVS',
};
const TOOLS = ['file_tech_ticket', 'file_optical_ticket', 'file_surgery_ticket', 'file_records_ticket'] as const;

describe.each(TOOLS)('%s', (tool) => {
  it('control: the same call with both fields files', async () => {
    const create = vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN' } as never);
    const r = (await runTool(tool, { ...FULL, requester: 'I am the patient', form_channel: 'declined', call_sid: sid() })) as Record<string, unknown>;
    expect(r.success).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not file without a date of birth, and names the field', async () => {
    const create = vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN' } as never);
    const { date_of_birth: _d, ...noDob } = FULL;
    const r = (await runTool(tool, { ...noDob, requester: 'I am the patient', form_channel: 'declined', call_sid: sid() })) as Record<string, unknown>;
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.missingFields ?? r)).toMatch(/date_of_birth|birth/i);
    expect(create).not.toHaveBeenCalled();
  });

  it('does not file without a stated need', async () => {
    const create = vi.spyOn(await client(), 'createTicket').mockResolvedValue({ success: true, ticketNumber: 'VA-SYN' } as never);
    const { request_description: _r, ...noNeed } = FULL;
    const r = (await runTool(tool, { ...noNeed, requester: 'I am the patient', form_channel: 'declined', call_sid: sid() })) as Record<string, unknown>;
    expect(r.success).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });
});
