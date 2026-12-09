/**
 * WHAT THE TICKET SAYS AFTER A BLIND TRANSFER — and the retry storm that lost
 * CAbf717457 entirely.
 *
 * Two defects from 2026-09-08, both proved here before either was fixed.
 *
 * ── 1. THE TICKET MUST NOT SAY CONNECTED ─────────────────────────────────
 *
 * Rosa's design (approved the same day) hands a PCP caller into the call
 * centre's own queue and keeps the ticket "so it's searchable by phone
 * number". The whole value of that ticket is to the staffer who reads it AFTER
 * the caller gave up in hold music. `CONNECTED` tells them the conversation
 * already happened, and the callback they were meant to make does not.
 *
 * Nothing on this path proves a human answered — that is what the keypress did
 * on the warm path, and it is exactly what was traded away.
 *
 * ── 2. A 4xx RETRIED IS A 4xx REPEATED ───────────────────────────────────
 *
 * CAbf717457, 14:47:40 UTC. "I am calling from Loma Linda Surgery Center and I
 * need to speak to a representative." The model read that as a patient call,
 * `detectCrossQueue` matched `surgery center` in SURGERY_CUES and routed the
 * ticket to department 2, and department 2 demands a surgeon:
 *
 *   14:48:06  create-ticket -> 400 "Missing required information: surgeon..."
 *   14:48:19  create-ticket -> 400   (same)
 *   14:48:20  create-ticket -> 400   (same)
 *   14:48:21  create-ticket -> 400   (same)
 *   14:48:22  create-ticket -> 400   (same)
 *   14:48:24  create-ticket -> 400   (same)
 *
 * Six doomed POSTs in eighteen seconds, because this call site answered every
 * failure with `retryable: true`. The agent asked the caller who the surgeon
 * was, on a PCP call, and the caller hung up at 82 seconds with NO ticket and
 * NO transfer. `CreateTicketResponse.statusCode` was added on 2026-09-01 for
 * precisely this distinction — after the same shape cost 602 POSTs across 181
 * surgery calls — and this path never read it.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import type { CreateTicketParams, CreateTicketResponse } from '../../server/services/ticketingApiClient';

/**
 * PIN THE CLOCK — this file was red for exactly one hour every weekday.
 *
 * `PcpDirector` reads the Pacific wall clock: `isLunchClosure()` is true when
 * the local hour is 12 on a weekday, and `eligibleByAsk` is
 * `askedForAPerson && !handoffFailed && !lunchClosure`. So between 12:00 and
 * 12:59 Pacific an explicit ask stops being eligible, the agent files a
 * CREATE_TASK instead of dialling, and every test here that expects a transfer
 * fails. Measured 2026-09-09: green at 11:54 PDT, all 33 tests across the six
 * affected files red from 12:01 PDT, green again with `isLunchClosure` forced
 * off.
 *
 * The director is a module singleton, so its `lunchClosure` injection seam is
 * not reachable from here. Pinning the clock to a weekday MORNING keeps the
 * real closure logic in the path — it is exercised, and correctly returns
 * false — rather than mocking it away. Lunch closure itself is covered by
 * `lunchClosure.test.ts`.
 *
 * Only `Date` is faked; timers stay real, so anything awaiting a timeout still
 * resolves. Same trap as `.agents/memory/measurement-traps.md`: "a test that
 * reads the wall clock is wrong at a predictable time."
 */
const NOT_LUNCH = new Date('2026-09-09T17:00:00Z'); // Wed 10:00 PDT
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOT_LUNCH);
});
afterAll(() => {
  vi.useRealTimers();
});

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../services/toolTimeline', () => ({
  recordingExecute: (_context: unknown, _name: string, execute: (...args: any[]) => unknown) => execute,
}));

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async () => ({ success: true, ticketNumber: 'PCP-57920' })),
  createTicket: vi.fn(async (_payload: CreateTicketParams): Promise<CreateTicketResponse> => ({ success: true, ticketNumber: 'VA-1' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({ ticketingApiClient: ticketing }));

const { createPcpAgent } = await import('../agents/pcpAgent');

/**
 * SPEND THE QUEUE-CHOICE TURN, so these tests keep asserting what they are for.
 *
 * Operator ruling 2026-09-13 put a question in front of every transfer a
 * caller ASKED for: the first `handoff_to_pcp` speaks the warning and returns,
 * and only the attempt after it can dial. That is one extra round-trip in
 * front of every sequence in this file, and none of the behaviour these tests
 * cover — the ticket's shape, the briefing, the words after a failed dial —
 * changed with it.
 *
 * So the turn is spent here rather than by editing forty call sites, which is
 * where a real assertion quietly becomes a vacuous one. It is spent PRECISELY:
 * only a `queue_choice` refusal is swallowed, and anything else comes straight
 * back, so a caller who was never offered the choice (a policy-driven HAND_OFF
 * with no ask) is not silently double-dialled.
 *
 * The re-invocation carries no `callerAcceptedQueue`, which reads as "not
 * established" — the branch that keeps the pre-ruling behaviour exactly:
 * file, then dial. That is the behaviour these files were written against.
 *
 * The choice itself is owned by `queueIsAChoice.test.ts`, mutation-proven
 * there against eight mutations. It is deliberately not re-asserted here.
 */
const queueChoiceSpent = new WeakSet<object>();

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const invoke = async () => {
    const raw = await t.invoke({}, JSON.stringify(args));
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  if (name === 'handoff_to_pcp' && !queueChoiceSpent.has(agent)) {
    queueChoiceSpent.add(agent);
    const offered = await invoke();
    if (offered?.error !== 'queue_choice') return offered;
  }
  return invoke();
}

let n = 0;
function freshCall(handoff: () => Promise<unknown>, metadata: { callSid?: string } = {}) {
  const callId = `CAblind${++n}`;
  return { agent: createPcpAgent(handoff as never, { callId, ...metadata } as never), callId };
}

/** The intake the live 2026-09-08 caller had given by the time he asked. */
const INTAKE = {
  callerName: 'referral coordinator',
  callerRole: 'referral coordinator',
  callerOrganization: 'Optum',
  callerFacilityType: 'ipa_medical_group',
  // Synthetic. The live call's own number never enters the repo.
  callbackNumber: '9515550100',
  callPurpose: 'service_inquiry',
};
const ASKED = 'Caller asked to speak to a representative about a mutual patient.';

/** The handoff payload of the LAST createPcpTicket POST. */
function lastHandoff() {
  const calls = ticketing.createPcpTicket.mock.calls as unknown as Array<[any]>;
  const last = calls[calls.length - 1];
  expect(last, 'no PCP ticket was POSTed at all').toBeTruthy();
  return last[0]?.handoff;
}

beforeEach(() => {
  ticketing.createPcpTicket.mockClear();
  ticketing.createTicket.mockClear();
  ticketing.createPcpTicket.mockImplementation(async () => ({
    success: true,
    ticketNumber: 'PCP-57920',
  }));
});

describe('a blind transfer is recorded as a hand-off, not a connection', () => {
  it('files DIALING and names the queue, so nobody reads it as a finished conversation', async () => {
    const { agent } = freshCall(async () => ({
      ok: true,
      destination: '+17149564300',
      handedToQueue: true,
    }));
    await call(agent, 'record_pcp_intake', INTAKE);
    await call(agent, 'create_pcp_task', { narrative: ASKED });

    const r = await call(agent, 'handoff_to_pcp', { narrative: ASKED });

    expect(r.success).toBe(true);
    expect(r.handoffStatus).toBe('DIALING');
    const handoff = lastHandoff();
    expect(handoff.finalStatus).toBe('DIALING');
    expect(handoff.attempted).toBe(true);
    expect(handoff.destination).toBe('+17149564300');
    // Free text on the ticketing app's side, so the unambiguous word costs
    // nothing from that team — unlike a new enum value.
    expect(handoff.humanAnswerStatus).toBe('TRANSFERRED_TO_QUEUE');
    /**
     * There is no instant at which a human answered, so there is no timestamp
     * to put here. Inventing one would date an event nobody observed.
     */
    expect(handoff.connectedAt).toBeUndefined();
  });

  it('a WARM success is still CONNECTED, with the moment it happened', async () => {
    // The other lanes keep the keypress, and the keypress is real proof.
    // If this ever reads DIALING, the blind change has leaked off PCP.
    const { agent } = freshCall(async () => ({ ok: true, destination: '+18185551234' }));
    await call(agent, 'record_pcp_intake', INTAKE);
    await call(agent, 'create_pcp_task', { narrative: ASKED });

    const r = await call(agent, 'handoff_to_pcp', { narrative: ASKED });

    expect(r.handoffStatus).toBe('CONNECTED');
    const handoff = lastHandoff();
    expect(handoff.finalStatus).toBe('CONNECTED');
    expect(handoff.humanAnswerStatus).toBe('CONNECTED');
    expect(handoff.connectedAt).toBeTruthy();
  });

  /**
   * `DIALING` and `CONNECTED` are both in the ticketing app's own
   * `PCP_HANDOFF_STATUSES` (lib/pcp/pcp-ticket.ts), whose schema is
   * `.strict()`. That strictness is not hypothetical: on 2026-09-08 an
   * undeclared FIELD refused 19 of 19 HAND_OFF payloads and killed the PCP
   * transfer outright. An undeclared enum VALUE would do the same.
   */
  it('sends only a status that side already declares', async () => {
    const declared = [
      'NOT_REQUESTED', 'REQUESTED', 'HANDOFF_UNAVAILABLE',
      'DIALING', 'CONNECTED', 'NO_ANSWER', 'FAILED',
    ];
    for (const outcome of [
      { ok: true, destination: '+1714', handedToQueue: true },
      { ok: true, destination: '+1714' },
      { ok: false, status: 'NO_ANSWER', reason: 'office_no_answer', destination: '+1714' },
      { ok: false, status: 'FAILED', reason: 'caller_redirect_failed', destination: '+1714' },
    ]) {
      ticketing.createPcpTicket.mockClear();
      const { agent } = freshCall(async () => outcome);
      await call(agent, 'record_pcp_intake', INTAKE);
      await call(agent, 'create_pcp_task', { narrative: ASKED });
      await call(agent, 'handoff_to_pcp', { narrative: ASKED });
      expect(declared).toContain(lastHandoff().finalStatus);
    }
  });
});

describe('CAbf717457 — the refusal that was retried six times', () => {
  /**
   * The exact 400 the live call got, six times. The department-2 surgeon gate
   * is reached because the caller said "Loma Linda Surgery Center" and
   * `detectCrossQueue` reads `surgery center` as a subject cue.
   */
  const SURGEON_400 = {
    success: false,
    statusCode: 400,
    error:
      'Missing required information: surgeon. Surgery tickets are assigned by ' +
      'surgeon — ask who their surgeon is, or who performed their consult.',
  };

  const PATIENT_TASK = {
    narrative: 'Caller from Loma Linda Surgery Center needs to speak to a representative.',
  };

  async function freshPatientCall(metadata: { callSid?: string } = {}) {
    const current = freshCall(async () => ({ ok: false, status: 'FAILED' }), metadata);
    const { agent } = current;
    await call(agent, 'record_pcp_intake', {
      callerName: 'Test Caller',
      callbackNumber: '9515550100',
      callPurpose: 'patient_caller',
    });
    return current;
  }

  async function patientCallHitting(response: Record<string, unknown>) {
    ticketing.createTicket.mockImplementation(async () => response as never);
    const { agent } = await freshPatientCall();
    return call(agent, 'create_pcp_task', PATIENT_TASK);
  }

  it('does NOT tell the model to try again when the server refused the payload', async () => {
    const r = await patientCallHitting(SURGEON_400);
    expect(r.success).toBe(false);
    // The flag the model obliged six times in eighteen seconds.
    expect(r.retryable).toBeUndefined();
  });

  // v307 (VA-95838): the retry is the no-surgeon refile (HVA appointment
  // request), never the unassigned exit into Surgery.
  it('tries the no-surgeon refile once and stops re-asking if it is also refused', async () => {
    const r = await patientCallHitting(SURGEON_400);
    expect(ticketing.createTicket).toHaveBeenCalledTimes(2);
    expect(ticketing.createTicket).toHaveBeenLastCalledWith(expect.objectContaining({ departmentId: 9, requestTypeId: 32 }));
    expect(ticketing.createTicket.mock.calls[1][0].routingAskExhausted).toBeUndefined();
    expect(r.guidance).toContain('Do not ask for an office or surgeon');
    expect(r.guidance).toContain('No ticket was created');
  });

  it.each([400, 422])('does not POST again after the no-surgeon refile receives HTTP %s', async (statusCode) => {
    ticketing.createTicket.mockResolvedValueOnce(SURGEON_400 as never);
    ticketing.createTicket.mockResolvedValue({ ...SURGEON_400, statusCode } as never);
    const { agent, callId } = await freshPatientCall();
    const refused = await call(agent, 'create_pcp_task', PATIENT_TASK);
    expect(ticketing.createTicket).toHaveBeenCalledTimes(2);

    // Rebuilding the agent must retain the call's exhausted state too.
    const rebuilt = createPcpAgent(async () => ({ ok: false, status: 'FAILED' }), { callId });
    const again = await call(rebuilt, 'create_pcp_task', PATIENT_TASK);
    expect(again).toEqual(refused);
    await call(agent, 'create_pcp_task', { ...PATIENT_TASK, urgency: 'high' });
    expect(ticketing.createTicket).toHaveBeenCalledTimes(2);
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
  });

  it.each([undefined, 'unknown', 'latest', 'CA00000000000000000000000000000042'])(
    'deduplicates a no-surgeon refile whose response was lost (callSid: %s)',
    async (callSid) => {
      const filed = new Map<string, string>();
      let ticketsCreated = 0;
      ticketing.createTicket.mockImplementation(async (payload) => {
        const cached = payload.idempotencyKey ? filed.get(payload.idempotencyKey) : undefined;
        if (cached) return { success: true, ticketNumber: cached };
        if (payload.departmentId === 2) return SURGEON_400 as never;
        const ticketNumber = `VA-${++ticketsCreated}`;
        if (payload.idempotencyKey) filed.set(payload.idempotencyKey, ticketNumber);
        if (ticketsCreated === 1) return { success: false, error: 'Response timed out' } as never;
        return { success: true, ticketNumber };
      });
      const { agent, callId } = await freshPatientCall({ callSid });
      const timedOut = await call(agent, 'create_pcp_task', PATIENT_TASK);
      expect(timedOut.retryable).toBe(true);
      const rebuilt = createPcpAgent(async () => ({ ok: false, status: 'FAILED' }), { callId, callSid });
      const recovered = await call(rebuilt, 'create_pcp_task', PATIENT_TASK);

      expect(recovered.success).toBe(true);
      expect(recovered.ticketNumber).toBe('VA-1');
      expect(ticketsCreated).toBe(1);
      const payloads = ticketing.createTicket.mock.calls.map(([payload]) => payload);
      expect(payloads[1]).toMatchObject({ departmentId: 9, requestTypeId: 32 });
      expect(payloads[1].routingAskExhausted).toBeUndefined();
      const keyBase = callSid === 'CA00000000000000000000000000000042' ? callSid : callId;
      expect(payloads.map((payload) => payload.idempotencyKey)).toEqual(
        payloads.map(() => `${keyBase}-pcp-patient`),
      );
    },
  );

  it.each(['unknown', 'latest', 'none', 'N/A', 'CAinvalid'])(
    'keeps unrelated patient filings separate with a shared CallSid sentinel (%s)',
    async (callSid) => {
      // Model the endpoint's global idempotency cache across two calls.
      const filed = new Map<string, string>();
      ticketing.createTicket.mockImplementation(async (payload) => {
        const key = payload.idempotencyKey!;
        const cached = filed.get(key);
        if (cached) return { success: true, ticketNumber: cached };
        if (payload.departmentId === 2) return SURGEON_400 as never;
        const ticketNumber = `VA-${filed.size + 1}`;
        filed.set(key, ticketNumber);
        return { success: true, ticketNumber };
      });
      const first = await freshPatientCall({ callSid });
      const second = await freshPatientCall({ callSid });
      const firstResult = await call(first.agent, 'create_pcp_task', PATIENT_TASK);
      const secondResult = await call(second.agent, 'create_pcp_task', PATIENT_TASK);

      expect(firstResult).toMatchObject({ success: true, ticketNumber: 'VA-1' });
      expect(secondResult).toMatchObject({ success: true, ticketNumber: 'VA-2' });
      expect(ticketing.createTicket).toHaveBeenCalledTimes(4);
      expect([...filed.keys()]).toEqual([
        `${first.callId}-pcp-patient`, `${second.callId}-pcp-patient`,
      ]);
      expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
    },
  );

  it('gives another patient a new key and their own no-surgeon refile after a refusal', async () => {
    ticketing.createTicket.mockResolvedValue(SURGEON_400 as never);
    const { agent, callId } = await freshPatientCall();
    await call(agent, 'record_pcp_intake', { patientFirstName: 'Test', patientLastName: 'One' });
    await call(agent, 'create_pcp_task', PATIENT_TASK);

    await call(agent, 'record_pcp_intake', { patientFirstName: 'Test', patientLastName: 'Two' });
    ticketing.createTicket.mockResolvedValueOnce(SURGEON_400 as never);
    ticketing.createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-2' });
    const second = await call(agent, 'create_pcp_task', PATIENT_TASK);

    expect(second.ticketNumber).toBe('VA-2');
    const payloads = ticketing.createTicket.mock.calls.map(([payload]) => payload);
    expect(payloads.map((payload) => payload.idempotencyKey)).toEqual([
      `${callId}-pcp-patient`, `${callId}-pcp-patient`,
      `${callId}-pcp-patient-p1`, `${callId}-pcp-patient-p1`,
    ]);
    expect(payloads.map((payload) => payload.departmentId)).toEqual([2, 9, 2, 9]);
    expect(payloads.map((payload) => payload.routingAskExhausted)).toEqual([undefined, undefined, undefined, undefined]);
  });

  /**
   * The distinction is the whole fix, so the OTHER side of it is pinned too:
   * a timeout or a socket reset carries no status and may well work next time.
   * Losing this half would trade a retry storm for a silently dropped request.
   */
  it('still retries when the request never reached a server', async () => {
    const r = await patientCallHitting({
      success: false,
      error: 'Network error - ticketing system unreachable',
    });
    expect(r.retryable).toBe(true);
  });

  it('still retries a 5xx, which is the server failing rather than refusing', async () => {
    const r = await patientCallHitting({
      success: false,
      statusCode: 503,
      error: 'Service Unavailable',
    });
    expect(r.retryable).toBe(true);
  });
});
