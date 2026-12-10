/**
 * WHAT GOES INTO THE OUTBOX HAS TO COME BACK OUT UNCHANGED.
 *
 * The outbox was built for the answering-service path, whose payload is
 * unvalidated when it is written — so `attemptSend` validates it on the way
 * out, through `getValidatedTicketIds`.
 *
 * A queue payload is the opposite: optical, surgery, tech and records each
 * resolve the office, the provider and the triple with the caller on the line,
 * against their own department's taxonomy, and `getValidatedTicketIds` does not
 * know that taxonomy. Run one through it and the ticket changes on the way out.
 * The catch-all triple below is the proof case, and the second test here is the
 * measurement of it rather than a claim about it.
 *
 * There were no tests for this file at all before 2026-09-01.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { NO_SURGEON_STAFF_NOTE } from './noSurgeonConsult';

// ---------------------------------------------------------------- fake db --
// A chainable stand-in for drizzle's builder. Every method returns the builder;
// the builder is thenable, and resolves to the next queued result. Results are
// queued per statement so one test can drive the claim and the write that
// follows it.
const updateResults: unknown[] = [];
const selectResults: unknown[] = [];
const insertResults: unknown[] = [];
const setPayloads: Record<string, unknown>[] = [];
/**
 * The columns each `.where(...)` was built from, in call order.
 *
 * The fake db cannot evaluate a drizzle condition, so a test that only queues a
 * result proves nothing about the WHERE that asked for it — which is how the
 * reopen's concurrency guard survived its own mutation. Recording the columns
 * makes the guard observable: a reopen keyed on the id ALONE and one keyed on
 * the id AND the status are different statements, and only the second is safe.
 */
const whereCols: string[][] = [];

function columnsOf(node: unknown, out: string[] = []): string[] {
  const n = node as { name?: unknown; table?: unknown; queryChunks?: unknown[] } | null;
  if (!n || typeof n !== 'object') return out;
  if (typeof n.name === 'string' && 'table' in n) out.push(n.name);
  for (const chunk of n.queryChunks ?? []) columnsOf(chunk, out);
  return out;
}

function chain(next: () => unknown) {
  const self: Record<string, unknown> = {};
  for (const m of ['from', 'limit', 'values', 'onConflictDoNothing', 'returning', 'groupBy']) {
    self[m] = () => self;
  }
  self.where = (condition: unknown) => {
    whereCols.push(columnsOf(condition));
    return self;
  };
  self.set = (v: Record<string, unknown>) => {
    setPayloads.push(v);
    return self;
  };
  self.then = (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) =>
    Promise.resolve(next()).then(ok, err);
  return self;
}

vi.mock('../../server/db', () => ({
  db: {
    // A queued function is evaluated when its statement runs, so a test can
    // answer a later claim with the payload an earlier write stored.
    update: () => chain(() => {
      const next = updateResults.shift();
      return typeof next === 'function' ? (next as () => unknown)() : next;
    }),
    select: () => chain(() => selectResults.shift() ?? []),
    insert: () => chain(() => insertResults.shift() ?? []),
  },
}));

vi.mock('../../server/storage', () => ({
  storage: { releaseTicketCreationLock: vi.fn(), updateCallLog: vi.fn() },
}));

const createTicket = vi.fn();
const lookupProviderAndLocation = vi.fn();
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: {
    createTicket: (...a: unknown[]) => createTicket(...a),
    lookupProviderAndLocation: (...a: unknown[]) => lookupProviderAndLocation(...a),
  },
  lookupWasUnavailable: (r: { outcome?: string; success?: boolean } | null | undefined) =>
    r?.outcome === 'unavailable' || r?.success === false,
}));

const { TicketOutboxService, wrapCreateTicketPayload, afterRefusal, routingFieldRefused, heldRoutingExitNote, firstFilingWithoutTheExit } =
  await import('./ticketOutboxService');

describe('checking whether an outbox payload was refused', () => {
  it.each([
    ['dead_letter', 400, true],
    ['dead_letter', 422, true],
    ['dead_letter', null, false],
    ['dead_letter', 503, false],
    ['pending', 400, false],
    ['sent', 400, false],
  ])('only recognizes a terminal refusal: %s, %s', async (status, refusalStatusCode, expected) => {
    selectResults.push([{ status, refusalStatusCode }]);
    expect(await TicketOutboxService.wasRefused('ob-1')).toBe(expected);
    expect(whereCols[0]).toContain('id');
    expect(setPayloads).toHaveLength(0);
  });

  it('returns false when the outbox entry is absent', async () => {
    expect(await TicketOutboxService.wasRefused('missing')).toBe(false);
  });
});

/**
 * Optical's "Other - See Description": department 1, type 66, reason 536.
 *
 * Wayne created these per-department catch-alls on 2026-08-12 precisely so an
 * unclassifiable request could keep the caller's own words instead of being
 * given a category it never claimed. `getValidatedTicketIds` has never heard of
 * type 66 or reason 536 — they postdate its tables — so it derives department
 * 1's default type (1, Frame Selection) and that type's default reason (1, New
 * Rx - Frame Selection).
 */
const OPTICAL_OTHER = {
  departmentId: 1,
  requestTypeId: 66,
  requestReasonId: 536,
  patientFirstName: 'Wayne',
  patientLastName: 'Fabian',
  patientPhone: '7605551234',
  locationId: 12,
  providerId: 44,
  description: 'The arm snapped off my frames.',
  priority: 'high' as const,
  callData: { agentUsed: 'optical', callSid: 'CA0001' },
  idempotencyKey: 'call-CA0001',
};

function entry(payload: unknown, extra: Record<string, unknown> = {}) {
  return [{
    id: 'ob-1',
    callSid: 'CA0001',
    callLogId: null,
    payload,
    retryCount: 0,
    ...extra,
  }];
}

beforeEach(() => {
  vi.clearAllMocks();
  updateResults.length = 0;
  selectResults.length = 0;
  insertResults.length = 0;
  setPayloads.length = 0;
  whereCols.length = 0;
  createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-52100', ticketId: 9001 });
  lookupProviderAndLocation.mockResolvedValue({ success: true, outcome: 'matched', locationId: null });
});

describe('a queue payload is re-sent exactly as the tool built it', () => {
  it.each([true, false])('retains history provenance through durable retry (queue payload: %s)', async (queuePayload) => {
    const params = { ...OPTICAL_OTHER, patientFirstName: 'Alex', patientLastName: 'Synthetic',
      locationOfLastVisit: 'Synthetic Surgery Center', locationSource: 'history' as const, locationIdSource: 'history' as const };
    lookupProviderAndLocation.mockResolvedValue({ success: true, locationId: 91 });
    const payload = JSON.parse(JSON.stringify(queuePayload ? wrapCreateTicketPayload(params) : params));
    updateResults.push(entry(payload), undefined);
    await TicketOutboxService.attemptSend('ob-1');
    expect(createTicket.mock.lastCall?.[0]).toMatchObject({ locationOfLastVisit: 'Synthetic Surgery Center',
      locationSource: 'history', locationIdSource: 'history', locationId: queuePayload ? 12 : 91 });
  });

  it('keeps the whole triple, the ids and the caller\'s words', async () => {
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER)), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.success).toBe(true);
    expect(createTicket).toHaveBeenCalledOnce();
    expect(createTicket.mock.calls[0][0]).toEqual(OPTICAL_OTHER);
    // Never re-derived: the office and provider the tool resolved with the
    // caller on the line are on the payload, and looking them up again 40
    // minutes later can return something different.
    expect(lookupProviderAndLocation).not.toHaveBeenCalled();
  });

  it('is why the legacy path could not simply be reused', async () => {
    // THE CONTROL. A queue triple stored in the OLD unmarked shape takes the
    // validating branch. Optical's own Other pair (1/66/536) is now accepted
    // there too, so the control uses a triple the legacy tables still
    // rewrite: department 1 carrying Technicians' Other pair (72/542). That is
    // correct for an answering-service payload, and it is what would happen to
    // queue tickets if the verbatim branch above did not exist.
    updateResults.push(entry({ ...OPTICAL_OTHER, requestTypeId: 72, requestReasonId: 542, callData: undefined }), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const sent = createTicket.mock.calls[0][0];
    expect(sent.departmentId).toBe(1);
    expect(sent.requestTypeId).not.toBe(72);
    expect(sent.requestReasonId).not.toBe(542);
    expect(sent.requestTypeId).toBe(1); // Frame Selection
    expect(sent.requestReasonId).toBe(1); // New Rx - Frame Selection
  });

  it('marks the entry sent with the number the API gave back', async () => {
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER)), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const marked = setPayloads.find((p) => p.status === 'sent');
    expect(marked?.ticketNumber).toBe('VA-52100');
    expect(marked?.externalTicketId).toBe(9001);
  });
});

describe('the retry window has to outlast an outage', () => {
  it('backs off towards a 30-minute ceiling instead of doubling forever', async () => {
    createTicket.mockResolvedValue({ success: false, error: 'Invalid JSON response: 200' });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 8 }), undefined);

    const before = Date.now();
    await TicketOutboxService.attemptSend('ob-1');

    const failed = setPayloads.find((p) => p.status === 'failed');
    expect(failed).toBeTruthy();
    const waitMs = (failed!.nextRetryAt as Date).getTime() - before;
    // Uncapped this would be 30s * 2^8 = 128 minutes, and growing.
    expect(waitMs).toBeGreaterThan(29 * 60_000);
    expect(waitMs).toBeLessThanOrEqual(30 * 60_000 + 1_000);
  });

  it('still dead-letters, and the payload is still there when it does', async () => {
    createTicket.mockResolvedValue({ success: false, error: 'Invalid JSON response: 200' });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 11 }), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const dead = setPayloads.find((p) => p.status === 'dead_letter');
    expect(dead).toBeTruthy();
    expect(dead!.nextRetryAt).toBeNull();
    // Nothing clears `payload`, so a dead letter is a request a human can still
    // file. That is the whole reason it is worth writing before sending.
    expect(dead!.lastError).toMatch(/Invalid JSON/);
  });
});


/**
 * THE WORKER HAS NEVER RE-SENT ANYTHING — found by Codex on PR #244.
 *
 * `processRetries` used to mark every due row `sending` with a fresh
 * `updatedAt` and then call `attemptSend`, whose own claim accepts only
 * `pending`, `failed`, or a `sending` row whose two-minute lease has expired.
 * A row just marked `sending` matched none of them, so every entry came back
 * "already being processed by another worker", and the next tick refreshed the
 * lease and repeated it. Rows sat in `sending` for ever.
 *
 * The production table agrees: 36 rows, all `sent`, newest 2026-08-22, every
 * one sent by syncAgentService calling `attemptSend` directly on a fresh row.
 * Nothing has ever left through the worker.
 *
 * Harmless while the answering-service path sent inline. Not harmless now the
 * queue tools depend on this to send what a failed POST left behind.
 */
describe('the retry worker', () => {
  it('actually sends a row that is due', async () => {
    // db.select() -> the due ids; then attemptSend's own claim, then its
    // mark-sent write.
    selectResults.push([{ id: 'ob-1' }]);
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER)), undefined);

    const sent = await TicketOutboxService.processRetries();

    expect(sent).toBe(1);
    expect(createTicket).toHaveBeenCalledOnce();
    expect(setPayloads.find((p) => p.status === 'sent')?.ticketNumber).toBe('VA-52100');
  });

  it('does not claim the row before attemptSend does', async () => {
    // The regression itself: any write here puts the row into a state
    // attemptSend refuses, and one claimer is the whole reason two workers are
    // safe. Exactly one `sending` write should happen per entry — attemptSend's.
    selectResults.push([{ id: 'ob-1' }]);
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER)), undefined);

    await TicketOutboxService.processRetries();

    expect(setPayloads.filter((p) => p.status === 'sending')).toHaveLength(1);
  });

  it('does nothing when nothing is due', async () => {
    selectResults.push([]);
    expect(await TicketOutboxService.processRetries()).toBe(0);
    expect(createTicket).not.toHaveBeenCalled();
  });
});

/**
 * THE OUTBOX MUST NOT SPEND TWELVE RETRIES ON A "NO" — Codex, PR #244.
 *
 * `createTicketDurable` already refuses to QUEUE a 4xx. But a payload can be
 * holding a permanent refusal all the same: it was captured during a transport
 * outage, when there was no status at all, and only once the far side recovers
 * does it answer "Missing required information: surgeon". Identical bytes,
 * identical answer, twelve times.
 *
 * Two costs, and the second is the one that matters. The row sits ~3.5 hours
 * before dead-lettering; and while fewer than three rows are held the filing
 * alarm's outbox plane stays quiet for exactly that long, so the signal that
 * would have named the problem arrives after the outage it exists to catch.
 *
 * 408 and 429 stay retryable — the server is saying "not now", which is what
 * retrying is for.
 */
describe('a refusal from the far side is not retried', () => {
  it('dead-letters a 400 immediately instead of scheduling a retry', async () => {
    createTicket.mockResolvedValue({
      success: false,
      statusCode: 400,
      error: 'Missing required information: surgeon',
    });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 0 }), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const written = setPayloads.find((p) => p.status === 'dead_letter' || p.status === 'failed');
    expect(written?.status).toBe('dead_letter');
    // No next attempt is scheduled: there is nothing to wait for.
    expect(written?.nextRetryAt).toBeNull();
    // Persisted so the alarm can tell this from a transport dead letter
    // without reading last_error.
    expect(written?.refusalStatusCode).toBe(400);
  });

  it('leaves the payload intact so it can be replayed by hand', async () => {
    // Not the office: since v279 an Optical first filing refused for its office
    // takes the unassigned exit instead of dead-lettering (the v279 describes
    // below). Any other field still dead-letters, which is what this pins.
    createTicket.mockResolvedValue({ success: false, statusCode: 400, error: 'Missing required information: patientFirstName' });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 0 }), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const written = setPayloads.find((p) => p.status === 'dead_letter');
    expect(written).toBeTruthy();
    // A dead letter is a request that still needs filing, not a discarded one.
    expect(written!.payload).toBeUndefined(); // the write never touches it
  });

  it.each([408, 429])('still retries %i — that one means "not now"', async (status) => {
    createTicket.mockResolvedValue({ success: false, statusCode: status, error: 'slow down' });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 0 }), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const written = setPayloads.find((p) => p.status === 'failed' || p.status === 'dead_letter');
    expect(written?.status).toBe('failed');
    expect(written?.nextRetryAt).toBeInstanceOf(Date);
    expect(written?.refusalStatusCode).toBeUndefined();
  });

  it('still retries a transport failure that carries no status at all', async () => {
    // The 08-31 shape: HTTP 200 with a body that is not JSON. No statusCode,
    // so nothing is known about whether the far side read the payload.
    createTicket.mockResolvedValue({ success: false, error: 'Invalid JSON response: 200' });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 0 }), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const written = setPayloads.find((p) => p.status === 'failed' || p.status === 'dead_letter');
    expect(written?.status).toBe('failed');
  });
});

/**
 * THE BACKOFF HAS TO BE PART OF THE CLAIM — Codex, PR #244, round seven.
 *
 * `processRetries` SELECTs the due rows and then sends them one at a time, so
 * the batch is a snapshot. By the time the loop reaches the fifth row, another
 * worker — or the previous interval, still running — may already have failed
 * it and pushed `nextRetryAt` half an hour out. The claim accepted any
 * `failed` row, so the stale selection posted again immediately and burned a
 * retry the backoff had just bought.
 *
 * Twelve attempts is the entire budget between a transport outage and a dead
 * letter. Spending them in the first minute is the difference between
 * surviving an outage and giving up during it.
 *
 * Asserted as source text, deliberately: the fake db above returns queued
 * results and never evaluates a WHERE clause, so a behavioural test here would
 * pass whether or not the predicate exists — which is exactly the kind of test
 * that has already fooled me twice on this branch.
 */
describe('what the atomic claim is allowed to pick up', () => {
  const source = readFileSync(new URL('./ticketOutboxService.ts', import.meta.url), 'utf8');
  const claim = source.slice(source.indexOf('static async attemptSend'), source.indexOf('.returning();'));

  it('only claims a row whose backoff has elapsed', () => {
    expect(claim).toMatch(/dueNow/);
    expect(claim).toMatch(/lte\(ticketOutbox\.nextRetryAt, now\)/);
  });

  it('applies it to both retryable states, not just one', () => {
    expect(claim).toMatch(/eq\(ticketOutbox\.status, 'pending'\), dueNow/);
    expect(claim).toMatch(/eq\(ticketOutbox\.status, 'failed'\), dueNow/);
  });

  it('still claims a pending row that has never failed and so has no due time', () => {
    // A first send carries no nextRetryAt at all; requiring one would strand
    // every newly captured request.
    expect(claim).toMatch(/isNull\(ticketOutbox\.nextRetryAt\)/);
  });

  it('leaves the stale-lease recovery alone', () => {
    // A 'sending' row whose lease expired is recovered on the LEASE, not the
    // backoff — its nextRetryAt belongs to the attempt that died holding it.
    expect(claim).toMatch(/SENDING_LEASE_TIMEOUT_MS/);
    // Anchored on the STATUS arm, not the `.set({ status: 'sending' })` at the
    // top of the claim — the first version of this sliced from there and so
    // covered the whole clause, which made it assert nothing.
    const sendingArm = claim.slice(claim.indexOf("eq(ticketOutbox.status, 'sending')"));
    expect(sendingArm).not.toMatch(/dueNow/);
  });
});

/**
 * A REFUSAL MUST REACH THE CALLER WHO IS STILL ON THE LINE — Codex, PR #244.
 *
 * `attemptSend` dead-letters a 400/422 immediately and nothing retries it. But
 * it returned the same generic failed result as a transport failure, so
 * `SyncAgentService` could not tell them apart and answered both with "your
 * request has been recorded and will be processed shortly" — a promise nothing
 * can keep, on the path that carries the answering service, no-IVR and
 * after-hours.
 *
 * The verdict now travels with the result. What the caller HEARS is asserted in
 * syncAgentService's own tests; this pins that the fact gets out of here.
 */
describe('the terminal verdict leaves the outbox with the result', () => {
  it('marks a refusal terminal and carries its status', async () => {
    createTicket.mockResolvedValue({
      success: false,
      statusCode: 400,
      error: 'Missing required information: surgeon',
    });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 0 }), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.success).toBe(false);
    expect(res.terminal).toBe(true);
    expect(res.statusCode).toBe(400);
  });

  it('leaves a transport failure UNmarked, so it is still reported as retrying', async () => {
    // The 08-31 shape: HTTP 200 with a non-JSON body, no status at all. This
    // one genuinely is retried, and the caller genuinely can be told it was
    // recorded — so `terminal` must stay absent.
    createTicket.mockResolvedValue({ success: false, error: 'Invalid JSON response: 200' });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 0 }), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.success).toBe(false);
    expect(res.terminal).toBeUndefined();
  });

  it('does not mark an exhausted-retry dead letter as terminal', async () => {
    // Twelve failed attempts and a refusal are both dead letters, and they are
    // NOT the same fact: nobody is still on the line for the twelfth retry, and
    // that row was never refused — it was never answered.
    createTicket.mockResolvedValue({ success: false, error: 'Invalid JSON response: 200' });
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER), { retryCount: 11 }), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    const written = setPayloads.find((p) => p.status === 'dead_letter');
    expect(written).toBeTruthy();
    expect(res.terminal).toBeUndefined();
    expect(written?.refusalStatusCode).toBeUndefined();
  });

  it('writes refusal_status_code only for an enumerated payload refusal', () => {
    // markFailed is private and the public path already gates on
    // isTerminalRefusal, so a 401 never reaches terminal=true today. The
    // inner guard is what keeps a later call site from stamping 401 onto
    // the column the alarm keys on. Pin the source, not the sink.
    const source = readFileSync(new URL('./ticketOutboxService.ts', import.meta.url), 'utf8');
    const markFailed = source.slice(
      source.indexOf('private static async markFailed'),
      source.indexOf('static async processRetries'),
    );
    expect(markFailed).toMatch(
      /terminal && isTerminalRefusal\(statusCode\) \? statusCode : undefined/,
    );
    expect(markFailed).toMatch(/persistedRefusal !== undefined \? \{ refusalStatusCode: persistedRefusal \}/);
    expect(markFailed).not.toMatch(/terminal \? statusCode/);
  });
});

/**
 * A DEAD LETTER MUST NOT HOLD THE KEY ITS OWN CORRECTION NEEDS.
 *
 * Codex, PR #244 round twelve, and a consequence of round eleven's fix. That
 * round made a terminal refusal honest: instead of "recorded and will be
 * processed shortly", the caller is now asked for the field the API named. The
 * caller answers, the agent files again — and on the SAME CallSid.
 *
 * `writeToOutbox` keys on `call-<CallSid>` with `onConflictDoNothing`, so the
 * second write found the refused row, kept its stale payload, and returned it.
 * `attemptSend` then declined to claim a `dead_letter` row and returned a
 * result with no `terminal` flag, which fell through to the retryable branch —
 * and the caller who had just supplied the missing surgeon was told their
 * request was recorded. Nothing was going to send it.
 *
 * So the invitation to correct has to reach the row the retry will send. A
 * dead letter filed NOTHING, which is exactly why it is safe to replace: there
 * is no ticket to duplicate. A `sent` row is the opposite and must never be
 * touched — that one really is the duplicate the key exists to stop.
 */
describe('a dead letter must not hold the key its own correction needs', () => {
  it('replaces the refused payload and reopens the row', async () => {
    insertResults.push([]); // the conflict: nothing inserted
    selectResults.push([{ id: 'ob-1', ticketNumber: null, status: 'dead_letter' }]);
    updateResults.push([{ id: 'ob-1' }]); // the reopen won the race

    const corrected = { ...OPTICAL_OTHER, description: 'Dr. Nguyen is the surgeon' };
    const res = await TicketOutboxService.writeToOutbox(
      wrapCreateTicketPayload(corrected as never) as never,
      'CA0001',
    );

    expect(res.outboxId).toBe('ob-1');
    expect(res.status).toBe('pending');

    const reopen = setPayloads.find((p) => p.status === 'pending' && 'payload' in p);
    expect(reopen).toBeTruthy();
    expect(reopen!.retryCount).toBe(0);
    expect(reopen!.refusalStatusCode).toBeNull();
    expect(reopen!.followupNotifiedAt).toBeNull();
    expect(reopen!.resolvedAt).toBeNull();
    // The CORRECTED words, not the ones the API refused.
    expect((reopen!.payload as { params: { description: string } }).params.description).toBe(
      'Dr. Nguyen is the surgeon',
    );
  });

  it('leaves a sent row alone — that one really is the duplicate', async () => {
    insertResults.push([]);
    selectResults.push([{ id: 'ob-1', ticketNumber: 'VA-52100', status: 'sent' }]);

    const res = await TicketOutboxService.writeToOutbox(
      wrapCreateTicketPayload(OPTICAL_OTHER as never) as never,
      'CA0001',
    );

    expect(res.status).toBe('sent');
    expect(res.ticketNumber).toBe('VA-52100');
    expect(setPayloads.some((p) => p.status === 'pending')).toBe(false);
  });

  it('leaves a row still in flight alone', async () => {
    // `failed` is between retries: the worker still owns it and its payload was
    // never refused — only undelivered. Reopening it would reset a backoff that
    // is doing its job.
    insertResults.push([]);
    selectResults.push([{ id: 'ob-1', ticketNumber: null, status: 'failed' }]);

    const res = await TicketOutboxService.writeToOutbox(
      wrapCreateTicketPayload(OPTICAL_OTHER as never) as never,
      'CA0001',
    );

    expect(res.status).toBe('failed');
    expect(setPayloads.some((p) => p.status === 'pending')).toBe(false);
  });

  it('falls back to reporting the row when another writer reopened it first', async () => {
    // The reopen update is guarded on `status = 'dead_letter'`, so a concurrent
    // writer can win it. Losing that race must not throw and must not report a
    // reopen that this call did not perform.
    insertResults.push([]);
    selectResults.push([{ id: 'ob-1', ticketNumber: null, status: 'dead_letter' }]);
    updateResults.push([]); // the guarded update matched nothing

    const res = await TicketOutboxService.writeToOutbox(
      wrapCreateTicketPayload(OPTICAL_OTHER as never) as never,
      'CA0001',
    );

    expect(res.outboxId).toBe('ob-1');
    expect(res.status).toBe('dead_letter');

    // And the reason losing is possible at all: the reopen is guarded on the
    // status it read, not on the id alone. Without that guard two writers both
    // "win", and the second can reset a row the first has already claimed and
    // is mid-send — which is a duplicate ticket, not a lost one.
    const reopenWhere = whereCols[whereCols.length - 1];
    expect(reopenWhere).toContain('id');
    expect(reopenWhere).toContain('status');
  });

  it('reports a row that is ALREADY dead-lettered as terminal, not as retrying', async () => {
    // The backstop. Even if a dead letter reaches attemptSend by some other
    // route, nothing will send it, so it must never be reported as retrying.
    updateResults.push([]); // the claim matches nothing
    selectResults.push([{ status: 'dead_letter', ticketNumber: null }]);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.success).toBe(false);
    expect(res.terminal).toBe(true);
  });
});

describe('a send the app answers as a bare replay is recorded on the row (github-actions P1 on #504, head 5065f2d4)', () => {
  const HIGH = { ...OPTICAL_OTHER, priority: 'high' as const };

  it.each([
    [{ cached: true }, true],
    [{ cached: true, detailsAdded: false }, true],
    [{ cached: true, detailsAdded: true }, false],
    [{ consolidated: true }, false],
    [{}, false],
  ])('answer %o records priorityUnconfirmed = %s with the sent status', async (answer, unconfirmed) => {
    updateResults.push(entry(wrapCreateTicketPayload(HIGH)), undefined);
    createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-TEST', ...answer });
    await TicketOutboxService.attemptSend('ob-1');
    const sent = setPayloads.find(value => value.status === 'sent');
    expect(sent?.payload).toMatchObject({ priorityUnconfirmed: unconfirmed, params: { priority: 'high' } });
  });

  it('storedFiling reports no priority for a row whose send was a bare replay', async () => {
    selectResults.push([{ payload: { ...wrapCreateTicketPayload(HIGH), priorityUnconfirmed: true } }]);
    expect(await TicketOutboxService.storedFiling('ob-1')).toEqual({ params: HIGH, priority: undefined });
  });

  it('storedFiling reports the payload priority when the send was recorded as not a bare replay', async () => {
    selectResults.push([{ payload: { ...wrapCreateTicketPayload(HIGH), priorityUnconfirmed: false } }]);
    expect(await TicketOutboxService.storedFiling('ob-1')).toEqual({ params: HIGH, priority: 'high' });
  });

  it('storedFiling reports no priority for a row with no verdict: sent before v256, or not sent yet (github-actions P2 on #504, head 670eef2a)', async () => {
    selectResults.push([{ payload: wrapCreateTicketPayload(HIGH) }]);
    expect(await TicketOutboxService.storedFiling('ob-1')).toEqual({ params: HIGH, priority: undefined });
  });

  it('storedFiling reports nothing for a row that holds no create-ticket payload', async () => {
    selectResults.push([]);
    expect(await TicketOutboxService.storedFiling('ob-1')).toEqual({});
  });
});

describe('late patient-scoped filings', () => {
  it('reopens completed call sync before publishing the sent filing', async () => {
    const sid = 'CA0123456789abcdef0123456789abcdef';
    const payload = wrapCreateTicketPayload({
      ...OPTICAL_OTHER,
      callData: { callSid: sid, transcript: 'Callback extension: 222' },
      idempotencyKey: `call-${sid}-p2`,
    });
    updateResults.push(entry(payload, { callSid: `${sid}-p2` }), undefined, undefined);
    createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-TEST', consolidated: true });
    const result = await TicketOutboxService.attemptSend('ob-1');
    expect(result).toMatchObject({ success: true, ticketNumber: 'VA-TEST', consolidated: true });
    const reset = setPayloads.findIndex(value => value.callDataSynced === false);
    const sent = setPayloads.findIndex(value => value.status === 'sent');
    expect(reset).toBeGreaterThan(0);
    expect(reset).toBeLessThan(sent);
    expect(setPayloads[reset]).toMatchObject({ ticketingSyncRetries: 0 });
    expect(setPayloads[sent].payload).toMatchObject({ consolidated: true, params: payload.params });
    expect(whereCols[reset]).toContain('call_sid');
  });
});

it('marks a live refusal resolved so it does not trigger unattended follow-up', async () => {
  updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER)), undefined);
  createTicket.mockResolvedValueOnce({ success: false, statusCode: 400, error: 'Missing required information: office' });
  const result = await TicketOutboxService.attemptSend('ob-1', { liveCaller: true });
  expect(result).toMatchObject({ success: false, terminal: true, statusCode: 400 });
  expect(setPayloads.find(value => value.status === 'dead_letter')).toMatchObject({
    refusalStatusCode: 400, resolvedAt: expect.any(Date),
  });
});

it('returns the immediate filing response including the records form result', async () => {
  updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER)), undefined);
  createTicket.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-TEST', form: { requested: true, sent: true, channel: 'sms' } });
  expect(await TicketOutboxService.attemptSend('ob-1', { liveCaller: true })).toMatchObject({
    success: true, ticketNumber: 'VA-TEST', form: { requested: true, sent: true, channel: 'sms' },
  });
});


/**
 * v205: A HELD REQUEST WITH A FALLBACK IS NOT DEAD-LETTERED ON ITS FIRST REFUSAL.
 *
 * The teardown sweep files a request in the words read from the recording and,
 * when the app refuses those, files it again with the placeholder. That second
 * try ran only when the refusal came back on the sweep's own POST. In an outage
 * the POST is held here, the recovered app refuses the replay, and the row used
 * to dead-letter: a nameless records-line appointment request was never filed.
 * The payload now carries the description its filer would have tried next.
 */
const PLACEHOLDER = 'Callback request taken during your call. A team member will follow up with you.';
const NAMELESS_RECORDS = {
  departmentId: 16,
  requestTypeId: 70,
  requestReasonId: 540,
  patientPhone: '5555550100',
  description: 'Wants to change an upcoming appointment.',
  priority: 'high' as const,
  callData: { agentUsed: 'records', callSid: 'CA0001', transcript: 'Recovered at teardown — the agent did not file this request.' },
  idempotencyKey: 'call-CA0001',
};
const ROUTED_AWAY_400 = {
  success: false,
  statusCode: 400,
  error: 'Missing required information: patientFirstName, patientLastName (only a Medical Records request may file without a patient name)',
};

describe('v205: a refused replay sends its fallback once before dead-lettering', () => {
  // Queued answers are per test: an answer a failing test never consumed must
  // not leak into the next one.
  beforeEach(() => {
    createTicket.mockReset();
    createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-52100', ticketId: 9001 });
  });
  const held = () => wrapCreateTicketPayload(NAMELESS_RECORDS as never, { description: PLACEHOLDER });
  const storedPayload = () => setPayloads.find((p) => p.status === 'pending' && 'payload' in p)?.payload;

  it('files the request with the placeholder on the same key', async () => {
    createTicket
      .mockResolvedValueOnce(ROUTED_AWAY_400)
      .mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90001', ticketId: 1 });
    updateResults.push(entry(held()), [{ id: 'ob-1' }], () => entry(storedPayload()), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.success).toBe(true);
    expect(res.ticketNumber).toBe('VA-90001');
    expect(createTicket).toHaveBeenCalledTimes(2);
    const [first, second] = createTicket.mock.calls.map((c) => c[0]);
    expect(first.description).toBe(NAMELESS_RECORDS.description);
    expect(second.description).toBe(PLACEHOLDER);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    // The fallback rides in the envelope, never on the wire.
    expect(first).not.toHaveProperty('refusalFallback');
    expect(second).not.toHaveProperty('refusalFallback');
    expect(setPayloads.some((p) => p.status === 'dead_letter')).toBe(false);
    expect(setPayloads.find((p) => p.status === 'sent')?.ticketNumber).toBe('VA-90001');
  });

  it('stores the fallback payload under the claim it holds, and drops the fallback from it', async () => {
    createTicket.mockResolvedValueOnce(ROUTED_AWAY_400).mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90002' });
    updateResults.push(entry(held()), [{ id: 'ob-1' }], () => entry(storedPayload()), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    const reopen = setPayloads.find((p) => p.status === 'pending' && 'payload' in p)!;
    expect(reopen.payload).toEqual({ kind: 'create_ticket_v1', params: { ...NAMELESS_RECORDS, description: PLACEHOLDER } });
    expect(reopen.nextRetryAt).toBeNull();
    // Statement order: claim, then the reopen. The reopen is keyed on the id
    // AND the 'sending' status, so it cannot reopen a row another worker took.
    expect(whereCols[1]).toEqual(expect.arrayContaining(['id', 'status']));
  });

  it('a fallback refused too is a dead letter, after exactly two POSTs', async () => {
    createTicket.mockResolvedValue({ success: false, statusCode: 400, error: 'Missing required information: somethingElse' });
    updateResults.push(entry(held()), [{ id: 'ob-1' }], () => entry(storedPayload()), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(res.terminal).toBe(true);
    const dead = setPayloads.find((p) => p.status === 'dead_letter');
    expect(dead?.refusalStatusCode).toBe(400);
  });

  it('a transport failure on the fallback leaves the fallback held for the worker', async () => {
    createTicket.mockResolvedValueOnce(ROUTED_AWAY_400).mockResolvedValueOnce({ success: false, error: 'upstream 503' });
    updateResults.push(entry(held()), [{ id: 'ob-1' }], () => entry(storedPayload()), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.success).toBe(false);
    expect(res.terminal).toBeUndefined();
    expect(setPayloads[setPayloads.length - 1]?.status).toBe('failed');
    expect((storedPayload() as { params: { description: string } }).params.description).toBe(PLACEHOLDER);
  });

  it('a reopen that lost the claim dead-letters without a second POST', async () => {
    createTicket.mockResolvedValueOnce(ROUTED_AWAY_400);
    updateResults.push(entry(held()), [], undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(createTicket).toHaveBeenCalledOnce();
    expect(res.terminal).toBe(true);
  });

  it('a payload with no fallback dead-letters on its first refusal, as before', async () => {
    createTicket.mockResolvedValueOnce(ROUTED_AWAY_400);
    updateResults.push(entry(wrapCreateTicketPayload(NAMELESS_RECORDS as never)), undefined);

    await TicketOutboxService.attemptSend('ob-1');

    expect(createTicket).toHaveBeenCalledOnce();
    expect(setPayloads.find((p) => p.status === 'dead_letter')?.refusalStatusCode).toBe(400);
  });

  it('a fallback the same as the description, or blank, is never stored', () => {
    expect(wrapCreateTicketPayload(NAMELESS_RECORDS as never, { description: NAMELESS_RECORDS.description }))
      .not.toHaveProperty('refusalFallback');
    expect(wrapCreateTicketPayload(NAMELESS_RECORDS as never, { description: '  ' })).not.toHaveProperty('refusalFallback');
    expect(wrapCreateTicketPayload(NAMELESS_RECORDS as never, { description: PLACEHOLDER }).params)
      .not.toHaveProperty('refusalFallback');
    expect(afterRefusal({ kind: 'create_ticket_v1', params: NAMELESS_RECORDS, refusalFallback: { description: NAMELESS_RECORDS.description } }))
      .toBeUndefined();
    expect(afterRefusal({ ...NAMELESS_RECORDS })).toBeUndefined();
  });
});


/**
 * v279: A HELD OPTICAL OR SURGERY REQUEST REFUSED ON ITS REPLAY FOR ITS ROUTING
 * FIELD TAKES THE APP'S UNASSIGNED EXIT. The whole chain, through the real
 * surgery tool, is in aHeldRequestTakesTheRoutingExit.test.ts; these pin the
 * outbox's own rule.
 */
const HELD_SURGERY = {
  departmentId: 2,
  requestTypeId: 8,
  requestReasonId: 18,
  patientFirstName: 'Testa',
  patientLastName: 'Lake',
  patientPhone: '5555550100',
  description: 'Wants to know when the cataract surgery is scheduled.',
  priority: 'medium' as const,
  callData: { agentUsed: 'surgery', callSid: 'CA0001' },
  idempotencyKey: 'call-CA0001',
};
const SURGEON_400 = { success: false, statusCode: 400, error: 'Missing required information: surgeon. Surgery tickets are assigned by surgeon.' };

describe('v279: a held request refused on its replay for its routing field', () => {
  beforeEach(() => {
    createTicket.mockReset();
    createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-52100', ticketId: 9001 });
  });
  const held = (params: Record<string, unknown> = HELD_SURGERY) =>
    wrapCreateTicketPayload(params as never, { routingExit: true });
  const storedPayload = () => setPayloads.find((p) => p.status === 'pending' && 'payload' in p)?.payload;

  it('stores the exit only on an Optical or Surgery payload that has not taken it', () => {
    expect(held().refusalFallback).toEqual({ routingExit: true });
    expect(held({ ...HELD_SURGERY, departmentId: 1 }).refusalFallback).toEqual({ routingExit: true });
    expect(held({ ...HELD_SURGERY, departmentId: 3 })).not.toHaveProperty('refusalFallback');
    expect(held({ ...HELD_SURGERY, departmentId: 9 })).not.toHaveProperty('refusalFallback');
    expect(held({ ...HELD_SURGERY, routingAskExhausted: true })).not.toHaveProperty('refusalFallback');
    expect(wrapCreateTicketPayload(HELD_SURGERY as never)).not.toHaveProperty('refusalFallback');
    // Never on the params, which are what goes on the wire.
    expect(held().params).toEqual(HELD_SURGERY);
  });

  it('keeps a description fallback beside it', () => {
    expect(wrapCreateTicketPayload(HELD_SURGERY as never, { description: 'Other words.', routingExit: true }).refusalFallback)
      .toEqual({ description: 'Other words.', routingExit: true });
  });

  it.each([
    [2, 'Missing required information: surgeon', 'surgeon'],
    [2, 'Missing required information: surgeon. Surgery tickets are assigned by surgeon.', 'surgeon'],
    [1, 'Missing required information: office', 'office'],
    [1, 'missing required information: location', 'office'],
    [2, 'Missing required information: office', undefined],
    [1, 'Missing required information: surgeon', undefined],
    [3, 'Missing required information: surgeon', undefined],
    [2, 'Missing required information: patientFirstName', undefined],
    [2, 'The surgeon "Example" was not found in our system', undefined],
    [2, undefined, undefined],
    [undefined, 'Missing required information: surgeon', undefined],
  ])('department %s, refusal %j, reads as the routing field %s', (dept, error, field) => {
    expect(routingFieldRefused(dept as number | undefined, error as string | undefined)).toBe(field);
  });

  it('the replay sends the same payload with the exit and the staff note, on the same key', async () => {
    createTicket.mockResolvedValueOnce(SURGEON_400).mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90003' });
    updateResults.push(entry(held()), [{ id: 'ob-1' }], () => entry(storedPayload()), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.ticketNumber).toBe('VA-90003');
    const [first, second] = createTicket.mock.calls.map((c) => c[0]);
    expect(first.routingAskExhausted).toBeUndefined();
    expect(second).toEqual({
      ...HELD_SURGERY,
      departmentId: 9,
      requestTypeId: 32,
      requestReasonId: 146,
      callData: { ...HELD_SURGERY.callData, transcript: NO_SURGEON_STAFF_NOTE },
    });
    expect(storedPayload()).not.toHaveProperty('refusalFallback');
    // The reopen is the v205 statement: keyed on the id AND the 'sending' status.
    expect(whereCols[1]).toEqual(expect.arrayContaining(['id', 'status']));
  });

  it('a send whose caller sees the answer never takes it: that refusal is the ask', async () => {
    createTicket.mockResolvedValueOnce(SURGEON_400);
    updateResults.push(entry(held()), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1', { liveCaller: true });

    expect(createTicket).toHaveBeenCalledOnce();
    expect(res.terminal).toBe(true);
    expect(setPayloads.find((p) => p.status === 'dead_letter')?.refusalStatusCode).toBe(400);
    expect(afterRefusal(held(), { error: SURGEON_400.error, liveCaller: true })).toBeUndefined();
  });

  it('the exit refused too is a dead letter, after exactly two POSTs', async () => {
    createTicket.mockResolvedValue(SURGEON_400);
    updateResults.push(entry(held()), [{ id: 'ob-1' }], () => entry(storedPayload()), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(res.terminal).toBe(true);
  });

  it('a refusal for another field falls through to a description fallback, as v205 did', () => {
    const both = wrapCreateTicketPayload(HELD_SURGERY as never, { description: 'Other words.', routingExit: true });
    const next = afterRefusal(both, { error: 'Missing required information: patientFirstName' });
    expect(next?.params.description).toBe('Other words.');
    expect(next?.params.routingAskExhausted).toBeUndefined();
    expect(afterRefusal(held(), { error: 'Missing required information: patientFirstName' })).toBeUndefined();
  });
});


/**
 * v279: A FIRST FILING WRITTEN BEFORE THIS BUILD carries no routing exit
 * (github-actions review of #533, on `5019b48`, `1567c4a` and `4fe1944`). It
 * takes the exit as if it had stored it, whenever it was written; a later
 * addition, and everything the exit already refuses (a live caller, another
 * field, another department, a payload that has taken it), dead-letter as
 * before.
 */
describe('v279: a first filing written before the exit existed', () => {
  beforeEach(() => {
    createTicket.mockReset();
    createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-52100', ticketId: 9001 });
  });
  const legacy = (params: Record<string, unknown> = HELD_SURGERY) => wrapCreateTicketPayload(params as never);
  const LATER = new Date(Date.now() + 60_000);
  const storedPayload = () => setPayloads.find((p) => p.status === 'pending' && 'payload' in p)?.payload;

  it.each([
    ['a first filing', { idempotencyKey: 'call-CA0001' }, true],
    ['a first filing with no key', { idempotencyKey: null }, true],
    ['a first filing an old instance wrote after this one started', { idempotencyKey: 'call-CA0001', createdAt: LATER }, true],
    ['a later addition', { idempotencyKey: 'call-CA0001-add-abc123' }, false],
  ])('%s: %s', (_label, row, expected) => {
    expect(firstFilingWithoutTheExit({ payload: legacy(), ...row })).toBe(expected);
  });

  it('is never a row that stored its own exit, or a queue payload', () => {
    expect(firstFilingWithoutTheExit({
      payload: wrapCreateTicketPayload(HELD_SURGERY as never, { routingExit: true }),
      idempotencyKey: 'call-CA0001',
    })).toBe(false);
    expect(firstFilingWithoutTheExit({ payload: { ...HELD_SURGERY }, idempotencyKey: 'call-CA0001' })).toBe(false);
  });

  it.each([
    ['written before this process started', new Date(0)],
    ['written by an old instance after this one started', LATER],
  ])('the old row %s replays once with the exit and the staff note', async (_label, createdAt) => {
    createTicket.mockResolvedValueOnce(SURGEON_400).mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90004' });
    const row = { idempotencyKey: 'call-CA0001', createdAt };
    updateResults.push(entry(legacy(), row), [{ id: 'ob-1' }], () => entry(storedPayload(), row), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(res.ticketNumber).toBe('VA-90004');
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(createTicket.mock.calls[1][0]).toEqual({
      ...HELD_SURGERY,
      departmentId: 9,
      requestTypeId: 32,
      requestReasonId: 146,
      callData: { ...HELD_SURGERY.callData, transcript: NO_SURGEON_STAFF_NOTE },
    });
  });

  it('the old row refused again is a dead letter after two POSTs', async () => {
    createTicket.mockResolvedValue(SURGEON_400);
    const row = { idempotencyKey: 'call-CA0001' };
    updateResults.push(entry(legacy(), row), [{ id: 'ob-1' }], () => entry(storedPayload(), row), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1');

    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(res.terminal).toBe(true);
  });

  it.each([
    ['a later addition', { idempotencyKey: 'call-CA0001-add-abc123' }, {}],
    ['a send the caller sees', { idempotencyKey: 'call-CA0001' }, { liveCaller: true }],
  ])('%s dead-letters after one POST, as on main', async (_label, row, options) => {
    createTicket.mockResolvedValueOnce(SURGEON_400);
    updateResults.push(entry(legacy(), row), undefined);

    const res = await TicketOutboxService.attemptSend('ob-1', options);

    expect(createTicket).toHaveBeenCalledOnce();
    expect(res.terminal).toBe(true);
    expect(setPayloads.find((p) => p.status === 'dead_letter')?.refusalStatusCode).toBe(400);
  });

  it('the old row still needs the exit\'s own conditions', () => {
    const asIf = { firstFilingWithoutTheExit: true };
    expect(afterRefusal(legacy(), { ...asIf, error: 'Missing required information: patientFirstName' })).toBeUndefined();
    expect(afterRefusal(legacy({ ...HELD_SURGERY, departmentId: 3 }), { ...asIf, error: SURGEON_400.error })).toBeUndefined();
    expect(afterRefusal(legacy({ ...HELD_SURGERY, routingAskExhausted: true }), { ...asIf, error: SURGEON_400.error }))
      .toBeUndefined();
    expect(afterRefusal(legacy({ ...HELD_SURGERY, departmentId: 1 }), { ...asIf, error: 'Missing required information: office' })
      ?.params.routingAskExhausted).toBe(true);
    expect(afterRefusal(legacy(), { error: SURGEON_400.error })).toBeUndefined();
  });

  it('only three writers put a create_ticket_v1 row in the outbox, and only additions skip the exit', () => {
    const src = readFileSync(new URL('./durableTicketFiling.ts', import.meta.url), 'utf8');
    const writes = src.match(/writeToOutbox\(\s*wrapCreateTicketPayload\([^)]*\)/g) ?? [];
    expect(writes).toEqual([
      expect.stringMatching(/wrapCreateTicketPayload\(params\)$/),
      'writeToOutbox(wrapCreateTicketPayload(params, fallback)',
      'writeToOutbox(wrapCreateTicketPayload(params, fallback)',
    ]);
    expect(src).toMatch(/wrapCreateTicketPayload\(params\),\s*`\$\{outboxKey\}-add-\$\{fingerprint\}`/);
  });
});

describe('v311: a routing-table decline (filed:false) is final and keeps its script', () => {
  const decline = { success: true, filed: false, reasonCode: 'DF-06', ruleId: 'R-031', script: 'Fake script.', scriptLanguage: 'en' };

  it('closes the row as sent with no ticket number and stores the code and script, never retried', async () => {
    createTicket.mockResolvedValue(decline);
    updateResults.push(entry(wrapCreateTicketPayload(OPTICAL_OTHER)), undefined);
    const res = await TicketOutboxService.attemptSend('ob-1');
    expect(res).toMatchObject({ filed: false, reasonCode: 'DF-06', terminal: true });
    const marked = setPayloads.find((p) => p.status === 'sent');
    expect(marked?.ticketNumber).toBeNull();
    expect((marked?.payload as { notFiled?: unknown }).notFiled).toEqual({ reasonCode: 'DF-06', ruleId: 'R-031', script: 'Fake script.', scriptLanguage: 'en' });
    expect(setPayloads.some((p) => p.status === 'dead_letter' || p.status === 'failed')).toBe(false);
  });

  it('a repeat filing on a declined row returns the stored script, so the agent has the sentence it must say', async () => {
    updateResults.push([]); // the claim finds the row already done
    selectResults.push([{ status: 'sent', ticketNumber: null,
      payload: { ...wrapCreateTicketPayload(OPTICAL_OTHER), notFiled: { reasonCode: 'DF-06', ruleId: 'R-031', script: 'Fake script.', scriptLanguage: 'en' } } }]);
    const res = await TicketOutboxService.attemptSend('ob-1');
    expect(res).toMatchObject({ success: true, filed: false, reasonCode: 'DF-06', script: 'Fake script.', terminal: true });
    expect(createTicket).not.toHaveBeenCalled();
  });
});

describe('v311: a declined row does not swallow the next need on the call (Codex P1 on #576)', () => {
  it('reopens a sent row that filed nothing with the new payload', async () => {
    insertResults.push([]); // the key is taken
    selectResults.push([{ id: 'ob-1', ticketNumber: null, status: 'sent', payload: { notFiled: { reasonCode: 'DF-06' } } }]);
    updateResults.push([{ id: 'ob-1' }]);
    const res = await TicketOutboxService.writeToOutbox(wrapCreateTicketPayload(OPTICAL_OTHER), 'CA0001');
    expect(res).toMatchObject({ outboxId: 'ob-1', status: 'pending', reopened: true });
    expect(setPayloads[0]).toMatchObject({ status: 'pending', sentAt: null });
  });
  it('an identical repeat of a declined request keeps the stored decision and sends nothing', async () => {
    insertResults.push([]);
    const same = wrapCreateTicketPayload(OPTICAL_OTHER);
    selectResults.push([{ id: 'ob-1', ticketNumber: null, status: 'sent', payload: { ...same, notFiled: { reasonCode: 'DF-06', script: 'Fake script.' } } }]);
    const res = await TicketOutboxService.writeToOutbox(same, 'CA0001');
    expect(res).toMatchObject({ outboxId: 'ob-1', status: 'sent' });
    expect(res).not.toHaveProperty('reopened');
    expect(setPayloads).toHaveLength(0);
  });
  it('key order inside the stored jsonb does not make an identical request look changed', async () => {
    insertResults.push([]);
    const same = wrapCreateTicketPayload(OPTICAL_OTHER);
    const flip = (v: unknown): unknown => Array.isArray(v) ? v.map(flip)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as object).reverse().map(([k, x]) => [k, flip(x)])) : v;
    const reordered = flip(JSON.parse(JSON.stringify(same)));
    selectResults.push([{ id: 'ob-1', ticketNumber: null, status: 'sent', payload: { ...(reordered as object), notFiled: { reasonCode: 'DF-06' } } }]);
    const res = await TicketOutboxService.writeToOutbox(same, 'CA0001');
    expect(res).not.toHaveProperty('reopened');
    expect(setPayloads).toHaveLength(0);
  });
  it('when another filing reopened the row first, a different need gets its own row (Codex P1 on #576)', async () => {
    insertResults.push([], [{ id: 'ob-2' }]);
    selectResults.push(
      [{ id: 'ob-1', ticketNumber: null, status: 'sent', payload: { ...wrapCreateTicketPayload(OPTICAL_OTHER), notFiled: { reasonCode: 'DF-06' } } }],
      [{ payload: { ...wrapCreateTicketPayload({ ...OPTICAL_OTHER, description: 'A third, different need.' }) } }],
    );
    updateResults.push([]); // the reopen lost the race
    const res = await TicketOutboxService.writeToOutbox(wrapCreateTicketPayload({ ...OPTICAL_OTHER, description: 'A different need.' }), 'CA0001');
    expect(res).toMatchObject({ outboxId: 'ob-2', alreadyExists: false });
    expect(res.idempotencyKey).toMatch(/^call-CA0001-alt-[0-9a-f]{16}$/);
  });
  it('leaves a sent row with a ticket alone', async () => {
    insertResults.push([]);
    selectResults.push([{ id: 'ob-1', ticketNumber: 'VA-1', status: 'sent', payload: {} }]);
    const res = await TicketOutboxService.writeToOutbox(wrapCreateTicketPayload(OPTICAL_OTHER), 'CA0001');
    expect(res).toMatchObject({ status: 'sent', ticketNumber: 'VA-1' });
    expect(setPayloads).toHaveLength(0);
  });
});
