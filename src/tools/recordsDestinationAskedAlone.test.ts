/**
 * v313 ROW 8 — the records destination is asked on its own and not used up by
 * an answer that was not a destination; a destination given after filing
 * reaches the ticket's staff note instead of "Already filed".
 *
 * Replays the redacted tool sequence of VA-96098 (records, Dec 9, v309):
 * form channel asked, method asked, then ONE question for destination and
 * dates together, answered with dates only, filed with no destination; the
 * destination given next was answered "Already filed" and never reached the
 * ticket. In 30 days to Dec 10, 8 of 239 email/fax records tickets had the
 * same shape. Synthetic caller; no PHI.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Params = Record<string, unknown> & { idempotencyKey?: string; callData?: { transcript?: string } };
const rows = new Map<string, { outboxId: string; params: Params; sent: boolean; ticketNumber?: string }>();
const byId = new Map<string, string>();
const appAnswers: Array<Record<string, unknown>> = [];
vi.mock('../services/ticketOutboxService', () => ({
  wrapCreateTicketPayload: (params: Params) => ({ kind: 'create_ticket_v1', params }),
  TicketOutboxService: {
    writeToOutbox: vi.fn(async (payload: { params: Params }, key?: string) => {
      const k = key ?? `unkeyed-${rows.size}`;
      const existing = rows.get(k);
      if (existing) return { outboxId: existing.outboxId, alreadyExists: true, status: existing.sent ? 'sent' : 'pending', ticketNumber: existing.ticketNumber };
      const outboxId = `ob-${rows.size}`;
      rows.set(k, { outboxId, params: payload.params, sent: false });
      byId.set(outboxId, k);
      return { outboxId, alreadyExists: false };
    }),
    attemptSend: vi.fn(async (outboxId: string) => {
      const row = rows.get(byId.get(outboxId)!)!;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const res = (await ticketingApiClient.createTicket(row.params as never)) as unknown as Record<string, unknown>;
      if (res.success) { row.sent = true; row.ticketNumber = res.ticketNumber as string; }
      return { ...res, outboxId };
    }),
    storedFiling: vi.fn(async (outboxId: string) => ({ params: rows.get(byId.get(outboxId)!)!.params })),
  },
}));

import { runTool } from './registry';
import './sharedPatientTools';
import './medicalRecordsTools';
import { DESTINATION_AFTER_FILING_PREFIX } from './medicalRecordsTools';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';

let sidCounter = 0x313000;
const freshSid = () => `CA${(++sidCounter).toString(16).padStart(32, '0')}`;

const PATIENT = {
  requester: 'I am the patient',
  first_name: 'Testpatient',
  last_name: 'Example',
  date_of_birth: '01/02/1950',
  location: 'Synthetic Clinic',
  callback_number: '202-555-0142',
  request_description: 'I need a copy of my medical records',
};
type Out = Record<string, unknown>;
async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

let clock = 1_810_000_000_000;
const laterTurn = () => { clock += 5_000; };

beforeEach(async () => {
  vi.restoreAllMocks();
  rows.clear(); byId.clear(); appAnswers.length = 0;
  resetGateAttempts();
  resetVerifiedIdentities();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});

async function appFiles(n: string) {
  // First send files; any later send on the call is answered the way the app
  // answered VA-96098's addition: cached, nothing added.
  let calls = 0;
  return vi.spyOn(await client(), 'createTicket').mockImplementation((async () => {
    calls += 1;
    return calls === 1
      ? { success: true, ticketNumber: n }
      : { success: true, ticketNumber: n, cached: true, detailsAdded: false };
  }) as never);
}

describe('replay: VA-96098 through v313', () => {
  it('destination is asked alone; a dates-only answer does not spend it; the case files with the destination', async () => {
    const create = await appFiles('VA-SYN-96098');
    const sid = freshSid();
    const call = async (extra: Record<string, unknown>) => {
      laterTurn();
      return (await runTool('file_records_ticket', { ...PATIENT, ...extra, call_sid: sid })) as Out;
    };

    const s1 = await call({});
    expect(s1.missingFields, 'the form channel is still asked first').toEqual(['form_channel']);
    const s2 = await call({ form_channel: 'declined' });
    expect(s2.missingFields).toEqual(['delivery_method']);
    const s3 = await call({ form_channel: 'declined', delivery_method: 'email' });
    expect(s3.missingFields, 'v309 asked destination AND dates here').toEqual(['deliver_to']);
    expect(String(s3.fix)).toMatch(/do not ask about dates in the same question/i);
    // The caller answers with the dates, as on VA-96098.
    const s4 = await call({ form_channel: 'declined', delivery_method: 'email', date_range: 'the last two years' });
    expect(s4.missingFields, 'v309 filed here with no destination').toEqual(['deliver_to']);
    expect(create).not.toHaveBeenCalled();
    const s5 = await call({ form_channel: 'declined', delivery_method: 'email', date_range: 'the last two years', deliver_to: 'by email to the address on my account' });
    expect(s5.success, JSON.stringify(s5).slice(0, 300)).toBe(true);
    const p = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(String(p.description)).not.toContain('Send to: NOT CAPTURED');
    expect(String(p.description)).toContain('Send to: by email to the address on my account');
    // v313 (Support Desk): the delivery is confirmed only as the tool echoes it.
    expect(s5.delivery_on_ticket).toBe('method_and_destination');
    expect(String(s5.message)).toMatch(/The ticket says: by email to /);
  });

  it('the re-ask happens once: a second dates-only answer files with the gap noted', async () => {
    const create = await appFiles('VA-SYN-2');
    const sid = freshSid();
    const call = async (extra: Record<string, unknown>) => {
      laterTurn();
      return (await runTool('file_records_ticket', { ...PATIENT, form_channel: 'declined', delivery_method: 'email', ...extra, call_sid: sid })) as Out;
    };
    expect((await call({})).missingFields).toEqual(['deliver_to']);
    expect((await call({ date_range: 'everything' })).missingFields).toEqual(['deliver_to']);
    const r = await call({ date_range: 'everything' });
    expect(r.success).toBe(true);
    expect(String((create.mock.calls[0][0] as unknown as Record<string, unknown>).description)).toContain('Send to: NOT CAPTURED');
    // v313 (VA-96098 shape): "by email" with no address is never confirmed to the caller.
    expect(r.delivery_on_ticket).toBe('not_captured');
    expect(String(r.message)).toMatch(/Do NOT tell the caller how or where the records/);
    expect(String(r.message)).not.toMatch(/The ticket says/);
  });
});

describe('a destination given after filing', () => {
  it('v309 answered "Already filed" with nothing added; v313 carries it on the staff note and never says nothing was added', async () => {
    const create = await appFiles('VA-SYN-3');
    const sid = freshSid();
    const call = async (extra: Record<string, unknown>) => {
      laterTurn();
      return (await runTool('file_records_ticket', { ...PATIENT, form_channel: 'declined', delivery_method: 'email', ...extra, call_sid: sid })) as Out;
    };
    await call({});
    await call({ date_range: 'everything' });
    const filed = await call({ date_range: 'everything' });
    expect(filed.success).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);

    const later = await call({ date_range: 'everything', deliver_to: 'by email to the address on my account' });
    expect(later.success).toBe(true);
    expect(later.already_filed).toBe(true);
    expect(String(later.fix), 'the model must not hear "nothing in this filing to add"').not.toMatch(/found nothing in this filing to add/);
    expect(String(later.fix)).toMatch(/team will see it in the record of this call/);
    // Codex P2 (4db78b9e): the app did not confirm the addition, so the delivery is not echoed.
    expect(later.delivery_on_ticket).toBe('not_captured');
    const addition = create.mock.calls[1][0] as unknown as Params;
    expect(String(addition.callData?.transcript)).toContain(`${DESTINATION_AFTER_FILING_PREFIX}by email to the address on my account`);
  });

  it('a call that filed WITH a destination is untouched: no staff-note line on a repeat', async () => {
    const create = await appFiles('VA-SYN-4');
    const sid = freshSid();
    const base = { form_channel: 'declined', delivery_method: 'email', date_range: 'everything', deliver_to: 'by email', call_sid: sid };
    laterTurn();
    expect(((await runTool('file_records_ticket', { ...PATIENT, ...base })) as Out).success).toBe(true);
    laterTurn();
    await runTool('file_records_ticket', { ...PATIENT, ...base, deliver_to: 'by email, the work address' });
    const addition = create.mock.calls[1]?.[0] as unknown as Params | undefined;
    if (addition) expect(String(addition.callData?.transcript ?? '')).not.toContain(DESTINATION_AFTER_FILING_PREFIX);
  });
});
