/**
 * A DETAIL GIVEN AFTER A PCP-LINE PATIENT TICKET IS FILED REACHES THAT TICKET (v319).
 *
 * The patient door files through create-ticket, and every later
 * `create_pcp_task` for the same patient was answered "already filed" with no
 * POST, so what the caller added never reached the ticket while the model told
 * them it had. Now the later detail is sent under the filing's own idempotency
 * key, which the ticketing app replays and adds as a Contact History entry
 * (`detailsAdded`, ticketing-app #414): the mechanism the queue lanes use.
 *
 * Corpus, the Daybook of 2026-12-10 (ticket, call), each short a detail the
 * caller gave after filing:
 *   VA-96543  CAc8f583bd2e067ef9450c6c91fa2db65f  a corrected callback number
 *   VA-96502  CAd0b95dfc8d5a9e781d409ba25673ca6f  a late-arrival note
 *   VA-96318  CA51c2851668c9096e6a34488fa6cc7412  an eye-pain visit after a glasses-status ticket (Optical)
 *   VA-96609  CA8ad2cedcb3eb5fb491d08077aed707d6  a referral after a scheduling ticket
 * and 2026-12-08:
 *   VA-95538  CAf72759fa3a4957e8688371ea865ef5df  a corrected callback number
 *
 * Synthetic words only; the real calls are read from the runtime, never copied
 * here (RULE THREE).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../server/db', () => ({ db: {} }));

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async () => ({ success: true, ticketNumber: 'PCP-70001' })),
  createTicket: vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, ticketNumber: 'VA-70002' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { MAX_LATER_DETAILS, planLaterDetail } = await import('./laterDetail');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

let n = 0;
function freshCall(sid: string) {
  n += 1;
  const agent = createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
    callId: `later-${sid}-${n}`,
    callSid: sid,
    callerPhone: '+19095550123',
  } as never);
  return agent;
}

const PATIENT = {
  callerName: 'Sam Example',
  callPurpose: 'patient_caller' as const,
  callerIsThePatient: true,
  patientFirstName: 'Sam',
  patientLastName: 'Example',
  patientDob: '1960-04-05',
  callbackNumber: '9095550123',
};

const ADDED = { success: true, cached: true, detailsAdded: true, ticketNumber: 'VA-70002' };

function posts(): Array<Record<string, any>> {
  return (ticketing.createTicket.mock.calls as any[]).map(([p]) => p);
}

beforeEach(() => {
  ticketing.createTicket.mockReset();
  ticketing.createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-70002' });
  ticketing.createTicket.mockResolvedValue(ADDED);
  ticketing.createPcpTicket.mockClear();
});

describe('the corpus: a detail the caller gave after filing reaches the same ticket', () => {
  it.each([
    ['VA-96543', 'CAc8f583bd2e067ef9450c6c91fa2db65f', 'Wants to confirm a fax was received.', 'Wants to confirm a fax was received. Call back on the direct line instead.', '9095550188'],
    ['VA-95538', 'CAf72759fa3a4957e8688371ea865ef5df', 'Wants a scheduler to call about a procedure.', 'Wants a scheduler to call about a procedure; use the other number.', '9095550177'],
  ])('%s: a corrected callback number is sent as an addition', async (_ticket, sid, first, later, newNumber) => {
    const agent = freshCall(sid);
    await call(agent, 'record_pcp_intake', PATIENT);
    const filed = await call(agent, 'create_pcp_task', { narrative: first });
    expect(filed.ticketNumber).toBe('VA-70002');

    await call(agent, 'record_pcp_intake', { callbackNumber: newNumber });
    const r = await call(agent, 'create_pcp_task', { narrative: later });

    expect(posts()).toHaveLength(2);
    const [one, two] = posts();
    expect(two.idempotencyKey, 'the same key: a replay, never a second ticket').toBe(one.idempotencyKey);
    expect(two.departmentId).toBe(one.departmentId);
    expect(two.requestReasonId).toBe(one.requestReasonId);
    expect(two.patientPhone).toBe(newNumber);
    expect(two.description).toContain(`Callback number given after filing: ${newNumber}`);
    expect(r).toMatchObject({ success: true, alreadyFiled: true, details_added: true, ticketNumber: 'VA-70002' });
    expect(r.guidance).toMatch(/added to that same request/);
  });

  it.each([
    ['VA-96502', 'CAd0b95dfc8d5a9e781d409ba25673ca6f', 'Has an appointment today.', 'Has an appointment today and will arrive about twenty minutes late.'],
    ['VA-96609', 'CA8ad2cedcb3eb5fb491d08077aed707d6', 'Wants an appointment with a specialist.', 'Wants an appointment with a specialist; also asks whether the referral authorization arrived.'],
    ['VA-96318', 'CA51c2851668c9096e6a34488fa6cc7412', 'Asking about the status of a glasses order.', 'Asking about the status of a glasses order, and now has eye pain and wants to be seen.'],
  ])('%s: the later ask is sent to the ticket that filed', async (_ticket, sid, first, later) => {
    const agent = freshCall(sid);
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: first });

    const r = await call(agent, 'create_pcp_task', { narrative: later });

    expect(posts()).toHaveLength(2);
    const [one, two] = posts();
    expect(two.idempotencyKey).toBe(one.idempotencyKey);
    expect(two.departmentId, 'stays in the department it filed to').toBe(one.departmentId);
    expect(two.description).toContain(later);
    expect(two.description).toMatch(/^Added on the same call after this ticket was filed\./);
    expect(two.patientPhone).toBe(one.patientPhone);
    expect(r.details_added).toBe(true);
  });
});

describe('guards', () => {
  let i = 0;
  const sid = () => `CA${String(31900 + (i += 1)).padStart(32, '0')}`;

  it('the same words again send nothing', async () => {
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    const r = await call(agent, 'create_pcp_task', { narrative: '  Patient asking about a  refill. ' });

    expect(posts()).toHaveLength(1);
    expect(r.alreadyFiled).toBe(true);
    expect(r.details_added).toBeUndefined();
  });

  it('an app that does not confirm the addition: the model must not say it was added', async () => {
    ticketing.createTicket.mockReset();
    ticketing.createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-70002' });
    ticketing.createTicket.mockResolvedValue({ success: true, cached: true, ticketNumber: 'VA-70002' });
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    const r = await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill, and wants a different pharmacy.' });

    expect(r).toMatchObject({ alreadyFiled: true, details_added: false, ticketNumber: 'VA-70002' });
    expect(r.guidance).toMatch(/do NOT say it was added/);
  });

  it('a send that throws is not reported as added', async () => {
    ticketing.createTicket.mockReset();
    ticketing.createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-70002' });
    ticketing.createTicket.mockRejectedValue(new Error('network'));
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    const r = await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill, also a second drop.' });

    expect(r).toMatchObject({ success: true, alreadyFiled: true, details_added: false });
  });

  it('a failed send is tried again when the caller repeats it, and does not spend the cap (Codex P2 on #585)', async () => {
    ticketing.createTicket.mockReset();
    ticketing.createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-70002' });
    ticketing.createTicket.mockRejectedValueOnce(new Error('network'));
    ticketing.createTicket.mockResolvedValueOnce({ success: false, error: 'timeout' });
    ticketing.createTicket.mockResolvedValue(ADDED);
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    const later = { narrative: 'Patient asking about a refill, also a second drop.' };
    await call(agent, 'create_pcp_task', later);
    await call(agent, 'create_pcp_task', later);
    const r = await call(agent, 'create_pcp_task', later);

    expect(posts()).toHaveLength(4);
    expect(r.details_added).toBe(true);
    for (let k = 1; k <= MAX_LATER_DETAILS; k += 1) {
      await call(agent, 'create_pcp_task', { narrative: `Another detail ${k}.` });
    }
    expect(posts(), 'two failed sends did not spend the cap').toHaveLength(4 + MAX_LATER_DETAILS - 1);
  });

  it('a different ticket number coming back is not reported as added to this one', async () => {
    ticketing.createTicket.mockReset();
    ticketing.createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-70002' });
    ticketing.createTicket.mockResolvedValue({ success: true, detailsAdded: true, ticketNumber: 'VA-79999' });
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    const r = await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill and a sample.' });

    expect(r).toMatchObject({ details_added: false, ticketNumber: 'VA-70002' });
  });

  it('two concurrent calls with the same detail send it once (Codex P2 on #585)', async () => {
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    const later = { narrative: 'Patient asking about a refill, also a second drop.' };
    const [a, b] = await Promise.all([call(agent, 'create_pcp_task', later), call(agent, 'create_pcp_task', later)]);

    expect(posts()).toHaveLength(2);
    expect([a.details_added, b.details_added].filter((x) => x === true)).toHaveLength(1);
  });

  it('concurrent different details do not pass the cap', async () => {
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    await Promise.all(
      Array.from({ length: MAX_LATER_DETAILS + 3 }, (_, k) => call(agent, 'create_pcp_task', { narrative: `Detail ${k}.` })),
    );

    expect(posts().length).toBeGreaterThan(1);
    expect(posts().length).toBeLessThanOrEqual(1 + MAX_LATER_DETAILS);
  });

  it('a callback changed back to the one filed is sent as the last word (Codex P2 on #585)', async () => {
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    const words = { narrative: 'Patient asking about a refill.' };
    await call(agent, 'create_pcp_task', words);
    await call(agent, 'record_pcp_intake', { callbackNumber: '9095550188' });
    await call(agent, 'create_pcp_task', words);
    await call(agent, 'record_pcp_intake', { callbackNumber: '9095550123' });
    const r = await call(agent, 'create_pcp_task', words);

    expect(posts()).toHaveLength(3);
    expect(posts()[2].patientPhone).toBe('9095550123');
    expect(posts()[2].description).toContain('Callback number given after filing: 9095550123');
    expect(r.details_added).toBe(true);
  });

  it('a narrative-only addition after a callback correction carries the corrected number (Codex P2 on #585)', async () => {
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    await call(agent, 'record_pcp_intake', { callbackNumber: '9095550188' });
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill and a sample.' });

    expect(posts()).toHaveLength(3);
    expect(posts()[2].patientPhone).toBe('9095550188');
    expect(posts()[2].description).not.toContain('Callback number given after filing');
  });

  it('a send in flight counts for the dedupe and the cap', () => {
    const base = { payload: { patientPhone: '9095550123', description: 'x' } as any, sent: ['first|9095550123'] };
    expect(planLaterDetail({ ...base, pending: ['later|9095550123'] }, 'later', '9095550123')).toEqual({ send: false, why: 'nothing_new' });
    expect(planLaterDetail({ ...base, pending: ['a|', 'b|', 'c|'] }, 'another', '9095550123')).toEqual({ send: false, why: 'cap_reached' });
  });

  it('a callback the caller rejected is not named on the addition (Codex P2 on #585)', () => {
    const filed = {
      payload: { patientPhone: '9095550123', description: 'x', callData: { callSid: 'CA1' } } as any,
      sent: ['patient asking about a refill.|9095550123'],
    };
    const plan = planLaterDetail(filed, 'Patient asking about a refill, new number.', '9095550188', undefined, (n) => n === '9095550188');

    expect(plan.send).toBe(true);
    if (!plan.send) return;
    expect(plan.params.description).not.toContain('9095550188');
    expect(plan.params.patientPhone).toBe('9095550123');
  });

  it(`at most ${MAX_LATER_DETAILS} additions for one filing`, async () => {
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', PATIENT);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a refill.' });
    for (let i = 1; i <= MAX_LATER_DETAILS + 3; i += 1) {
      await call(agent, 'create_pcp_task', { narrative: `Patient asking about a refill, detail ${i}.` });
    }

    expect(posts()).toHaveLength(1 + MAX_LATER_DETAILS);
  });

  it('a records request that filed through Medical Records is still handed back, not re-sent', async () => {
    const agent = freshCall(sid());
    await call(agent, 'record_pcp_intake', {
      callerName: 'Pat Example',
      callerOrganization: 'Regional Care Partners',
      callerRole: 'medical assistant',
      callPurpose: 'patient_medical_records_request',
      patientFirstName: 'A',
      patientLastName: 'B',
      patientDob: '1973-03-17',
      callbackNumber: '9095550123',
      recordsDeliveryMethod: 'fax',
      recordsDeliveryDestination: '9095550199',
    });
    await call(agent, 'create_pcp_task', { narrative: 'Requesting a copy of the records, to be faxed.' });
    const r = await call(agent, 'create_pcp_task', { narrative: 'Requesting a copy of the records, to be faxed, urgently.' });

    expect(posts()).toHaveLength(1);
    expect(r.alreadyFiled).toBe(true);
  });
});
