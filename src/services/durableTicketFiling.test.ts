/**
 * A request that could not be POSTed is not a request that is gone.
 *
 * The gap this closes, measured: on 2026-08-31 the n8n gateway hit its monthly
 * execution cap and answered create-ticket with a 200 and a non-JSON body from
 * 20:16 UTC until the URL was flipped the next morning. 286 filing attempts
 * were rejected. 107 distinct requests had to be reconstructed by hand from
 * call transcripts afterwards, and 24 of them still cannot be filed at all,
 * because the only copy of the payload was a local variable in a tool handler
 * that had already returned.
 *
 * `TicketOutboxService` was written for exactly this and the four queue tools
 * — optical, surgery, tech, records, the lines carrying every live queue call —
 * were never wired into it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

const createTicket = vi.fn();
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: { createTicket: (...a: unknown[]) => createTicket(...a) },
}));

const writeToOutbox = vi.fn();
const attemptSend = vi.fn();
const storedFiling = vi.fn();
vi.mock('./ticketOutboxService', async (importOriginal) => {
  // The envelope helpers stay REAL. Stubbing `wrapCreateTicketPayload` would
  // make this suite agree with itself about the discriminator while the outbox
  // read a different one, which is the only way this wiring can silently fail.
  const actual = await importOriginal<typeof import('./ticketOutboxService')>();
  return { ...actual, TicketOutboxService: { writeToOutbox, attemptSend, storedFiling } };
});

// Registration is an import side effect, and askAsFor reads the registry — so
// the wording assertion below is only meaningful with the tool actually loaded,
// which is always true in a live process because the agent built it.
await import('../tools/sharedPatientTools');
await import('../tools/surgeryTools');
await import('../tools/opticalTools');
await import('../tools/techTools');
await import('../tools/medicalRecordsTools');

const { createTicketDurable, postFailureToolResult, missingFieldFromError } = await import('./durableTicketFiling');
const { CREATE_TICKET_PAYLOAD_KIND } = await import('./ticketOutboxService');

/**
 * What optical files when the caller's words do not fit any of its eighteen
 * reasons: department 1, type 66, reason 536 — "Other - See Description".
 *
 * Chosen deliberately as the fixture. This triple is what the legacy outbox
 * path would REWRITE (getValidatedTicketIds knows neither type 66 nor reason
 * 536, so it derives 1 / 1 / 1, "New Rx - Frame Selection"), and the round-trip
 * test in ticketOutboxService.test.ts turns that into an assertion.
 */
const OPTICAL_OTHER = {
  departmentId: 1,
  requestTypeId: 66,
  requestReasonId: 536,
  patientFirstName: 'Wayne',
  patientLastName: 'Fabian',
  patientPhone: '7605551234',
  description: 'The arm snapped off my frames and I need to know what to do.',
  priority: 'medium' as const,
  callData: { agentUsed: 'optical', callSid: 'CA00000000000000000000000000000001' },
  idempotencyKey: 'call-CA00000000000000000000000000000001',
};

beforeEach(() => {
  vi.resetAllMocks();
  writeToOutbox.mockResolvedValue({ outboxId: 'ob-1', alreadyExists: false });
  attemptSend.mockImplementation(async (outboxId: string) => {
    const result = await createTicket(writeToOutbox.mock.calls[writeToOutbox.mock.calls.length - 1][0].params);
    return { ...result, outboxId, ...(!result.success && (result.statusCode === 400 || result.statusCode === 422) ? { terminal: true } : {}) };
  });
});

describe('the happy path', () => {
  it('persists before returning the ticket', async () => {
    createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-52001' });

    const res = await createTicketDurable(OPTICAL_OTHER);

    expect(res.ticketNumber).toBe('VA-52001');
    expect(res.queued).toBeUndefined();
    expect(writeToOutbox).toHaveBeenCalledOnce();
  });
});

describe('a failed POST leaves the request somewhere', () => {
  it('persists the payload the API refused, byte for byte', async () => {
    // The outage signature: HTTP 200, body was not JSON.
    createTicket.mockResolvedValue({
      success: false,
      error: 'Invalid JSON response from ticketing API: 200',
    });

    const res = await createTicketDurable(OPTICAL_OTHER);

    expect(res.queued).toBe(true);
    expect(res.outboxId).toBe('ob-1');
    expect(writeToOutbox).toHaveBeenCalledOnce();

    const [payload, callSid] = writeToOutbox.mock.calls[0];
    expect(payload.kind).toBe(CREATE_TICKET_PAYLOAD_KIND);
    // Not "the same department" — the same OBJECT. Everything the tool resolved
    // with the caller on the line (the office, the provider, the catch-all
    // triple, the caller's own words) has to come back out unchanged, and the
    // only way to assert that is on the whole payload.
    expect(payload.params).toEqual(createTicket.mock.calls[0][0]);
    expect(callSid).toBe('CA00000000000000000000000000000001');
  });

  it('does not throw when the database is down too', async () => {
    createTicket.mockResolvedValue({ success: false, error: 'Ticketing system unreachable' });
    writeToOutbox.mockRejectedValue(new Error('ECONNREFUSED'));

    // Both stores unreachable is the one case this genuinely cannot fix. What
    // it must not do is turn it into a thrown error inside a live call.
    const res = await createTicketDurable(OPTICAL_OTHER);
    expect(res.queued).toBe(false);
    expect(res.success).toBe(false);
  });

  it('gives back the ticket number when a retry already filed it', async () => {
    // The worker runs every 60s. A caller repeating themselves can put a second
    // tool call on the far side of a successful retry — that must read the
    // number back, not file a second ticket.
    createTicket.mockResolvedValue({ success: false, error: 'timeout' });
    writeToOutbox.mockResolvedValue({
      outboxId: 'ob-1',
      alreadyExists: true,
      status: 'sent',
      ticketNumber: 'VA-52002',
    });

    const res = await createTicketDurable(OPTICAL_OTHER);
    expect(res.success).toBe(true);
    expect(res.ticketNumber).toBe('VA-52002');
    expect(res.queued).toBeUndefined();
  });
});

describe('de-duplication must not become the loss it prevents', () => {
  it('files unkeyed when the CallSid is a sentinel, so two callers cannot collide', async () => {
    // `call-unknown` is unique across the whole outbox table. Keying on a
    // sentinel would mean the second caller of the day to fail on one hits
    // onConflictDoNothing and their request is dropped — this module's exact
    // failure mode, reintroduced by its own idempotency. The tools already
    // guard the API key with isTwilioCallSid; deriving the outbox key from that
    // same field is what inherits the guard.
    createTicket.mockResolvedValue({ success: false, error: 'timeout' });
    const sentinel = { ...OPTICAL_OTHER, callData: { agentUsed: 'optical', callSid: 'unknown' } };
    delete (sentinel as { idempotencyKey?: string }).idempotencyKey;

    await createTicketDurable(sentinel);
    await createTicketDurable({ ...sentinel, patientLastName: 'Nguyen', patientPhone: '7605559999' });

    expect(writeToOutbox).toHaveBeenCalledTimes(2);
    expect(writeToOutbox.mock.calls[0][1]).toBeUndefined();
    expect(writeToOutbox.mock.calls[1][1]).toBeUndefined();
    // Both requests are held, and they are different requests.
    expect(writeToOutbox.mock.calls[0][0].params.patientLastName).toBe('Fabian');
    expect(writeToOutbox.mock.calls[1][0].params.patientLastName).toBe('Nguyen');
  });
});

describe('what the agent is told to say', () => {
  it('promises follow-up, no ticket number, and never a call back', async () => {
    const out = postFailureToolResult({ success: false, queued: true, outboxId: 'ob-1' });
    expect(out.success).toBe(true);
    expect((out as { filed_pending?: boolean }).filed_pending).toBe(true);
    // Standing instruction 10: nobody is told to call back. The phrase IS in
    // the message — as a prohibition on the model, which is the only place it
    // belongs. Asserting its absence would have failed on the fix itself.
    expect(out.message).toMatch(/do not ask them to call back/i);
    expect(out.message).not.toMatch(/please call|call us back at|try again later/i);
    // A model handed "recorded" with no number will invent one unless told.
    expect(out.message).toMatch(/no ticket number/i);
  });

  it('still refuses when nothing captured the request', async () => {
    // The client's own message passes through; the far side's text does not
    // (see the record-office tests below).
    const own = 'Ticketing system unreachable: ECONNREFUSED';
    const out = postFailureToolResult({ success: false, queued: false, error: own });
    expect(out.success).toBe(false);
    expect((out as { error?: string }).error).toBe(own);
    expect((out as { retryable?: boolean }).retryable).toBe(true);
  });

  /**
   * THE TOOL RESULT IS A LOG TOO (v116 — Codex thread PRRT_kwDORVukLs6vzltO
   * on #371). The adapter prints `[TOOLS] ← … error:` and `tool_timeline`
   * persists `error`, so an app message echoing `locationOfLastVisit` — the
   * office on the patient's RECORD since v116 — must not reach it.
   */
  describe('the app\'s text never becomes the tool result\'s error', () => {
    const OFFICE = 'Glendora';
    const echo = `Location "${OFFICE}" not found in system`;

    it('on a terminal refusal that names no field', async () => {
      createTicket.mockResolvedValue({ success: false, statusCode: 422, error: echo });
      const res = await createTicketDurable(OPTICAL_OTHER);
      const out = postFailureToolResult(res, 'file_optical_ticket') as { error?: string; retryable?: boolean };
      expect(out.retryable).toBe(false);
      expect(out.error).toContain('HTTP 422');
      expect(JSON.stringify(out)).not.toContain(OFFICE);
    });

    it('on a failure nothing captured', () => {
      const out = postFailureToolResult({ success: false, queued: false, statusCode: 503, error: echo });
      expect(out.success).toBe(false);
      expect((out as { error?: string }).error).toContain('HTTP 503');
      expect(JSON.stringify(out)).not.toContain(OFFICE);
    });
  });
});


/**
 * A REFUSAL IS NOT AN OUTAGE.
 *
 * Measured in the ticketing app's voice_agent_api_logs over the 14 days to
 * 2026-09-01: create-ticket answered HTTP 400 to 664 POSTs from the queue
 * lines, a fifth of everything they sent. 602 of those were one message —
 * "Missing required information: surgeon" — across 181 surgery calls. Three
 * identical doomed POSTs per call, because the tool answered `retryable: true`
 * for every failure and the model obliged. The most recent was 20:11 the day
 * this was written.
 *
 * Without this split the outbox built yesterday would have swallowed all 664:
 * requests that can never send, an alarm tripped continuously by them, and a
 * caller told their request was recorded when the server had refused it.
 */
describe('a payload the server read and refused', () => {
  const REFUSED = {
    success: false,
    statusCode: 400,
    error: 'Missing required information: surgeon. Surgery tickets are assigned by surgeon.',
  };

  it('does not promise a queued retry after a refusal', async () => {
    createTicket.mockResolvedValue(REFUSED);

    const res = await createTicketDurable(OPTICAL_OTHER);

    expect(res.terminal).toBe(true);
    expect(res.queued).toBe(false);
    expect(writeToOutbox).toHaveBeenCalledOnce();
  });

  it('becomes a question for the caller, in the tool\'s own words', async () => {
    createTicket.mockResolvedValue(REFUSED);
    const res = await createTicketDurable(OPTICAL_OTHER);

    const out = postFailureToolResult(res, 'file_surgery_ticket') as {
      success: boolean;
      missingFields?: string[];
      message?: string;
      retryable?: boolean;
    };
    expect(out.success).toBe(false);
    expect(out.missingFields).toEqual(['surgeon']);
    // file_surgery_ticket's own askAs, not a second sentence written here.
    expect(out.message).toMatch(/which surgeon are you seeing/i);
    // The envelope the prompts already teach the agent to answer by speaking.
    expect(out.retryable).toBeUndefined();
  });

  it('reads the field the server named, in the server\'s own words', async () => {
    // Translation happens later, against the tool that is asking — see below.
    expect(missingFieldFromError('Missing required information: office. Optical tickets are assigned by office.')).toBe('office');
    expect(missingFieldFromError('Missing required information: surgeon.')).toBe('surgeon');
    expect(missingFieldFromError('Validation failed')).toBeUndefined();
  });

  /**
   * THE FIELD HAS TO BE ONE THE ASKING TOOL CAN ACTUALLY TAKE — Codex, PR #244.
   *
   * `detectCrossQueue` routes a request from optical, tech or records into
   * Surgery, and the API then refuses it with "Missing required information:
   * surgeon". Only `file_surgery_ticket` has a `surgeon` property; the other
   * three call the same person `provider`, and every filing tool sets
   * `additionalProperties: false`. Handing those agents `missingFields:
   * ['surgeon']` sends them after something they cannot submit — the caller
   * answers and the request still cannot be filed.
   *
   * Production had already done it: optical took that refusal on 2 calls (16
   * POSTs) and tech on 1, in the 14 days to 2026-09-01.
   */
  describe('the refused field is translated per tool', () => {
    const SURGEON_REFUSAL = {
      success: false,
      statusCode: 400,
      error: 'Missing required information: surgeon. Surgery tickets are assigned by surgeon.',
    };

    it('asks surgery for a surgeon', async () => {
      createTicket.mockResolvedValue(SURGEON_REFUSAL);
      const res = await createTicketDurable(OPTICAL_OTHER);
      const out = postFailureToolResult(res, 'file_surgery_ticket') as { missingFields?: string[] };
      expect(out.missingFields).toEqual(['surgeon']);
    });

    it('asks the other three for a provider — the name their schema has', async () => {
      createTicket.mockResolvedValue(SURGEON_REFUSAL);
      const res = await createTicketDurable(OPTICAL_OTHER);
      for (const tool of ['file_optical_ticket', 'file_tech_ticket', 'file_records_ticket']) {
        const out = postFailureToolResult(res, tool) as { missingFields?: string[]; message?: string };
        expect(out.missingFields, `${tool} has no surgeon property`).toEqual(['provider']);
        expect(out.message).toBeTruthy();
      }
    });

    it('calls the office `location` everywhere, because all four do', async () => {
      createTicket.mockResolvedValue({
        success: false,
        statusCode: 400,
        error: 'Missing required information: office. Optical tickets are assigned by office.',
      });
      const res = await createTicketDurable(OPTICAL_OTHER);
      for (const tool of ['file_optical_ticket', 'file_surgery_ticket', 'file_tech_ticket']) {
        expect((postFailureToolResult(res, tool) as { missingFields?: string[] }).missingFields).toEqual(['location']);
      }
    });

    it('refuses plainly rather than naming a field the tool cannot take', async () => {
      // No tool name to resolve against: better a flat refusal than an
      // instruction the agent cannot carry out.
      createTicket.mockResolvedValue(SURGEON_REFUSAL);
      const res = await createTicketDurable(OPTICAL_OTHER);
      const out = postFailureToolResult(res) as { success: boolean; retryable?: boolean; missingFields?: string[] };
      expect(out.missingFields).toBeUndefined();
      expect(out.success).toBe(false);
      expect(out.retryable).toBe(false);
    });
  });

  it('refuses without retrying when the reason names no field', async () => {
    createTicket.mockResolvedValue({
      success: false,
      statusCode: 400,
      error: 'patientPhone: Too big: expected string to have <=20 characters',
    });
    const res = await createTicketDurable(OPTICAL_OTHER);
    const out = postFailureToolResult(res, 'file_optical_ticket') as {
      success: boolean;
      retryable?: boolean;
      error?: string;
    };
    expect(writeToOutbox).toHaveBeenCalledOnce();
    expect(out.success).toBe(false);
    expect(out.retryable).toBe(false);
    // The app's own text is withheld from the tool result (v116, thread
    // PRRT_kwDORVukLs6vzltO): only the status reaches the adapter and timeline.
    expect(out.error).toMatch(/HTTP 400/);
    expect(out.error).not.toMatch(/Too big/);
  });

  it('is terminal even when the refusal body was not JSON', async () => {
    // The Codex finding on PR #244: an empty or non-JSON 400 threw from
    // response.json() before the status was attached, so a permanent refusal
    // was read as an outage and queued.
    createTicket.mockResolvedValue({
      success: false,
      statusCode: 400,
      error: 'Invalid JSON response from ticketing API: 400',
    });
    const res = await createTicketDurable(OPTICAL_OTHER);
    expect(res.terminal).toBe(true);
    expect(writeToOutbox).toHaveBeenCalledOnce();
  });

  it('but the 2026-08-31 outage still gets captured', async () => {
    // The case that must NOT change shape: n8n answered HTTP 200 with a body
    // that is not JSON. Same thrown message, a status that is not a refusal.
    createTicket.mockResolvedValue({
      success: false,
      statusCode: 200,
      error: 'Invalid JSON response from ticketing API: 200',
    });
    const res = await createTicketDurable(OPTICAL_OTHER);
    expect(res.terminal).toBeUndefined();
    expect(res.queued).toBe(true);
    expect(writeToOutbox).toHaveBeenCalledOnce();
  });

  it('still captures the statuses that mean "not now"', async () => {
    // 429 and 408 are the server asking for a retry, which is what the outbox
    // is for. A 503 or a timeout carries no status at all and is already
    // handled above.
    for (const statusCode of [408, 429, 500, 502, 503]) {
      writeToOutbox.mockClear();
      createTicket.mockResolvedValue({ success: false, statusCode, error: 'later' });
      const res = await createTicketDurable(OPTICAL_OTHER);
      expect(res.queued, `HTTP ${statusCode} must be captured`).toBe(true);
      expect(writeToOutbox).toHaveBeenCalledOnce();
    }
  });
});

describe('a row another worker sent reports the priority its send confirmed (github-actions P1 on #504, head 5065f2d4)', () => {
  const SID = 'CA0000000000000000000000000000f504';
  const params = {
    departmentId: 3, requestTypeId: 30, requestReasonId: 155, patientFirstName: 'Testcaller', patientLastName: 'Tech',
    patientPhone: '5555550147', description: 'Refill of latanoprost.', priority: 'high' as const,
    callData: { callSid: SID }, idempotencyKey: `call-${SID}`,
  };

  it.each([
    [{ params, priority: undefined }, undefined],
    [{ params, priority: 'high' }, 'high'],
  ])('stored %o reports %s', async (stored, expected) => {
    // The snapshot said the row still had to be sent; by the time this call
    // claimed it, another worker had sent it, so the answer carries no
    // `cached` and the row is the only witness of what the app said.
    writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-9', alreadyExists: true, status: 'pending' });
    attemptSend.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90009', outboxId: 'ob-9' });
    storedFiling.mockResolvedValueOnce(stored);
    const res = await createTicketDurable(params as never);
    expect(res).toMatchObject({ success: true, ticketNumber: 'VA-90009' });
    expect(res.filedPriority).toBe(expected);
  });
});

describe('an addition the worker already sent reports what its send confirmed (github-actions P2 on #504, head 07e615b6)', () => {
  const SID = 'CA0000000000000000000000000000a507';
  const base = {
    departmentId: 3, requestTypeId: 30, patientFirstName: 'Testcaller', patientLastName: 'Tech',
    patientPhone: '5555550147', callData: { callSid: SID }, idempotencyKey: `call-${SID}`,
  };
  const first = { ...base, requestReasonId: 154, description: 'Refill of artificial tears drops.', priority: 'medium' as const };
  const addition = { ...base, requestReasonId: 155, description: 'Refill of latanoprost.', priority: 'high' as const };

  it.each([
    [{ params: addition, priority: 'high' }, 'high'],
    [{ params: addition, priority: undefined }, 'medium'],
  ])('the addition row stored %o reports %s', async (stored, expected) => {
    writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-first', alreadyExists: true, status: 'sent', ticketNumber: 'VA-90010' });
    storedFiling.mockResolvedValueOnce({ params: first, priority: 'medium' });
    writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-add', alreadyExists: true, status: 'sent', ticketNumber: 'VA-90010' });
    storedFiling.mockResolvedValueOnce(stored);
    const res = await createTicketDurable(addition as never);
    expect(res).toMatchObject({ success: true, ticketNumber: 'VA-90010' });
    expect(res.filedPriority).toBe(expected);
    expect(storedFiling).toHaveBeenLastCalledWith('ob-add');
    expect(attemptSend).not.toHaveBeenCalled();
  });
});

describe('a fresh row reports what its row recorded, not what this call wrote (github-actions P1 on #504, head 670eef2a)', () => {
  const SID = 'CA0000000000000000000000000000a508';
  const params = {
    departmentId: 3, requestTypeId: 30, requestReasonId: 155, patientFirstName: 'Testcaller', patientLastName: 'Tech',
    patientPhone: '5555550147', description: 'Refill of latanoprost.', priority: 'high' as const,
    callData: { callSid: SID }, idempotencyKey: `call-${SID}`,
  };

  it.each([
    // The worker claimed this call's new row first and the app answered a bare
    // replay; the live attempt then answers plain success with no replay flags.
    [{ params, priority: undefined }, undefined],
    [{ params, priority: 'high' }, 'high'],
  ])('a new row whose stored filing is %o reports %s', async (stored, expected) => {
    writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-new', alreadyExists: false });
    attemptSend.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90011', outboxId: 'ob-new' });
    storedFiling.mockResolvedValueOnce(stored);
    const res = await createTicketDurable(params as never);
    expect(res).toMatchObject({ success: true, ticketNumber: 'VA-90011' });
    expect(res.filedPriority).toBe(expected);
    expect(storedFiling).toHaveBeenLastCalledWith('ob-new');
  });

  it('a row that cannot be read confirms nothing', async () => {
    writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-new', alreadyExists: false });
    attemptSend.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90011', outboxId: 'ob-new' });
    storedFiling.mockRejectedValueOnce(new Error('database unavailable'));
    const res = await createTicketDurable(params as never);
    expect(res).toMatchObject({ success: true, ticketNumber: 'VA-90011' });
    expect(res.filedPriority).toBeUndefined();
  });
});

describe('v313 (VA-96098): a records destination given after filing is never "nothing new"', () => {
  const SID = 'CA0000000000000000000000000000d313';
  const base = {
    departmentId: 16, requestTypeId: 44, requestReasonId: 120, patientFirstName: 'Testcaller', patientLastName: 'Records',
    patientPhone: '5555550147', priority: 'medium' as const, callData: { callSid: SID }, idempotencyKey: `call-${SID}`,
  };
  const first = { ...base, description: 'Records request.\nSend to: NOT CAPTURED\nDates needed: everything' };
  const later = { ...base, description: 'Records request.\nSend to: by email\nDates needed: everything' };

  function appAnswersCachedNothingAdded() {
    writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-first', alreadyExists: true, status: 'sent', ticketNumber: 'VA-91313' });
    storedFiling.mockResolvedValueOnce({ params: first, priority: 'medium' });
    writeToOutbox.mockResolvedValueOnce({ outboxId: 'ob-add', alreadyExists: false });
    attemptSend.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-91313', cached: true, detailsAdded: false, outboxId: 'ob-add' });
  }

  it('v309 behaviour, kept for every other repeat: cached with nothing added is nothing_new', async () => {
    appAnswersCachedNothingAdded();
    const res = await createTicketDurable(later as never);
    expect(res).toMatchObject({ success: true, ticketNumber: 'VA-91313', addition: 'nothing_new' });
  });

  it('with addsDestination the model hears not_confirmed, not "already filed"', async () => {
    appAnswersCachedNothingAdded();
    const res = await createTicketDurable(later as never, { addsDestination: true });
    expect(res).toMatchObject({ success: true, ticketNumber: 'VA-91313', addition: 'not_confirmed' });
  });
});

/**
 * v313 (Support Desk, Dec 9): the setup-failure floor's surgery ticket stays a
 * Surgery "Other" with the unassigned exit; it is never refiled as an HVA
 * Appointment Request (VA-95996, VA-95998, VA-96004, VA-96008).
 */
describe('v313: surgeonTie "skip"', () => {
  const SETUP_SURGERY = {
    ...OPTICAL_OTHER,
    departmentId: 2,
    requestTypeId: 65,
    requestReasonId: 535,
    description: 'Call dropped by our phone system before the caller spoke; call back to find out what is needed',
    priority: 'high' as const,
    routingAskExhausted: true as const,
    callData: { agentUsed: 'surgery', callSid: 'CA00000000000000000000000000000002' },
    idempotencyKey: 'call-CA00000000000000000000000000000002-setup-failure',
  };

  it('without skip, a no-surgeon Surgery payload with the ask spent refiles to HVA 9/32 (the v309 behavior)', async () => {
    createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-1' });
    await createTicketDurable({ ...SETUP_SURGERY, description: 'I need a cataract consult' });
    expect(createTicket.mock.calls[0][0]).toMatchObject({ departmentId: 9, requestTypeId: 32 });
  });

  it('with skip, it files as sent: Surgery 2/65/535 with the unassigned exit', async () => {
    createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-2' });
    await createTicketDurable(SETUP_SURGERY, { surgeonTie: 'skip' });
    expect(createTicket.mock.calls[0][0]).toMatchObject({ departmentId: 2, requestTypeId: 65, requestReasonId: 535, routingAskExhausted: true });
  });

  it('with skip, a surgeon refusal is not refiled to HVA', async () => {
    createTicket.mockResolvedValue({ success: false, statusCode: 400, error: 'Missing required information: surgeon.' });
    await createTicketDurable({ ...SETUP_SURGERY, routingAskExhausted: undefined }, { surgeonTie: 'skip' });
    expect(createTicket).toHaveBeenCalledTimes(1);
  });
});
