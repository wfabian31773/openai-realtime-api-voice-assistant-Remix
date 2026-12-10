/**
 * AN OUTSIDE OFFICE'S CALLBACK IS NEVER THE PATIENT'S PHONE.
 *
 * On the PCP line a professional records request filed the CALLER's number —
 * the office's caller ID, or the direct line the office gave — as the ticket's
 * `patientPhone`. The ticketing app texts the patient welcome SMS to a dialable
 * `patientPhone`, so the office received a text addressed to the patient.
 *
 * Now that filing carries `patientPhone: "not provided"` (the app's own
 * non-dialable value) and the office's number rides on the staff-only note.
 * The patient route is untouched: a patient keeps their own number.
 *
 * Synthetic names and 555 numbers only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../server/db', () => ({ db: {} }));

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async () => ({ success: true, ticketNumber: 'PCP-58400' })),
  createTicket: vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, ticketNumber: 'VA-58500' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { getTool } = await import('../tools/registry');
const { PHONE_NOT_PROVIDED } = await import('../tools/callbackConfirm');
const { filingFingerprint } = await import('../services/durableTicketFiling');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

const CALLER_ID = '+19095550123';
let n = 0;
function freshCall() {
  const callId = `CAofficecb${++n}`;
  const agent = createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
    callId,
    callerPhone: CALLER_ID,
  } as never);
  return { agent, callId };
}

/** A clinic's intake with NO stated callback: the caller ID is all we hold. */
const CLINIC = {
  callerName: 'Dr Testa Example',
  callerRole: 'primary care provider',
  callerOrganization: 'Example Family Medicine',
  callerFacilityType: 'pcp_office' as const,
  callPurpose: 'peer_to_peer' as const,
  patientFirstName: 'Testpatient',
  patientLastName: 'Example',
  patientDob: '1973-03-17',
};
const DELIVERY = { recordsDeliveryMethod: 'fax' as const, recordsDeliveryDestination: '9095550199' };
const RECORDS = { narrative: 'Requesting a copy of the records for a mutual patient, to be faxed.' };

beforeEach(() => {
  ticketing.createPcpTicket.mockClear();
  ticketing.createPcpTicket.mockResolvedValue({ success: true, ticketNumber: 'PCP-58400' });
  ticketing.createTicket.mockReset();
  ticketing.createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-58500' });
});

const posts = () => (ticketing.createTicket.mock.calls as any[]).map((c) => c[0]);

describe('an outside office files with no patient phone', () => {
  it('a caller-ID-only callback is not the patient phone, and staff still get it', async () => {
    const { agent } = freshCall();
    await call(agent, 'record_pcp_intake', { ...CLINIC, ...DELIVERY });
    const filed = await call(agent, 'create_pcp_task', RECORDS);

    expect(filed.success, JSON.stringify(filed)).toBe(true);
    const payload = posts()[0];
    expect(payload.departmentId).toBe(16);
    expect(payload.patientPhone).toBe(PHONE_NOT_PROVIDED);
    const note = String(payload.callData?.transcript ?? '');
    expect(note).toMatch(/Requester callback: 9095550123 .*not the patient/);
    expect(note).toMatch(/caller ID/);
    // The description is the SMS body: never the office's digits.
    expect(String(payload.description)).not.toMatch(/9095550123/);
  });

  it('a stated direct line is not the patient phone either, and the note says it was given', async () => {
    const { agent } = freshCall();
    await call(agent, 'record_pcp_intake', { ...CLINIC, callbackNumber: '9095550177', ...DELIVERY });
    await call(agent, 'create_pcp_task', RECORDS);

    const payload = posts()[0];
    expect(payload.patientPhone).toBe(PHONE_NOT_PROVIDED);
    const note = String(payload.callData?.transcript ?? '');
    expect(note).toMatch(/Requester callback: 9095550177 .*not the patient/);
    expect(note).toMatch(/given by the caller/);
    expect(note).not.toMatch(/caller ID/);
    expect(String(payload.description)).not.toMatch(/9095550177|9095550123/);
  });

  it('the recovery filing after a refusal carries no patient phone either', async () => {
    ticketing.createTicket
      .mockResolvedValueOnce({ success: false, statusCode: 400, error: 'Missing required information: somethingElse' })
      .mockResolvedValueOnce({ success: true, ticketNumber: 'VA-58501' });
    const { agent } = freshCall();
    await call(agent, 'record_pcp_intake', { ...CLINIC, ...DELIVERY });
    await call(agent, 'create_pcp_task', RECORDS);

    const sent = posts();
    expect(sent.length, 'the refused filing and its recovery').toBeGreaterThanOrEqual(2);
    for (const p of sent) expect(p.patientPhone).toBe(PHONE_NOT_PROVIDED);
    const recovery = sent[1];
    expect(String(recovery.callData?.transcript)).toMatch(/RECOVERED AFTER A REFUSAL/);
    expect(String(recovery.callData?.transcript)).toMatch(/Requester callback: 9095550123 .*not the patient/);
    expect(String(recovery.description)).not.toMatch(/9095550123/);
  });
});

describe('what this does not touch', () => {
  it('a patient asking for their own records keeps their own number', async () => {
    const { agent } = freshCall();
    await call(agent, 'record_pcp_intake', {
      callPurpose: 'patient_caller',
      callerIsThePatient: true,
      callerName: 'Testpatient Example',
      patientFirstName: 'Testpatient',
      patientLastName: 'Example',
      patientDob: '1973-03-17',
      callbackNumber: '9095550123',
      ...DELIVERY,
    });
    await call(agent, 'create_pcp_task', { narrative: 'I need a copy of my own records, faxed.' });

    const payload = posts()[0];
    expect(payload.departmentId).toBe(16);
    expect(payload.patientPhone).toBe('9095550123');
    expect(String(payload.callData?.transcript ?? '')).not.toMatch(/Requester callback/);
  });
});

describe('the flag is the process\'s, never the model\'s', () => {
  it('is not on the model-facing schema', () => {
    const def = getTool('file_records_ticket')!;
    expect(def).toBeTruthy();
    expect(Object.keys(def.input_schema.properties)).not.toContain('callback_reaches_office');
    expect(Object.keys(def.input_schema.properties)).not.toContain('callback_source');
  });

  it('an office filing never sends the signing link, even when a channel is stated', async () => {
    // Unreachable from PCP (it never sends form_channel); pinned at the tool.
    const def = getTool('file_records_ticket')!;
    const base = {
      first_name: 'Testpatient',
      last_name: 'Example',
      date_of_birth: '01/02/1950',
      callback_number: '909-555-0123',
      requester: 'the patient themselves',
      requester_type: 'patient',
      request_description: 'a copy of my records',
      on_clock_ask_exhausted: true,
      form_channel: 'sms',
    };
    await def.handler(base);
    expect(posts()[0].formChannel, 'control: the patient gets the link').toBe('sms');

    ticketing.createTicket.mockClear();
    await def.handler({ ...base, callback_reaches_office: true, callback_source: 'caller_id' });
    const office = posts()[0];
    expect(office.formChannel).toBeUndefined();
    expect(office.patientPhone).toBe(PHONE_NOT_PROVIDED);
  });
});

describe('the staff line survives the end of the call', () => {
  it('the post-call transcript sync re-appends the office callback', async () => {
    const { syncWithCallbackExtensions } = await import('../services/callbackExtensionNote');
    const sid = 'CA22222222222222222222222222222222';
    const line = 'Requester callback: 9095550123 reaches the requesting office, not the patient (caller ID, unverified)';
    const rows = [{
      idempotencyKey: `call-${sid}`, status: 'sent', ticketNumber: 'VA-58500',
      payload: { kind: 'create_ticket_v1', params: { callData: { transcript: `Callback extension: 12\n${line}` } } },
    }];
    const send = vi.fn(async (_p: { transcript?: string }) => ({ success: true }));
    await syncWithCallbackExtensions({ callSid: sid, transcript: 'CALLER: Hello' }, async () => rows, send);
    expect(send.mock.calls[0][0].transcript).toBe(`CALLER: Hello\nCallback extension: 12\n${line}`);
  });
});

describe('a later filing on the call still sees a new office callback', () => {
  it('the requester callback line is part of the repeat-filing fingerprint', () => {
    const p = (line: string) => ({
      departmentId: 16,
      patientPhone: PHONE_NOT_PROVIDED,
      description: 'same request',
      callData: { transcript: line },
    }) as never;
    expect(filingFingerprint(p('Requester callback: 9095550123 reaches the requesting office')))
      .not.toBe(filingFingerprint(p('Requester callback: 9095550177 reaches the requesting office')));
  });

  it('a filing without the line keeps the fingerprint (key) it had before this change', () => {
    // Golden value computed on main (v315) for this exact payload: a queued addition
    // under the old `-add-<fingerprint>` key must not read as new after a deploy.
    expect(filingFingerprint({
      description: 'x',
      patientPhone: '5551234567',
      patientFirstName: 'A',
      callData: { transcript: 'Callback extension: 22' },
    } as never)).toBe('3edb873cb1ed');
  });
});
