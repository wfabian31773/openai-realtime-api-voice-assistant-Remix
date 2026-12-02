/**
 * A PCP FILING THAT FAILS IN TRANSIT IS HELD AND REPLAYED (v285).
 *
 * `/api/voice-agent/pcp-ticket` had no outbox. On 2026-12-01 ten PCP calls
 * ended with no ticket of any provenance while the ticketing app timed out and
 * answered 500 and 503. Eight of them had a filing POST to the PCP endpoint fail
 * that way and never retried; this test replays each by its real CallSid with
 * synthetic words, through the REAL agent tools and the REAL outbox worker,
 * with only the ticketing client and the outbox store faked.
 *
 * Per call (door → result):
 *   CA69b52da83e826dd33d81473344803c33  create_pcp_task PCP door      → rescued
 *   CA20bc637a8ba73b889e878cd04173cfde  create_pcp_task PCP door      → rescued
 *   CA59ec091889182a058f8291e47a215cfb  create_pcp_task PCP door      → rescued
 *   CA9779f46d6696271a321de557b91c3de0  create_pcp_task PCP door      → rescued
 *   CA98b5209812027bef65bf0a34bcf35c82  create_pcp_task PCP door      → rescued
 *   CAa2858d32c7e852e448518380ffd32eff  create_pcp_task PCP door      → rescued
 *   CA398f1347c771d25907db24534e8a4d2a  refused-transfer fallback     → rescued
 *   CAddac6586eec937a72066571f32136237  refused-transfer fallback     → rescued
 *   CA54b3182d47efd4eb49c6c84dcd29ff08  patient path (create-ticket)  → still fails (not covered)
 *   CA459864999a76fce4023eb2e3bbca4141  automated resolution + a local
 *                                       refusal                        → correctly not held
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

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

/**
 * An in-memory ticket_outbox. Conditions are rendered by drizzle's own pg
 * dialect and evaluated against the rows, so the service's real WHERE clauses
 * decide what is claimed, held and sent. Every other table reads empty.
 */
const store = vi.hoisted(() => ({ rows: [] as Array<Record<string, any>>, seq: 0, otherUpdates: [] as Array<{ table: any; set: any }> }));

vi.mock('../../server/db', async () => {
  const schema = await import('../../shared/schema');
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const { getTableColumns } = await import('drizzle-orm');
  const dialect = new PgDialect();
  const outbox = schema.ticketOutbox;
  const camelOf: Record<string, string> = {};
  for (const [camel, col] of Object.entries(getTableColumns(outbox))) camelOf[(col as any).name] = camel;

  const val = (v: unknown) => (v instanceof Date ? v.getTime() : v);
  function predicate(cond: any): (row: Record<string, any>) => boolean {
    if (!cond) return () => true;
    const q = dialect.sqlToQuery(cond);
    const params = q.params.map((p: any, i: number) =>
      (q as any).typings?.[i] === 'timestamp' || p instanceof Date ? new Date(p as any).getTime() : p,
    );
    let js = q.sql
      .replace(/"ticket_outbox"\."(\w+)"/g, (_m, snake) => {
        if (!camelOf[snake]) throw new Error(`unknown column ${snake}`);
        return `V(R.${camelOf[snake]})`;
      })
      .replace(/\$(\d+)/g, (_m, n) => `P[${Number(n) - 1}]`)
      .replace(/(\S+) is not null/g, '($1 != null)')
      .replace(/(\S+) is null/g, '($1 == null)')
      .replace(/(\S+) in \(([^)]*)\)/g, '[$2].includes($1)')
      .replace(/(\S+) <= (\S+?)(\)*)(?=\s|$)/g, 'LE($1, $2)$3')
      .replace(/ = /g, ' === ')
      .replace(/ and /g, ' && ')
      .replace(/ or /g, ' || ');
    if (/[<>]|"/.test(js.replace(/===|LE\(/g, ''))) throw new Error(`unsupported condition: ${q.sql}`);
    const fn = new Function('R', 'P', 'V', 'LE', `return (${js});`);
    const le = (a: any, b: any) => a != null && b != null && a <= b;
    return (row) => Boolean(fn(row, params, val, le));
  }
  function project(row: Record<string, any>, proj?: Record<string, any>) {
    if (!proj) return { ...row };
    const out: Record<string, any> = {};
    for (const [k, col] of Object.entries(proj)) out[k] = row[camelOf[(col as any).name]];
    return out;
  }
  function chain(exec: (s: any) => any[]) {
    const s: any = {};
    const c: any = {
      from: () => c,
      where: (cond: any) => ((s.where = cond), c),
      limit: (n: number) => ((s.limit = n), c),
      orderBy: () => ((s.order = true), c),
      values: (v: any) => ((s.values = v), c),
      set: (v: any) => ((s.set = v), c),
      onConflictDoNothing: () => ((s.conflict = true), c),
      returning: (p?: any) => ((s.returning = p ?? true), c),
      then: (ok: any, bad: any) => Promise.resolve().then(() => exec(s)).then(ok, bad),
    };
    return c;
  }
  const db = {
    insert: (table: any) =>
      chain((s) => {
        if (table !== outbox) return [];
        const v = s.values;
        if (v.idempotencyKey && store.rows.some((r) => r.idempotencyKey === v.idempotencyKey)) return [];
        const row = {
          id: `ob-${++store.seq}`,
          retryCount: 0,
          ticketNumber: null,
          externalTicketId: null,
          lastError: null,
          sentAt: null,
          createdAt: new Date(Date.now() + store.seq),
          updatedAt: new Date(),
          ...v,
        };
        store.rows.push(row);
        return s.returning ? [project(row, s.returning === true ? undefined : s.returning)] : [];
      }),
    select: (proj?: any) => {
      let table: any;
      const c = chain((s) => {
        if (table !== outbox) return [];
        let rows = store.rows.filter(predicate(s.where));
        if (s.order) rows = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        if (s.limit) rows = rows.slice(0, s.limit);
        return rows.map((r) => project(r, proj));
      });
      const from = c.from;
      c.from = (t: any) => ((table = t), from());
      return c;
    },
    update: (table: any) =>
      chain((s) => {
        if (table !== outbox) {
          store.otherUpdates.push({ table, set: s.set });
          return [];
        }
        const hit = store.rows.filter(predicate(s.where));
        for (const r of hit) Object.assign(r, s.set);
        return s.returning ? hit.map((r) => project(r, s.returning === true ? undefined : s.returning)) : [];
      }),
  };
  return { db };
});

vi.mock('../../server/storage', () => ({
  storage: { releaseTicketCreationLock: vi.fn(), updateCallLog: vi.fn(), getCallLogByCallSid: vi.fn() },
}));

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async (_p: any): Promise<any> => ({ success: true, ticketNumber: 'PCP-91001' })),
  createTicket: vi.fn(async (_p: any): Promise<any> => ({ success: true, ticketNumber: 'VA-91001' })),
  withdrawPcpTickets: vi.fn(async (_p: any): Promise<any> => ({ success: true, withdrawn: [], kept: [] })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({ ticketingApiClient: ticketing }));

const { createPcpAgent, sweepPcpUnfiledCall, markPcpCallEnded } = await import('../agents/pcpAgent');
const { TicketOutboxService, PCP_TICKET_PAYLOAD_KIND } = await import('../services/ticketOutboxService');
const { forgetHeldPcpCalls, heldFilingMessage, isTransientPcpFailure } = await import('./durablePcpFiling');
const { toldTheCallerItWasRecorded } = await import('./toldItWasRecorded');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

function agentFor(callSid: string) {
  return createPcpAgent((async () => ({ ok: true })) as never, { callId: callSid, callSid } as never);
}

let fresh = 0;
function freshSid(): string {
  return `CA${(0xfeed0000 + ++fresh).toString(16).padStart(32, '0')}`;
}

/** A professional caller with a request and no patient. Synthetic. */
const INTAKE = {
  callerName: 'referral coordinator',
  callerOrganization: 'Northside Primary Care',
  callbackNumber: '9515550100',
  callPurpose: 'service_inquiry',
};
const NARRATIVE = 'Office asking about the status of a referral they faxed last week.';

const TIMEOUT = { success: false, error: 'Request timeout after 15000ms' };
const UNAVAILABLE = { success: false, error: 'Service Unavailable', statusCode: 503 };
const REFUSED = { success: false, error: 'Validation failed', statusCode: 400 };

beforeEach(() => {
  store.rows.length = 0;
  store.otherUpdates.length = 0;
  forgetHeldPcpCalls();
  for (const f of Object.values(ticketing)) f.mockReset();
  ticketing.createPcpTicket.mockImplementation(async () => ({ success: true, ticketNumber: 'PCP-91001' }));
  ticketing.createTicket.mockImplementation(async () => ({ success: true, ticketNumber: 'VA-91001' }));
  ticketing.withdrawPcpTickets.mockImplementation(async () => ({ success: true, withdrawn: [], kept: [] }));
});

async function fileThroughThePcpDoor(callSid: string, failure: object) {
  const agent = agentFor(callSid);
  await call(agent, 'record_pcp_intake', INTAKE);
  ticketing.createPcpTicket.mockImplementationOnce(async () => failure);
  const out = await call(agent, 'create_pcp_task', { narrative: NARRATIVE });
  return { agent, out };
}

async function fileThroughTheRefusedTransfer(callSid: string, failure: object) {
  const agent = agentFor(callSid);
  await call(agent, 'record_pcp_intake', { callPurpose: 'patient_caller', callbackNumber: '9515550100' });
  ticketing.createPcpTicket.mockImplementationOnce(async () => failure);
  const out = await call(agent, 'handoff_to_pcp', { narrative: 'Caller asked to speak to a representative about a referral.' });
  return { agent, out };
}

function heldRows(callSid: string) {
  return store.rows.filter((r) => r.callSid === callSid && r.payload?.kind === PCP_TICKET_PAYLOAD_KIND);
}

function expectHeldAndReplayed(callSid: string, out: any, refusedTransfer = false) {
  return (async () => {
    if (refusedTransfer) expect(out.fallbackRecorded, 'the request is taken').toBe(true);
    else expect(out.success, 'the request is taken').toBe(true);
    expect(out.filed_pending, 'and the answer says it is held').toBe(true);
    expect(out.ticketNumber, 'no number is read back for a ticket that does not exist yet').toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/PCP-\d|failed/i);
    if (!refusedTransfer) expect(out.message).toBe(heldFilingMessage());
    const rows = heldRows(callSid);
    expect(rows).toHaveLength(1);
    const sentLive = (ticketing.createPcpTicket.mock.calls[0] as any[])[0];
    expect(rows[0].payload.payload, 'the row holds the payload that was sent').toEqual(sentLive);

    await TicketOutboxService.processRetries();
    expect(ticketing.createPcpTicket).toHaveBeenCalledTimes(2);
    expect((ticketing.createPcpTicket.mock.calls[1] as any[])[0], 'replayed byte for byte').toEqual(sentLive);
    expect(ticketing.createTicket, 'a PCP row is never sent to create-ticket').not.toHaveBeenCalled();
    expect(rows[0].status).toBe('sent');
    expect(rows[0].ticketNumber).toBe('PCP-91001');
    const { callLogs } = await import('../../shared/schema');
    expect(
      store.otherUpdates.some((u) => u.table === callLogs && u.set?.callDataSynced === false),
      'the call row is re-opened so the post-call sync writes the number back',
    ).toBe(true);

    await TicketOutboxService.processRetries();
    expect(ticketing.createPcpTicket, 'a second pass sends nothing').toHaveBeenCalledTimes(2);
  })();
}

describe('the corpus of 2026-12-01: a transient failure on the PCP endpoint is held and replayed', () => {
  it.each([
    ['CA69b52da83e826dd33d81473344803c33', TIMEOUT],
    ['CA20bc637a8ba73b889e878cd04173cfde', UNAVAILABLE],
    ['CA59ec091889182a058f8291e47a215cfb', { success: false, error: 'Internal Server Error', statusCode: 500 }],
    ['CA9779f46d6696271a321de557b91c3de0', TIMEOUT],
    ['CA98b5209812027bef65bf0a34bcf35c82', UNAVAILABLE],
    ['CAa2858d32c7e852e448518380ffd32eff', TIMEOUT],
  ])('%s — create_pcp_task, PCP door', async (sid, failure) => {
    const { out } = await fileThroughThePcpDoor(sid, failure);
    await expectHeldAndReplayed(sid, out);
  });

  it.each([
    ['CA398f1347c771d25907db24534e8a4d2a', UNAVAILABLE],
    ['CAddac6586eec937a72066571f32136237', TIMEOUT],
  ])('%s — the refused-transfer fallback', async (sid, failure) => {
    const { out } = await fileThroughTheRefusedTransfer(sid, failure);
    await expectHeldAndReplayed(sid, out, true);
  });

  it('CA54b3182d47efd4eb49c6c84dcd29ff08 — the patient path (create-ticket door) is not covered: nothing is held', async () => {
    const sid = 'CA54b3182d47efd4eb49c6c84dcd29ff08';
    const agent = agentFor(sid);
    await call(agent, 'record_pcp_intake', {
      callPurpose: 'patient_caller',
      callerIsThePatient: true,
      callerName: 'Testa Lake',
      patientFirstName: 'Testa',
      patientLastName: 'Lake',
      patientDob: '1950-03-04',
      callbackNumber: '9515550100',
    });
    ticketing.createTicket.mockImplementation(async () => UNAVAILABLE);
    await call(agent, 'create_pcp_task', { narrative: 'Patient asking about a referral.', callerStatedARequest: true });
    expect(heldRows(sid), 'the patient path posts to create-ticket and has no PCP outbox row').toHaveLength(0);
  });

  it('CA459864999a76fce4023eb2e3bbca4141 — a local refusal sends nothing and is not held', async () => {
    const sid = 'CA459864999a76fce4023eb2e3bbca4141';
    const { submitPcpTicketDurable } = await import('./durablePcpFiling');
    const out = await submitPcpTicketDurable({ callSid: sid } as any);
    expect(out.success).toBe(false);
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
    expect(heldRows(sid)).toHaveLength(0);
  });
});

describe('what is held, and what is not', () => {
  it('a 400 or 422 is the app refusing the payload: not held', async () => {
    for (const refused of [REFUSED, { ...REFUSED, statusCode: 422 }]) {
      const sid = freshSid();
      const { out } = await fileThroughThePcpDoor(sid, refused);
      expect(out.filed_pending).toBeUndefined();
      expect(heldRows(sid)).toHaveLength(0);
    }
  });

  it('a 429 and a 5xx are held; a success is not', () => {
    expect(isTransientPcpFailure({ success: false, statusCode: 429 } as any)).toBe(true);
    expect(isTransientPcpFailure({ success: false, statusCode: 502 } as any)).toBe(true);
    expect(isTransientPcpFailure({ success: false } as any)).toBe(true);
    expect(isTransientPcpFailure({ success: false, statusCode: 404 } as any)).toBe(false);
    expect(isTransientPcpFailure({ success: true, ticketNumber: 'PCP-1' } as any)).toBe(false);
  });

  it('a normal success is unchanged: posted once, nothing held, the number read back', async () => {
    const sid = freshSid();
    const agent = agentFor(sid);
    await call(agent, 'record_pcp_intake', INTAKE);
    const out = await call(agent, 'create_pcp_task', { narrative: NARRATIVE });
    expect(out.ticketNumber).toBe('PCP-91001');
    expect(out.filed_pending).toBeUndefined();
    expect(store.rows).toHaveLength(0);
  });

  it('a held row the app refuses on replay is dead-lettered, never sent to create-ticket', async () => {
    const sid = freshSid();
    await fileThroughThePcpDoor(sid, TIMEOUT);
    ticketing.createPcpTicket.mockImplementationOnce(async () => REFUSED);
    await TicketOutboxService.processRetries();
    const [row] = heldRows(sid);
    expect(row.status).toBe('dead_letter');
    expect(row.refusalStatusCode).toBe(400);
    expect(ticketing.createTicket).not.toHaveBeenCalled();
  });

  it('a held row whose replay fails again stays for the next try', async () => {
    const sid = freshSid();
    await fileThroughThePcpDoor(sid, TIMEOUT);
    ticketing.createPcpTicket.mockImplementationOnce(async () => UNAVAILABLE);
    await TicketOutboxService.processRetries();
    const [row] = heldRows(sid);
    expect(row.status).toBe('failed');
    expect(row.retryCount).toBe(1);
  });
});

describe('a held filing counts as filed', () => {
  it('the model filing again while held posts nothing new', async () => {
    const sid = freshSid();
    const { agent } = await fileThroughThePcpDoor(sid, TIMEOUT);
    const again = await call(agent, 'create_pcp_task', { narrative: NARRATIVE });
    expect(again.success).toBe(true);
    expect(again.ticketNumber).toBeUndefined();
    expect(ticketing.createPcpTicket, 'only the failed live POST').toHaveBeenCalledTimes(1);
    expect(heldRows(sid).length).toBeGreaterThanOrEqual(1);
  });

  it('the teardown floor does not file a second ticket behind a held one', async () => {
    const sid = freshSid();
    await fileThroughThePcpDoor(sid, TIMEOUT);
    markPcpCallEnded(sid);
    await sweepPcpUnfiledCall(sid, { outcome: 'dead_air' });
    expect(ticketing.createPcpTicket).toHaveBeenCalledTimes(1);
    expect(heldRows(sid)).toHaveLength(1);
  });

  it('a later filing on the call is held behind the first and lands after it', async () => {
    const sid = freshSid();
    const { agent } = await fileThroughThePcpDoor(sid, TIMEOUT);
    await call(agent, 'record_pcp_intake', { callerRole: 'referral coordinator' });
    await call(agent, 'create_pcp_task', { narrative: `${NARRATIVE} Caller is the referral coordinator.` });
    expect(ticketing.createPcpTicket, 'the later filing is not posted live').toHaveBeenCalledTimes(1);
    const rows = heldRows(sid);
    expect(rows).toHaveLength(2);

    await TicketOutboxService.processRetries();
    const sent = ticketing.createPcpTicket.mock.calls.slice(1).map((c: any[]) => c[0]);
    expect(sent).toHaveLength(2);
    expect(sent[0], 'the first filing lands first').toEqual(rows[0].payload.payload);
    expect(sent[1]).toEqual(rows[1].payload.payload);
  });
  it('a later filing waits while the first one fails again, and is not sent ahead of it', async () => {
    const sid = freshSid();
    const { agent } = await fileThroughThePcpDoor(sid, TIMEOUT);
    await call(agent, 'record_pcp_intake', { callerRole: 'referral coordinator' });
    await call(agent, 'create_pcp_task', { narrative: `${NARRATIVE} Caller is the referral coordinator.` });
    const rows = heldRows(sid);
    expect(rows).toHaveLength(2);
    ticketing.createPcpTicket.mockImplementationOnce(async () => UNAVAILABLE);
    await TicketOutboxService.processRetries();
    const sent = ticketing.createPcpTicket.mock.calls.slice(1).map((c: any[]) => c[0]);
    expect(sent, 'only the first filing was tried').toHaveLength(1);
    expect(sent[0]).toEqual(rows[0].payload.payload);
    expect(rows[1].status, 'the later filing still waits').not.toBe('sent');
  });
});

describe('the other PCP doors', () => {
  it('the records tool, re-filing on the PCP endpoint after a filing, holds a transient failure', async () => {
    const sid = freshSid();
    const agent = agentFor(sid);
    await call(agent, 'record_pcp_intake', INTAKE);
    await call(agent, 'create_pcp_task', { narrative: NARRATIVE });
    ticketing.createPcpTicket.mockImplementationOnce(async () => UNAVAILABLE);
    const out = await call(agent, 'handle_patient_medical_records_request', {
      narrative: 'Office also asking for the visit notes to be faxed.',
      patientFirstName: 'Testa',
      patientLastName: 'Lake',
      patientDob: '1950-03-04',
      recordsDeliveryMethod: 'fax',
      recordsDeliveryDestination: '9515550199',
    });
    expect(out.filed_pending).toBe(true);
    expect(heldRows(sid)).toHaveLength(1);
  });

  it('the teardown floor holds a transient failure instead of losing the request', async () => {
    const sid = freshSid();
    const agent = agentFor(sid);
    await call(agent, 'record_pcp_intake', INTAKE);
    ticketing.createPcpTicket.mockImplementationOnce(async () => TIMEOUT);
    markPcpCallEnded(sid);
    await sweepPcpUnfiledCall(sid, { outcome: 'dead_air' });
    expect(heldRows(sid)).toHaveLength(1);
    await TicketOutboxService.processRetries();
    expect(heldRows(sid)[0].status).toBe('sent');
  });
});

describe('a hang-up while a filing is held', () => {
  it('asks the app to withdraw again once the held filing lands', async () => {
    const sid = freshSid();
    await fileThroughThePcpDoor(sid, TIMEOUT);
    markPcpCallEnded(sid);
    await sweepPcpUnfiledCall(sid, { outcome: 'caller_hangup', transcript: 'CALLER: Hello?\nAGENT: One moment.' });
    expect(ticketing.withdrawPcpTickets).toHaveBeenCalledTimes(1);
    expect(heldRows(sid)[0].payload.withdrawAfterSend).toBe('caller_hung_up');

    await TicketOutboxService.processRetries();
    expect(ticketing.withdrawPcpTickets, 'asked again after the ticket exists').toHaveBeenCalledTimes(2);
    expect(ticketing.withdrawPcpTickets).toHaveBeenLastCalledWith({ callSid: sid, reason: 'caller_hung_up' });
  });

  it('a caller told "I\'ve taken this down" by the refused transfer is exempt: no withdrawal, before or after', async () => {
    const sid = freshSid();
    await fileThroughTheRefusedTransfer(sid, TIMEOUT);
    markPcpCallEnded(sid);
    await sweepPcpUnfiledCall(sid, {
      outcome: 'caller_hangup',
      transcript:
        "CALLER: Representative.\nAGENT: I'm not able to put you through from this line, but I've taken this down and the right team will follow up with you.",
    });
    await TicketOutboxService.processRetries();
    expect(ticketing.withdrawPcpTickets).not.toHaveBeenCalled();
    expect(heldRows(sid)[0].status).toBe('sent');
  });

  it('the held line itself makes no recorded claim', () => {
    expect(toldTheCallerItWasRecorded(`AGENT: ${heldFilingMessage()}`, [])).toBe(false);
  });
});
