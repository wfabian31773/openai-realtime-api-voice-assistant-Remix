/**
 * A HAND-OFF THE SERVICE DID NOT RECORD NEITHER TRANSFERS NOR PROMISES.
 *
 * Drives the real sage_handoff, sage_book and transfer_to_office tools with
 * the scheduling service's HTTP answers mocked. The not-recorded answers still
 * carry method cold_transfer and a transfer number; only a recorded answer may
 * register a transfer target. Pure rules are in azulHandoffOutcome.test.ts.
 *
 * Synthetic values only; phone numbers are 555 numbers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
process.env.EYECARE_AGENT_API_KEY = 'test-key-unused';

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: {
    createTicketExplicit: vi.fn(async () => ({ ok: true, status: 200, text: '{}' })),
    createLocationQueueTicket: vi.fn(async () => ({ ok: true, status: 200, text: '{}' })),
  },
}));

const {
  createAzulSchedulingAgent,
  registerAzulOfficeTransferCallback,
  unregisterAzulOfficeTransferCallback,
  sweepAzulUnresolvedCall,
  azulSweepTiming,
  azulSweepTranscriptHeld,
  azulSweepInternals,
  registerAzulTranscriptProvider,
  unregisterAzulTranscriptProvider,
} = await import('./azulSchedulingAgent');
const { ASK_CALLER_TO_CALL_OFFICE, HANDOFF_NOT_RECORDED_SCRIPT, URGENT_HANDOFF_NOT_RECORDED_SCRIPT, RECORDED_CALLBACK_SCRIPT } = await import('./azulHandoffOutcome');

const TRANSFER_NUMBER = '+17605550100';
const REF = 'ba-0123456789abcdef';

type Reply = { status?: number; body: unknown } | Error;
let replies: Record<string, Reply[]>;
let sent: Array<{ tool: string; body: Record<string, unknown> }>;

beforeEach(() => {
  // No real backoff in tests; the in-flight hand-off wait keeps its default.
  azulSweepTiming.retryDelaysMs = [0, 0];
  azulSweepTiming.handoffWaitMs = 10_000;
  azulSweepTiming.transcriptMarginMs = 15_000;
  azulSweepTiming.filingTimeoutMs = 60_000;
  azulSweepTiming.idleMemoryMs = 10 * 60_000;
  azulSweepTiming.hardCapMs = 30 * 60_000;
  replies = {};
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      sent.push({ tool, body: JSON.parse(init.body) });
      const r = replies[tool]?.shift() ?? { body: { tool, result: {} } };
      if (r instanceof Error) throw r;
      return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

let n = 0;
function newCall(handoffCallback?: () => Promise<void>) {
  const callId = `rtc_handoff_test_${++n}`;
  const agent = createAzulSchedulingAgent(handoffCallback, {
    callId,
    callSid: `CAhandofftest${n}`,
    callerPhone: '+17605550199',
  } as never);
  const dial = vi.fn(async (_to: string, _label: string, _briefing: string) => ({ ok: true }));
  registerAzulOfficeTransferCallback(callId, dial);
  const run = async (name: string, args: Record<string, unknown>) => {
    const t = (agent.tools as any[]).find((x) => x.name === name);
    const raw = await t.invoke({}, JSON.stringify(args));
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  return { callId, dial, run, end: () => unregisterAzulOfficeTransferCallback(callId) };
}

const HANDOFF_ARGS = {
  handoffReason: 'no_acceptable_availability',
  locationName: 'Encinitas',
  patientName: 'Test Patient',
  reasonForCall: 'wants an earlier appointment',
  schedulableHere: 'yes',
};

const recordedTransfer = {
  ok: true,
  method: 'cold_transfer',
  transferNumberE164: TRANSFER_NUMBER,
  queueTeam: 'Encinitas OCS',
  callbackId: 41,
  next_action: 'transfer_to_office',
  say: 'Let me connect you.',
};
const notRecorded = {
  ok: false,
  method: 'cold_transfer',
  transferNumberE164: TRANSFER_NUMBER,
  queueTeam: 'Encinitas OCS',
  error: 'The hand-off could not be recorded.',
  callback_recorded: false,
  callback_id: null,
  next_action: ASK_CALLER_TO_CALL_OFFICE,
  say: HANDOFF_NOT_RECORDED_SCRIPT,
  agent_instruction: 'Nothing was recorded.',
};

function noCallBackPromise(text: string) {
  expect(text).not.toMatch(/will call (you|them) back|call you back at this number/i);
}

describe('a transfer target is registered only for a recorded hand-off', () => {
  it('(1) recorded cold_transfer: transfer_to_office dials the routed number', async () => {
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: recordedTransfer } }];
    const answer = await c.run('sage_handoff', HANDOFF_ARGS);
    expect(answer.result.next_action).toBe('transfer_to_office');
    const t = await c.run('transfer_to_office', {});
    expect(c.dial).toHaveBeenCalledTimes(1);
    expect(c.dial.mock.calls[0][0]).toBe(TRANSFER_NUMBER);
    expect(t.transferred).toBe(true);
    c.end();
  });

  for (const [label, body] of [
    ['(2) not recorded', notRecorded],
    ['(3) unconfirmed', { ...notRecorded, error: 'The hand-off could not be confirmed as recorded.', callback_recorded: 'unconfirmed' }],
  ] as const) {
    it(`${label}, still saying cold_transfer with a number: no target, no dial`, async () => {
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: body } }];
      const answer = await c.run('sage_handoff', HANDOFF_ARGS);
      expect(answer.result.next_action).toBe(ASK_CALLER_TO_CALL_OFFICE);
      expect(answer.result.transferNumberE164).toBeUndefined();
      expect(answer.result.method).toBeUndefined();
      expect(answer.result.say).toBe(HANDOFF_NOT_RECORDED_SCRIPT);
      expect(answer.result.voice_app_instruction).toMatch(/sage_info/);
      noCallBackPromise(JSON.stringify(answer));
      const t = await c.run('transfer_to_office', {});
      expect(c.dial).not.toHaveBeenCalled();
      expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
      expect(t.instruction).toMatch(/ask_caller_to_call_office/);
      c.end();
    });
  }
});

describe('a later answer that records nothing withdraws an earlier transfer target', () => {
  for (const [label, reply] of [
    ['not recorded', { body: { tool: 'sage_handoff', result: notRecorded } }],
    ['no answer (HTTP 503)', { status: 503, body: 'service unavailable' }],
  ] as const) {
    it('recorded cold_transfer, then ' + label + ': transfer_to_office does not dial', async () => {
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: recordedTransfer } }, reply];
      await c.run('sage_handoff', HANDOFF_ARGS);
      await c.run('sage_handoff', HANDOFF_ARGS);
      const t = await c.run('transfer_to_office', {});
      expect(c.dial).not.toHaveBeenCalled();
      expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
      c.end();
    });
  }
});

describe('a later hand-off that does not authorize a transfer withdraws an earlier target', () => {
  const callbackOnly = { ...recordedTransfer, method: 'callback', transferNumberE164: null, next_action: 'promise_callback', callbackId: 42 };
  for (const [label, reply] of [
    ['recorded callback-only', { body: { tool: 'sage_handoff', result: callbackOnly } }],
    ['service identity refusal', { body: { tool: 'sage_handoff', result: { ok: false, error: 'identity_required', agent_instruction: 'Verify first.' } } }],
  ] as const) {
    it('recorded cold_transfer, then ' + label + ': transfer_to_office does not dial', async () => {
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: recordedTransfer } }, reply];
      await c.run('sage_handoff', HANDOFF_ARGS);
      await c.run('sage_handoff', HANDOFF_ARGS);
      const t = await c.run('transfer_to_office', {});
      expect(c.dial).not.toHaveBeenCalled();
      expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
      c.end();
    });
  }

  it('recorded cold_transfer, then a hand-off the voice app refuses itself (the ladder offer): transfer_to_office does not dial', async () => {
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: recordedTransfer } }];
    await c.run('sage_handoff', HANDOFF_ARGS);
    const sentBefore = sent.filter((x) => x.tool === 'sage_handoff').length;
    const refused = await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'patient_requested_human', schedulableHere: 'yes' });
    expect(refused.result.error).toBe('offer_first');
    const t = await c.run('transfer_to_office', {});
    expect(c.dial).not.toHaveBeenCalled();
    expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
    // The second hand-off really was refused locally, not sent.
    expect(sent.filter((x) => x.tool === 'sage_handoff').length).toBe(sentBefore);
    c.end();
  });

  it('a new recorded cold_transfer still registers its own target', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: recordedTransfer } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, transferNumberE164: '+17605550111', callbackId: 43 } } },
    ];
    await c.run('sage_handoff', HANDOFF_ARGS);
    await c.run('sage_handoff', HANDOFF_ARGS);
    await c.run('transfer_to_office', {});
    expect(c.dial).toHaveBeenCalledTimes(1);
    expect(c.dial.mock.calls[0][0]).toBe('+17605550111');
    c.end();
  });
});

describe('overlapping hand-offs: only the latest may register a transfer target', () => {
  it('an older recorded cold_transfer that answers after a newer not-recorded one registers nothing', async () => {
    const c = newCall();
    let releaseFirst: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        count += 1;
        if (count === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          return new Response(JSON.stringify({ tool, result: recordedTransfer }));
        }
        return new Response(JSON.stringify({ tool, result: notRecorded }));
      }),
    );
    const older = c.run('sage_handoff', HANDOFF_ARGS);
    while (!releaseFirst) await new Promise((r) => setImmediate(r));
    const newer = await c.run('sage_handoff', HANDOFF_ARGS);
    expect(newer.result.next_action).toBe(ASK_CALLER_TO_CALL_OFFICE);
    releaseFirst();
    const olderAnswer = await older;
    // The model gets nothing to act on from the superseded answer.
    expect(olderAnswer.result.superseded).toBe(true);
    expect(JSON.stringify(olderAnswer)).not.toContain('transfer_to_office"');
    expect(JSON.stringify(olderAnswer)).not.toContain('+17605550100');
    const t = await c.run('transfer_to_office', {});
    expect(c.dial).not.toHaveBeenCalled();
    expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
    c.end();
  });
});

describe('a superseded recorded cold_transfer files no staff ticket', () => {
  it('an older Encinitas transfer answering after a newer Oceanside one: no ticket, transfer goes to the newer target', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    let releaseFirst: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        count += 1;
        if (count === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          return new Response(JSON.stringify({ tool, result: recordedTransfer }));
        }
        return new Response(JSON.stringify({ tool, result: { ...recordedTransfer, transferNumberE164: '+17605550122', queueTeam: 'Oceanside OCS', callbackId: 44 } }));
      }),
    );
    const older = c.run('sage_handoff', HANDOFF_ARGS);
    while (!releaseFirst) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside' });
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockClear();
    vi.mocked(ticketingApiClient.createTicketExplicit).mockClear();
    releaseFirst();
    await older;
    await new Promise((r) => setTimeout(r, 300));
    // Other tests' fire-and-forget tickets can land late; only this call's count.
    const forThisCall = (calls: unknown[][]) =>
      calls.filter((args) => (args[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey?.match(new RegExp('-' + c.callId + '(-[a-z0-9]+){0,5}$')));
    expect(forThisCall(vi.mocked(ticketingApiClient.createLocationQueueTicket).mock.calls)).toHaveLength(0);
    expect(forThisCall(vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls)).toHaveLength(0);
    await c.run('transfer_to_office', {});
    expect(c.dial).toHaveBeenCalledTimes(1);
    expect(c.dial.mock.calls[0][0]).toBe('+17605550122');
    c.end();
  });
});

describe('overlapping bookings: only the newest sets the remembered attemptRef', () => {
  for (const [label, olderResult, newerResult, expected] of [
    ['older with a ref answers after newer without one', { booking_status: 'unknown', attemptRef: 'ba-0123456789abcdef' }, { booking_status: 'confirmed' }, undefined],
    ['older without a ref answers after newer with one', { booking_status: 'confirmed' }, { booking_status: 'unknown', attemptRef: 'ba-fedcba9876543210' }, 'ba-fedcba9876543210'],
  ] as const) {
    it(label, async () => {
      const c = newCall();
      let releaseFirst: (() => void) | undefined;
      let books = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: { body: string }) => {
          const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
          sent.push({ tool, body: JSON.parse(init.body) });
          if (tool !== 'sage_book') return new Response(JSON.stringify({ tool, result: {} }));
          books += 1;
          if (books === 1) {
            await new Promise<void>((resolve) => { releaseFirst = resolve; });
            return new Response(JSON.stringify({ tool, result: olderResult }));
          }
          return new Response(JSON.stringify({ tool, result: newerResult }));
        }),
      );
      const older = c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
      while (!releaseFirst) await new Promise((r) => setImmediate(r));
      await c.run('sage_book', { optionNumber: 2, confirmedTimeSpoken: '11:00' });
      releaseFirst();
      await older;
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' });
      const body = sent.filter((x) => x.tool === 'sage_handoff').slice(-1)[0].body as { callContext: Record<string, unknown> };
      expect(body.callContext.attemptRef).toBe(expected);
      c.end();
    });
  }
});

describe('superseded urgent hand-offs', () => {
  const URGENT = { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', method: 'urgent_escalation', reasonForCall: 'sudden vision loss' };
  const urgentRecorded = { ok: true, method: 'urgent_escalation', callbackId: 51, next_action: 'urgent_escalation', say: 'Connecting you now.' };
  const callbackRecorded = { ...recordedTransfer, method: 'callback', transferNumberE164: null, next_action: 'promise_callback', callbackId: 52 };

  it('an older urgent answer arriving after a newer non-urgent hand-off still dials on-call, gives nothing to act on, and keeps 911 / ER', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    let releaseFirst: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        count += 1;
        if (count === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          return new Response(JSON.stringify({ tool, result: urgentRecorded }));
        }
        return new Response(JSON.stringify({ tool, result: callbackRecorded }));
      }),
    );
    const older = c.run('sage_handoff', URGENT);
    while (!releaseFirst) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', HANDOFF_ARGS);
    releaseFirst();
    const out = await older;
    // A non-urgent hand-off never takes over the urgent page (round 8).
    expect(page).toHaveBeenCalledTimes(1);
    expect(out.result.superseded).toBe(true);
    expect(out.result.agent_instruction).toMatch(/nearest emergency room or call 911/);
    c.end();
  });

  it('a newer hand-off during the on-call dial: a failed dial returns superseded, not the dial-failed instruction', async () => {
    let failDial: (() => void) | undefined;
    const page = vi.fn(() => new Promise<void>((_resolve, reject) => { failDial = () => reject(new Error('handoff_failed:FAILED')); }));
    const c = newCall(page);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: urgentRecorded } }, { body: { tool: 'sage_handoff', result: callbackRecorded } }];
    const older = c.run('sage_handoff', URGENT);
    while (!failDial) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', HANDOFF_ARGS);
    failDial();
    const out = await older;
    expect(page).toHaveBeenCalledTimes(1);
    expect(out.result.superseded).toBe(true);
    expect(out).not.toHaveProperty('error', 'urgent_escalation_dial_failed');
    expect(JSON.stringify(out)).not.toMatch(/will call them back/);
    c.end();
  });
});

describe('a booking in flight clears the remembered attemptRef', () => {
  it('a booking_status_unknown hand-off during a newer booking sends no ref from the older one', async () => {
    const c = newCall();
    let releaseSecond: (() => void) | undefined;
    let books = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        if (tool !== 'sage_book') return new Response(JSON.stringify({ tool, result: {} }));
        books += 1;
        if (books === 2) {
          await new Promise<void>((resolve) => { releaseSecond = resolve; });
          return new Response(JSON.stringify({ tool, result: { booking_status: 'confirmed' } }));
        }
        return new Response(JSON.stringify({ tool, result: { booking_status: 'unknown', attemptRef: REF } }));
      }),
    );
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    const second = c.run('sage_book', { optionNumber: 2, confirmedTimeSpoken: '11:00' });
    while (!releaseSecond) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' });
    const body = sent.filter((x) => x.tool === 'sage_handoff').slice(-1)[0].body as { callContext: Record<string, unknown> };
    expect(body.callContext).not.toHaveProperty('attemptRef');
    releaseSecond();
    await second;
    c.end();
  });
});

describe('round 5: reschedules and superseded tickets', () => {
  it('a sage_reschedule clears an earlier booking ref, so its booking_status_unknown hand-off sends none', async () => {
    const c = newCall();
    replies.sage_book = [{ body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    await c.run('get_patient_appointments', {});
    await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' });
    expect(sent.some((x) => x.tool === 'sage_reschedule')).toBe(true);
    const body = sent.filter((x) => x.tool === 'sage_handoff').slice(-1)[0].body as { callContext: Record<string, unknown> };
    expect(body.callContext).not.toHaveProperty('attemptRef');
    c.end();
  });

  it('a superseded recorded callback hand-off files no staff ticket', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    const callbackRecorded = { ...recordedTransfer, method: 'callback', transferNumberE164: null, next_action: 'promise_callback', callbackId: 61 };
    let releaseFirst: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        count += 1;
        if (count === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          return new Response(JSON.stringify({ tool, result: callbackRecorded }));
        }
        return new Response(JSON.stringify({ tool, result: recordedTransfer }));
      }),
    );
    const older = c.run('sage_handoff', HANDOFF_ARGS);
    while (!releaseFirst) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', HANDOFF_ARGS);
    releaseFirst();
    await older;
    await new Promise((r) => setTimeout(r, 300));
    const forThisCall = (calls: unknown[][]) =>
      calls.filter((args) => (args[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey?.match(new RegExp('-' + c.callId + '(-[a-z0-9]+){0,5}$')));
    expect(forThisCall(vi.mocked(ticketingApiClient.createLocationQueueTicket).mock.calls)).toHaveLength(0);
    expect(forThisCall(vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls)).toHaveLength(0);
    c.end();
  });
});

describe('round 6: a locally refused hand-off takes over nothing', () => {
  const URGENT = { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', method: 'urgent_escalation', reasonForCall: 'sudden vision loss' };
  const urgentRecorded = { ok: true, method: 'urgent_escalation', callbackId: 71, next_action: 'urgent_escalation', say: 'Connecting you now.' };
  const LADDER_REFUSED = { ...HANDOFF_ARGS, handoffReason: 'patient_requested_human', schedulableHere: 'yes' };

  function deferFirst(first: unknown) {
    let release: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        count += 1;
        if (count === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
          return new Response(JSON.stringify({ tool, result: first }));
        }
        return new Response(JSON.stringify({ tool, result: {} }));
      }),
    );
    return async () => { while (!release) await new Promise((r) => setImmediate(r)); return release; };
  }
  const ticketsFor = async (callId: string) => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const mine = (calls: unknown[][]) =>
      calls.filter((args) => (args[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey?.match(new RegExp('-' + callId + '(-[a-z0-9]+){0,5}$')));
    return mine(vi.mocked(ticketingApiClient.createLocationQueueTicket).mock.calls).length + mine(vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls).length;
  };

  it('an urgent escalation in flight still pages on-call and files its ticket after a ladder refusal', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    const waitRelease = deferFirst(urgentRecorded);
    const older = c.run('sage_handoff', URGENT);
    const release = await waitRelease();
    const refused = await c.run('sage_handoff', LADDER_REFUSED);
    expect(refused.result.error).toBe('offer_first');
    release();
    const out = await older;
    expect(page).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out)).not.toContain('superseded');
    await new Promise((r) => setTimeout(r, 300));
    expect(await ticketsFor(c.callId)).toBeGreaterThan(0);
    c.end();
  });

  it('a recorded cold_transfer in flight, then a ladder refusal: no dial, the call-back is promised and ticketed', async () => {
    const c = newCall();
    const waitRelease = deferFirst(recordedTransfer);
    const older = c.run('sage_handoff', HANDOFF_ARGS);
    const release = await waitRelease();
    await c.run('sage_handoff', LADDER_REFUSED);
    release();
    const out = await older;
    expect(out.result.next_action).toBe('promise_callback');
    expect(out.result.method).toBe('callback');
    expect(out.result.say).toBe(RECORDED_CALLBACK_SCRIPT);
    expect(out.result.patientScript).toBe(RECORDED_CALLBACK_SCRIPT);
    expect(JSON.stringify(out)).not.toContain('Let me connect you');
    expect(JSON.stringify(out)).not.toContain('+17605550100');
    const t = await c.run('transfer_to_office', {});
    expect(c.dial).not.toHaveBeenCalled();
    expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
    await new Promise((r) => setTimeout(r, 300));
    expect(await ticketsFor(c.callId)).toBeGreaterThan(0);
    c.end();
  });
});

describe('round 8: urgent duties survive a newer non-urgent or refused hand-off', () => {
  const URGENT = { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', method: 'urgent_escalation', reasonForCall: 'sudden vision loss' };
  const urgentRecorded = { ok: true, method: 'urgent_escalation', callbackId: 81, next_action: 'urgent_escalation', say: 'Connecting you now.' };
  function deferFirstThen(first: unknown, rest: unknown) {
    let release: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        count += 1;
        if (count === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
          return new Response(JSON.stringify({ tool, result: first }));
        }
        return new Response(JSON.stringify({ tool, result: rest }));
      }),
    );
    return async () => { while (!release) await new Promise((r) => setImmediate(r)); return release; };
  }
  const ticketsFor = async (callId: string) => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const mine = (calls: unknown[][]) =>
      calls.filter((args) => (args[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey?.match(new RegExp('-' + callId + '(-[a-z0-9]+){0,5}$')));
    return mine(vi.mocked(ticketingApiClient.createLocationQueueTicket).mock.calls).length + mine(vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls).length;
  };

  for (const [label, newer] of [
    ['a newer service identity refusal', { ok: false, error: 'identity_required', agent_instruction: 'Verify first.' }],
    ['a newer failed hand-off', { ok: false, callback_recorded: false, next_action: ASK_CALLER_TO_CALL_OFFICE, say: HANDOFF_NOT_RECORDED_SCRIPT }],
  ] as const) {
    it('urgent escalation in flight, then ' + label + ': on-call is still paged and the urgent ticket filed', async () => {
      const page = vi.fn(async () => {});
      const c = newCall(page);
      const waitRelease = deferFirstThen(urgentRecorded, newer);
      const older = c.run('sage_handoff', URGENT);
      const release = await waitRelease();
      await c.run('sage_handoff', HANDOFF_ARGS);
      release();
      const out = await older;
      expect(page).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(out)).toMatch(/nearest emergency room or call 911/);
      await new Promise((r) => setTimeout(r, 300));
      expect(await ticketsFor(c.callId)).toBeGreaterThan(0);
      c.end();
    });
  }

  it('a newer urgent hand-off takes the duties over: the older one does not page as well', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    const waitRelease = deferFirstThen(urgentRecorded, urgentRecorded);
    const older = c.run('sage_handoff', URGENT);
    const release = await waitRelease();
    await c.run('sage_handoff', URGENT);
    expect(page).toHaveBeenCalledTimes(1);
    release();
    await older;
    expect(page).toHaveBeenCalledTimes(1);
    c.end();
  });

  it('a newer urgent_symptom hand-off without method does not take the page over: on-call is still paged once', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    const waitRelease = deferFirstThen(urgentRecorded, urgentRecorded);
    const older = c.run('sage_handoff', URGENT);
    const release = await waitRelease();
    const { method: _omit, ...noMethod } = URGENT;
    await c.run('sage_handoff', noMethod);
    release();
    await older;
    expect(page).toHaveBeenCalledTimes(1);
    c.end();
  });

  for (const method of [undefined, 'callback']) {
    it('a recorded transfer_to_office answer with method ' + String(method) + ' reaches the model as a call-back', async () => {
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, method } } }];
      const out = await c.run('sage_handoff', HANDOFF_ARGS);
      expect(out.result).toMatchObject({ method: 'callback', next_action: 'promise_callback', say: RECORDED_CALLBACK_SCRIPT });
      expect(JSON.stringify(out)).not.toContain('+17605550100');
      c.end();
    });
  }

  it('with no call id, a recorded transfer reaches the model as a call-back', async () => {
    const agent = createAzulSchedulingAgent(undefined, { callSid: 'CAhandoffnoid', callerPhone: '+17605550199' } as never);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: recordedTransfer } }];
    const handoff = (agent.tools as any[]).find((x) => x.name === 'sage_handoff');
    const raw = await handoff.invoke({}, JSON.stringify(HANDOFF_ARGS));
    const out = typeof raw === 'string' ? JSON.parse(raw) : raw;
    expect(out.result).toMatchObject({ method: 'callback', next_action: 'promise_callback', say: RECORDED_CALLBACK_SCRIPT });
    expect(JSON.stringify(out)).not.toContain('+17605550100');
  });
});

describe('the remembered attemptRef follows the latest booking', () => {
  it('a sage_book answer without an attemptRef clears the previous one', async () => {
    const c = newCall();
    replies.sage_book = [
      { body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF } } },
      { body: { tool: 'sage_book', result: { booking_status: 'confirmed' } } },
    ];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    await c.run('sage_book', { optionNumber: 2, confirmedTimeSpoken: '11:00' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' });
    const body = sent.filter((x) => x.tool === 'sage_handoff').slice(-1)[0].body as { callContext: Record<string, unknown> };
    expect(body.callContext).not.toHaveProperty('attemptRef');
  });

  it('a later booking with its own attemptRef replaces the earlier one', async () => {
    const c = newCall();
    const REF2 = 'ba-fedcba9876543210';
    replies.sage_book = [
      { body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF } } },
      { body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF2 } } },
    ];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    await c.run('sage_book', { optionNumber: 2, confirmedTimeSpoken: '11:00' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' });
    const body = sent.filter((x) => x.tool === 'sage_handoff').slice(-1)[0].body as { callContext: Record<string, unknown> };
    expect(body.callContext.attemptRef).toBe(REF2);
  });
});

describe('a recorded cold_transfer is dialled only with next_action transfer_to_office', () => {
  it('cold_transfer beside next_action promise_callback: no target and no dial', async () => {
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, next_action: 'promise_callback' } } }];
    const answer = await c.run('sage_handoff', HANDOFF_ARGS);
    // The model is told the call-back, never the transfer.
    expect(answer.result).toMatchObject({ method: 'callback', next_action: 'promise_callback', say: RECORDED_CALLBACK_SCRIPT, patientScript: RECORDED_CALLBACK_SCRIPT });
    expect(JSON.stringify(answer)).not.toContain('+17605550100');
    expect(JSON.stringify(answer)).not.toContain('Let me connect you');
    const t = await c.run('transfer_to_office', {});
    expect(c.dial).not.toHaveBeenCalled();
    expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
    c.end();
  });

  it('recorded cold_transfer with no transfer number: callback-only answer, no dial', async () => {
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, transferNumberE164: null } } }];
    const answer = await c.run('sage_handoff', HANDOFF_ARGS);
    expect(answer.result).toMatchObject({ method: 'callback', next_action: 'promise_callback', say: RECORDED_CALLBACK_SCRIPT });
    await c.run('transfer_to_office', {});
    expect(c.dial).not.toHaveBeenCalled();
    c.end();
  });

  it('cold_transfer with no next_action at all is not dialled either', async () => {
    const c = newCall();
    const { next_action: _omit, ...noAction } = recordedTransfer;
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: noAction } }];
    await c.run('sage_handoff', HANDOFF_ARGS);
    await c.run('transfer_to_office', {});
    expect(c.dial).not.toHaveBeenCalled();
    c.end();
  });
});

describe('(4) sage_handoff itself gets no answer', () => {
  for (const [label, reply] of [
    ['HTTP 500', { status: 500, body: 'internal error' }],
    ['HTTP 401', { status: 401, body: 'unauthorized' }],
    ['unreachable', new Error('socket hang up')],
  ] as const) {
    it(`${label}: the model gets the service's unconfirmed answer, not "use sage_handoff"`, async () => {
      const c = newCall();
      replies.sage_handoff = [reply as Reply];
      const answer = await c.run('sage_handoff', HANDOFF_ARGS);
      expect(answer.result).toMatchObject({
        ok: false,
        callback_recorded: 'unconfirmed',
        next_action: ASK_CALLER_TO_CALL_OFFICE,
        say: HANDOFF_NOT_RECORDED_SCRIPT,
      });
      expect(answer.result.agent_instruction).toMatch(/do not call sage_handoff again/i);
      expect(JSON.stringify(answer)).not.toMatch(/Use sage_handoff|call sage_handoff \(reason/);
      noCallBackPromise(JSON.stringify(answer));
      await c.run('transfer_to_office', {});
      expect(c.dial).not.toHaveBeenCalled();
      c.end();
    });
  }
});

describe('(5) what the voice app sends as callContext', () => {
  it('carries callId from metadata and the attemptRef remembered from sage_book, for booking_status_unknown', async () => {
    const c = newCall();
    replies.sage_book = [{ body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF, callback_recorded: false } } }];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ok: true, method: 'callback', callbackId: 9, next_action: 'promise_callback', say: 'ok' } } }];
    await c.run('sage_handoff', {
      ...HANDOFF_ARGS,
      handoffReason: 'booking_status_unknown',
      attemptRef: 'ba-fedcba9876543210',
      callId: 'model-made-up-call',
    });
    const body = sent.find((s) => s.tool === 'sage_handoff')!.body;
    expect(body.callContext).toMatchObject({ callId: c.callId, attemptRef: REF });
    expect(JSON.stringify(body)).not.toContain('model-made-up-call');
    expect(body).not.toHaveProperty('attemptRef');
    c.end();
  });

  it('sends no attemptRef for any other reason', async () => {
    const c = newCall();
    replies.sage_book = [{ body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF } } }];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'api_failure', attemptRef: REF });
    const body = sent.find((s) => s.tool === 'sage_handoff')!.body as { callContext: Record<string, unknown> };
    expect(body.callContext.callId).toBe(c.callId);
    expect(body.callContext).not.toHaveProperty('attemptRef');
    c.end();
  });

  it('never sends an attemptRef the model supplies, even a well-formed one, so a cleared ref cannot come back', async () => {
    const c = newCall();
    replies.sage_book = [
      { body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF } } },
      { body: { tool: 'sage_book', result: { booking_status: 'confirmed' } } },
    ];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    await c.run('sage_book', { optionNumber: 2, confirmedTimeSpoken: '11:00' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown', attemptRef: REF });
    const body = sent.filter((s) => s.tool === 'sage_handoff').slice(-1)[0].body;
    expect(JSON.stringify(body)).not.toContain(REF);
    c.end();
  });

  it('keeps the remembered attemptRef in the call itself: a new agent for the same call id starts without it', async () => {
    const c = newCall();
    replies.sage_book = [{ body: { tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF } } }];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    c.end();
    const later = createAzulSchedulingAgent(undefined, { callId: c.callId, callSid: 'CAhandofftestlate', callerPhone: '+17605550199' } as never);
    const handoff = (later.tools as any[]).find((x) => x.name === 'sage_handoff');
    await handoff.invoke({}, JSON.stringify({ ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' }));
    const body = sent.filter((s) => s.tool === 'sage_handoff').slice(-1)[0].body as { callContext: Record<string, unknown> };
    expect(body.callContext).not.toHaveProperty('attemptRef');
  });
});

describe('urgent, not recorded', () => {
  const URGENT_ARGS = {
    handoffReason: 'urgent_symptom',
    method: 'urgent_escalation',
    locationName: 'Encinitas',
    patientName: 'Test Patient',
    reasonForCall: 'sudden vision loss in one eye',
    urgencyScreenResult: 'sudden onset this morning',
  };
  const urgentNotRecorded = {
    ...notRecorded,
    method: 'urgent_escalation',
    say: URGENT_HANDOFF_NOT_RECORDED_SCRIPT,
  };

  it('(6) still pages on-call; the answer keeps 911 / ER and promises no call-back', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: urgentNotRecorded } }];
    const out = await c.run('sage_handoff', URGENT_ARGS);
    expect(page).toHaveBeenCalledTimes(1);
    expect(out.urgentEscalationDialed).toBe(true);
    const inner = JSON.parse(out.result).result;
    expect(inner.say).toBe(URGENT_HANDOFF_NOT_RECORDED_SCRIPT);
    expect(inner.voice_app_instruction).toMatch(/nearest emergency room or call 911/);
    noCallBackPromise(JSON.stringify(out));
    expect(out.instruction).toMatch(/Do not say a doctor is on the line until someone speaks/);
    c.end();
  });

  it('(6) pages on-call even when sage_handoff got no answer', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    replies.sage_handoff = [{ status: 503, body: 'down' }];
    const out = await c.run('sage_handoff', URGENT_ARGS);
    expect(page).toHaveBeenCalledTimes(1);
    const inner = JSON.parse(out.result).result;
    expect(inner.say).toBe(URGENT_HANDOFF_NOT_RECORDED_SCRIPT);
    expect(inner.voice_app_instruction).toMatch(/nearest emergency room or call 911/);
    c.end();
  });

  it('(7) dial failed + not recorded: never says the doctor will call them back', async () => {
    const page = vi.fn(async () => {
      throw new Error('handoff_failed:FAILED');
    });
    const c = newCall(page);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: urgentNotRecorded } }];
    const out = await c.run('sage_handoff', URGENT_ARGS);
    expect(page).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ urgentEscalationDialed: false, error: 'urgent_escalation_dial_failed' });
    expect(out.instruction).not.toMatch(/will call them back|will be paged/);
    expect(out.instruction).toMatch(/call the office right away/);
    expect(out.instruction).toMatch(/nearest emergency room or call 911/);
    noCallBackPromise(JSON.stringify(out));
    c.end();
  });

  it('dial failed + recorded keeps the paged-doctor meaning', async () => {
    const page = vi.fn(async () => {
      throw new Error('handoff_failed:FAILED');
    });
    const c = newCall(page);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ok: true, method: 'urgent_escalation', callbackId: 5, next_action: 'urgent_escalation', say: 'ok' } } }];
    const out = await c.run('sage_handoff', URGENT_ARGS);
    expect(out.instruction).toMatch(/on-call doctor will be paged/);
    c.end();
  });
});

describe('round 10: urgent duty is never superseded', () => {
  const urgentTransfer = (office: string, callbackId: number) => ({ body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: office + ' OCS', callbackId } } });
  const URGENT_AT = (office: string, reason: string) => ({ ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', locationName: office, reasonForCall: reason });

  it('a newer urgent transfer for a different office keeps the earlier urgent obligation: both are filed', async () => {
    const c = newCall();
    replies.sage_handoff = [urgentTransfer('Oceanside', 201), urgentTransfer('Encinitas', 202)];
    await c.run('sage_handoff', URGENT_AT('Oceanside', 'oceanside urgent'));
    await c.run('sage_handoff', URGENT_AT('Encinitas', 'encinitas urgent'));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const text = JSON.stringify(await ticketCalls(c.callId));
    expect(text).toMatch(/oceanside urgent/);
    expect(text).toMatch(/encinitas urgent/);
  });

  it('a newer urgent transfer for the same office still merges: one ticket', async () => {
    const c = newCall();
    replies.sage_handoff = [urgentTransfer('Oceanside', 203), urgentTransfer('Oceanside', 204)];
    await c.run('sage_handoff', URGENT_AT('Oceanside', 'first urgent'));
    await c.run('sage_handoff', URGENT_AT('oceanside ', 'second urgent'));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    expect(JSON.stringify(filed)).toMatch(/second urgent/);
  });

  it('a transfer connected to one office settles only that office\'s urgent obligation', async () => {
    const c = newCall();
    replies.sage_handoff = [urgentTransfer('Oceanside', 205), urgentTransfer('Encinitas', 206)];
    await c.run('sage_handoff', URGENT_AT('Oceanside', 'oceanside urgent'));
    await c.run('sage_handoff', URGENT_AT('Encinitas', 'encinitas urgent'));
    expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const text = JSON.stringify(await ticketCalls(c.callId));
    expect(text).toMatch(/oceanside urgent/);
    expect(text).not.toMatch(/encinitas urgent/);
  });

  it('an urgent dial that failed for one office is still filed after a transfer to another office connects', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [urgentTransfer('Oceanside', 211), urgentTransfer('Encinitas', 212)];
    await c.run('sage_handoff', URGENT_AT('Oceanside', 'oceanside urgent'));
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    await c.run('sage_handoff', URGENT_AT('Encinitas', 'encinitas urgent'));
    expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    const keys = filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys.some((k) => k.startsWith('azul-transfer-fail-' + c.callId))).toBe(true);
    expect(JSON.stringify(filed)).toMatch(/oceanside urgent/);
    expect(JSON.stringify(filed)).not.toMatch(/encinitas urgent/);
  });

  it('an urgent call-back shared by two offices is one ticket per office; a same-office retry replays its first payload', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 214 } } },
      { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 214 } } },
      { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 214 } } },
    ];
    // The Encinitas call-back's first post fails (its response may have been lost).
    vi.mocked(ticketingApiClient.createTicketExplicit).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await c.run('sage_handoff', { ...URGENT, locationName: 'Encinitas', reasonForCall: 'encinitas urgent callback' });
    await new Promise((r) => setTimeout(r, 300));
    // The same call-back for Oceanside: a key of its own, its own payload.
    await c.run('sage_handoff', { ...URGENT, locationName: 'Oceanside', reasonForCall: 'oceanside urgent callback' });
    await new Promise((r) => setTimeout(r, 300));
    // A same-office retry with other words: same key, the first payload.
    await c.run('sage_handoff', { ...URGENT, locationName: 'Encinitas', reasonForCall: 'encinitas retry wording' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    const enc = filed.filter((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey.replace(/-(ah|fb)$/, '') === 'azul-handoff-' + c.callId + '-cb214-u-encinitas');
    const oce = filed.filter((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey.replace(/-(ah|fb)$/, '') === 'azul-handoff-' + c.callId + '-cb214-u-oceanside');
    expect(enc.length).toBeGreaterThanOrEqual(2);
    for (const f of enc) {
      expect(JSON.stringify(f)).toMatch(/encinitas urgent callback/);
      expect(JSON.stringify(f)).not.toMatch(/encinitas retry wording|oceanside urgent callback/);
    }
    expect(oce.length).toBeGreaterThan(0);
    for (const f of oce) expect(JSON.stringify(f)).toMatch(/oceanside urgent callback/);
  });

  it('an urgent ticket for one office does not settle another office\'s urgent obligation', async () => {
    const c = newCall();
    replies.sage_handoff = [urgentTransfer('Oceanside', 207), { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 208 } } }];
    await c.run('sage_handoff', URGENT_AT('Oceanside', 'oceanside urgent'));
    await c.run('sage_handoff', { ...URGENT, locationName: 'Encinitas', reasonForCall: 'encinitas urgent callback' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const text = JSON.stringify(await ticketCalls(c.callId));
    expect(text).toMatch(/encinitas urgent callback/);
    expect(text).toMatch(/oceanside urgent/);
  });

  const URGENT = { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', method: 'urgent_escalation', reasonForCall: 'sudden vision loss' };
  const urgentRecorded = { ok: true, method: 'urgent_escalation', callbackId: 91, next_action: 'urgent_escalation', say: 'Connecting you now.' };
  const callbackRecorded = { ok: true, method: 'callback', callbackId: 92, next_action: 'promise_callback', say: 'We will call you.' };
  function deferFirstThen(first: unknown, rest: unknown) {
    let release: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
        sent.push({ tool, body: JSON.parse(init.body) });
        count += 1;
        if (count === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
          return new Response(JSON.stringify({ tool, result: first }));
        }
        return new Response(JSON.stringify({ tool, result: rest }));
      }),
    );
    return async () => { while (!release) await new Promise((r) => setImmediate(r)); return release; };
  }
  const ticketCalls = async (callId: string) => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const mine = (calls: unknown[][]) =>
      calls.filter((args) => (args[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey?.match(new RegExp('-' + callId + '(-[a-z0-9]+){0,5}$')));
    return [
      ...mine(vi.mocked(ticketingApiClient.createLocationQueueTicket).mock.calls),
      ...mine(vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls),
    ];
  };

  for (const [label, newer] of [
    ['a non-urgent call-back', callbackRecorded],
    ['a service identity refusal', { ok: false, error: 'identity_required', agent_instruction: 'Verify first.' }],
    ['a failed hand-off', notRecorded],
    ['a recorded live transfer', recordedTransfer],
  ] as const) {
    it('an urgent hand-off in flight, then ' + label + ': still pages once and files its ticket', async () => {
      const page = vi.fn(async () => {});
      const c = newCall(page);
      const waitRelease = deferFirstThen(urgentRecorded, newer);
      const older = c.run('sage_handoff', URGENT);
      const release = await waitRelease();
      await c.run('sage_handoff', HANDOFF_ARGS);
      release();
      const out = await older;
      expect(page).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(out)).toMatch(/nearest emergency room or call 911/);
      await new Promise((r) => setTimeout(r, 300));
      // Newer tickets share the call's idempotency key: the URGENT one must exist.
      expect(JSON.stringify(await ticketCalls(c.callId))).toMatch(/sudden vision loss/);
      c.end();
    });
  }

  it('a superseded urgent hand-off that came back as a cold transfer files its urgent ticket, and does not register a target', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    const waitRelease = deferFirstThen({ ...recordedTransfer, callbackId: 93 }, callbackRecorded);
    const older = c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    const release = await waitRelease();
    await c.run('sage_handoff', HANDOFF_ARGS);
    release();
    const out = await older;
    expect(out.result.superseded).toBe(true);
    // No target was registered, so nothing else connects this caller: the page runs.
    expect(page).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out)).toMatch(/nearest emergency room or call 911/);
    await new Promise((r) => setTimeout(r, 300));
    // Newer tickets share the call's idempotency key: the URGENT one must exist.
    expect(JSON.stringify(await ticketCalls(c.callId))).toMatch(/sudden vision loss/);
    const t = await c.run('transfer_to_office', {});
    expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
    c.end();
  });

  it('an urgent cold transfer withdrawn by a later ladder refusal still pages on-call', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    const waitRelease = deferFirstThen({ ...recordedTransfer, callbackId: 95 }, {});
    const older = c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    const release = await waitRelease();
    const refused = await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'patient_requested_human', schedulableHere: 'yes' });
    expect(refused.result.error).toBe('offer_first');
    release();
    await older;
    expect(page).toHaveBeenCalledTimes(1);
    const t = await c.run('transfer_to_office', {});
    expect(t).toMatchObject({ transferred: false, error: 'no_transfer_packet' });
    c.end();
  });

  it('an urgent cold transfer that IS registered is a live transfer: no page', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 96 } } }];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    expect(page).not.toHaveBeenCalled();
    c.end();
  });

  it('an older office failed dial does not outrank a newer registered transfer at the sweep', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 99 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Encinitas OCS', callbackId: 100 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
    const failed = await c.run('transfer_to_office', {});
    expect(failed.transferred).toBe(false);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'encinitas question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    const text = JSON.stringify(filed);
    expect(text).toMatch(/encinitas question/);
    expect(text).not.toMatch(/oceanside question/);
  });

  it('an older dial still pending when a newer target registers cannot restore its failure', async () => {
    const c = newCall();
    let failDial: (() => void) | undefined;
    c.dial.mockImplementationOnce(() => new Promise((resolve) => { failDial = () => resolve({ ok: false }); }));
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 101 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Encinitas OCS', callbackId: 102 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
    const older = c.run('transfer_to_office', {});
    while (!failDial) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'encinitas question' });
    failDial();
    expect((await older).transferred).toBe(false);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    const text = JSON.stringify(filed);
    expect(text).toMatch(/encinitas question/);
    expect(text).not.toMatch(/oceanside question/);
  });

  it('an older dial failing AFTER the newer one has failed and cleared its target cannot overwrite the newer failure', async () => {
    const c = newCall();
    let failA: (() => void) | undefined;
    c.dial
      .mockImplementationOnce(() => new Promise((resolve) => { failA = () => resolve({ ok: false }); }))
      .mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 103 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Encinitas OCS', callbackId: 104 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
    const a = c.run('transfer_to_office', {});
    while (!failA) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'encinitas question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    failA();
    expect((await a).transferred).toBe(false);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    const text = JSON.stringify(filed);
    expect(text).toMatch(/encinitas question/);
    expect(text).not.toMatch(/oceanside question/);
  });

  it('booked, then a failed transfer, then a newer registration, then a hangup before the dial: one ticket, newest office', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_book = [{ body: { tool: 'sage_book', result: { booking_status: 'confirmed' } } }];
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 105 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Encinitas OCS', callbackId: 106 } } },
    ];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'encinitas question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    expect(JSON.stringify(filed)).toMatch(/encinitas question/);
    expect(JSON.stringify(filed)).not.toMatch(/oceanside question/);
  });

  it('a connected transfer settles the obligation: the sweep files nothing', async () => {
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 107 } } }];
    await c.run('sage_handoff', HANDOFF_ARGS);
    expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    expect(await ticketCalls(c.callId)).toHaveLength(0);
  });

  it('a newer hand-off whose ticket fails does NOT settle the older obligation: booked, failed dial, 503, hangup still files one more', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_book = [{ body: { tool: 'sage_book', result: { booking_status: 'confirmed' } } }];
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 109 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'unavailable' } as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'newer callback question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    // The failed hand-off ticket is retried under its own key, and the older
    // obligation is still filed.
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(3);
    expect(filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey).filter((k) => k === 'azul-handoff-' + c.callId + '-cb92')).toHaveLength(2);
    expect(JSON.stringify(filed)).toMatch(/oceanside question/);
  });

  it('a partial reschedule keeps its urgent rebook ticket even when a transfer is owed (real tool path): two tickets', async () => {
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 110 } } }];
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    await c.run('sage_handoff', HANDOFF_ARGS);
    await c.run('get_patient_appointments', {});
    await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey)).toEqual(['azul-rebook-' + c.callId, 'azul-handoff-' + c.callId + '-cb110-r1']);
    expect(JSON.stringify(filed[0])).toMatch(/RESCHEDULE LEFT INCOMPLETE/);
    expect(JSON.stringify(filed[1])).not.toMatch(/RESCHEDULE LEFT INCOMPLETE/);
  });

  it('a partial reschedule followed by a confirmed booking still files the urgent rebook ticket, with a check-the-transcript note', async () => {
    const c = newCall();
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    replies.sage_book = [{ body: { tool: 'sage_book', result: { booking_status: 'confirmed' } } }];
    await c.run('get_patient_appointments', {});
    await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    await c.run('sage_book', { optionNumber: 1, confirmedTimeSpoken: '10:00' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    expect(JSON.stringify(filed)).toMatch(/RESCHEDULE LEFT INCOMPLETE/);
    expect(JSON.stringify(filed)).toMatch(/may be the replacement/);
  });

  it('a partial reschedule with an urgent transfer owed files two urgent tickets: the transfer\'s and its own rebook', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 117 } } }];
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', locationName: 'Oceanside', reasonForCall: 'sudden vision loss' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    await c.run('get_patient_appointments', {});
    await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    const rebook = filed.filter((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey === 'azul-rebook-' + c.callId);
    const transfer = filed.filter((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey !== 'azul-rebook-' + c.callId);
    expect(rebook.length).toBeGreaterThan(0);
    expect(transfer.length).toBeGreaterThan(0);
    for (const f of rebook) {
      expect(JSON.stringify(f)).toMatch(/RESCHEDULE LEFT INCOMPLETE/);
      expect(JSON.stringify(f)).not.toMatch(/sudden vision loss/);
    }
    for (const f of transfer) {
      expect(JSON.stringify(f)).toMatch(/sudden vision loss/);
      expect(JSON.stringify(f)).not.toMatch(/RESCHEDULE LEFT INCOMPLETE/);
    }
    expect(JSON.stringify(rebook)).toMatch(/"priority":"urgent"/);
  });

  it('a hand-off answered as urgent_escalation files an urgent-priority ticket', async () => {
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ok: true, method: 'urgent_escalation', callbackId: 118, next_action: 'urgent_escalation', say: 'Connecting you now.' } } }];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routed urgent by the service' });
    await new Promise((r) => setTimeout(r, 300));
    expect(JSON.stringify(await ticketCalls(c.callId))).toMatch(/"priority":"urgent"/);
    c.end();
  });

  it('every hand-off ticket has its own key, so a later call-back is a real ticket and settles the failed transfer', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 119 } } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 95 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback question' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second callback question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb95']);
  });

  it("an undialled obligation after an earlier call-back ticket files under its own key, never the earlier ticket's", async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 120 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback question' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    const keys = filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb120-r2']);
    expect(JSON.stringify(filed.slice(-1))).toMatch(/oceanside transfer question/);
  });

  it('a dialled obligation files under azul-transfer-fail-<callId>-<n>, and the rebook ticket under azul-rebook-<callId>', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 121 } } }];
    await c.run('sage_handoff', HANDOFF_ARGS);
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    expect((await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey)).toEqual([
      'azul-transfer-fail-' + c.callId + '-cb121-r1',
    ]);

    const d = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 122 } } }];
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    await d.run('sage_handoff', HANDOFF_ARGS);
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    await sweepAzulUnresolvedCall(d.callId);
    expect((await ticketCalls(d.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey)).toEqual([
      'azul-rebook-' + d.callId,
      'azul-handoff-' + d.callId + '-cb122-r1',
    ]);
  });


  it('an obligation registered by a hand-off urgent only by its request method stays urgent', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 149 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 150 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'urgent by method' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'routine oceanside question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const text = JSON.stringify(await ticketCalls(c.callId));
    expect(text).toMatch(/urgent by method/);
    expect(text).toMatch(/routine oceanside question/);
  });

  it('a sweep filing that fails is retried under the same key until it lands, and the obligation is settled', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 152 } } }];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'retried question' });
    c.end();
    vi.mocked(ticketingApiClient.createLocationQueueTicket)
      .mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never)
      .mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(Array(3).fill('azul-handoff-' + c.callId + '-cb152-r1'));
    expect(errors.mock.calls.some((a) => String(a[0]).includes('SWEEP_TICKET_UNFILED'))).toBe(false);
    errors.mockRestore();
  });

  it('a sweep filing that fails every attempt logs one structured, PHI-free error line', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 153 } } }];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'never filed question' });
    c.end();
    for (let i = 0; i < 3; i++) {
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
    }
    await sweepAzulUnresolvedCall(c.callId);
    // Three attempts under its own key and no generic re-filing.
    const filed = await ticketCalls(c.callId);
    expect(filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey)).toEqual(Array(3).fill('azul-handoff-' + c.callId + '-cb153-r1'));
    const lines = errors.mock.calls.map((a) => a.map(String).join(' ')).filter((l) => l.includes('SWEEP_TICKET_UNFILED'));
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
    expect(payload).toMatchObject({ event: 'azul_sweep_ticket_unfiled', callId: c.callId, attempts: 3, ticketKey: 'azul-handoff-' + c.callId + '-cb153-r1', durableFallback: 'none' });
    expect(lines[0]).not.toMatch(/Test Patient|7605550199|never filed question/);
    errors.mockRestore();
  });

  it('the sweep waits for a hand-off still awaiting its routing answer at hangup, then files what it registered', async () => {
    const c = newCall();
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff') await new Promise<void>((r) => { release = r; });
      const result = tool === 'sage_handoff' ? { ...recordedTransfer, callbackId: 154 } : {};
      return new Response(JSON.stringify({ tool, result }));
    }));
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late routing question' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    await new Promise((r) => setTimeout(r, 20));
    release();
    await running;
    await sweeping;
    const filed = await ticketCalls(c.callId);
    expect(JSON.stringify(filed)).toMatch(/late routing question/);
    expect(filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey)).toEqual(['azul-handoff-' + c.callId + '-cb154-r1']);
  });

  it('the in-flight hand-off wait is bounded: the sweep goes ahead after the timeout', async () => {
    azulSweepTiming.handoffWaitMs = 50;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = newCall();
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff') await new Promise<void>((r) => { release = r; });
      return new Response(JSON.stringify({ tool, result: tool === 'sage_handoff' ? callbackRecorded : {} }));
    }));
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'stuck question' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    const t0 = Date.now();
    await sweepAzulUnresolvedCall(c.callId);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(warns.mock.calls.some((a) => String(a[0]).includes('still had a hand-off in flight'))).toBe(true);
    release();
    await running;
    warns.mockRestore();
  });

  it('a transfer answer that arrives after the sweep gave up waiting registers no target and files its own ticket', async () => {
    azulSweepTiming.handoffWaitMs = 50;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = vi.fn(async () => {});
    const c = newCall(page);
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff') await new Promise<void>((r) => { release = r; });
      return new Response(JSON.stringify({ tool, result: tool === 'sage_handoff' ? { ...recordedTransfer, callbackId: 155 } : {} }));
    }));
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'late urgent question' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    release();
    await running;
    await new Promise((r) => setTimeout(r, 300));
    // No live target was registered: nothing is dialled.
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    expect(c.dial).not.toHaveBeenCalled();
    const filed = await ticketCalls(c.callId);
    expect(JSON.stringify(filed)).toMatch(/late urgent question/);
    expect(filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey.replace(/-(ah|fb)$/, ''))).toContain('azul-handoff-' + c.callId + '-cb155-u-encinitas-r1');
    expect(page).not.toHaveBeenCalled();
    warns.mockRestore();
  });

  it('a late transfer answer that reuses an already-ticketed callbackId files under its own registration key, outside the call queue', async () => {
    azulSweepTiming.handoffWaitMs = 50;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = newCall();
    let release: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff' && ++count === 2) await new Promise<void>((r) => { release = r; });
      const result = tool !== 'sage_handoff' ? {} : count === 1 ? callbackRecorded : { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 92 };
      return new Response(JSON.stringify({ tool, result }));
    }));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback question' });
    await new Promise((r) => setTimeout(r, 300));
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'late oceanside question' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    release();
    await running;
    await new Promise((r) => setTimeout(r, 300));
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb92-r2']);
    warns.mockRestore();
  });

  it('the ticket of an unrecorded later hand-off never settles a failed transfer routed to its own office', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 156 } } },
      { status: 503, body: 'unavailable' },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'unrecorded question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toContain('azul-transfer-fail-' + c.callId + '-cb156-r1');
  });

  it('a sweep ticket filed after teardown cleared the live transcript still carries the transcript taken at sweep entry', async () => {
    const c = newCall();
    let live = 'Caller: I need to move my appointment.';
    registerAzulTranscriptProvider(c.callId, () => live);
    let release: (() => void) | undefined;
    let count = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff' && ++count === 2) await new Promise<void>((r) => { release = r; });
      return new Response(JSON.stringify({ tool, result: tool === 'sage_handoff' ? { ...recordedTransfer, callbackId: 156 + count } : {} }));
    }));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second transfer question' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    await new Promise((r) => setTimeout(r, 20));
    live = ''; // teardown cleared the live transcript
    release();
    await running;
    await sweeping;
    unregisterAzulTranscriptProvider(c.callId);
    expect(JSON.stringify(await ticketCalls(c.callId))).toMatch(/I need to move my appointment/);
  });

  it('a hand-off ticket whose post failed is retried under its own key by the sweep, before any generic ticket', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: callbackRecorded } }];
    // The post times out: the ticket may have saved.
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'lost response question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb92']);
  });

  it('a late transfer answer whose filing fails goes through the sweep retry, and its failure line once the end of the call reconciles it', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    azulSweepTiming.handoffWaitMs = 50;
    azulSweepTiming.idleMemoryMs = 50;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = newCall();
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff') await new Promise<void>((r) => { release = r; });
      return new Response(JSON.stringify({ tool, result: tool === 'sage_handoff' ? { ...recordedTransfer, callbackId: 160 } : {} }));
    }));
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late failing question' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    // Its three attempts and the end's last one all fail.
    for (let i = 0; i < 4; i++) {
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
    }
    release();
    await running;
    const keys = async () => (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    const lines = () => errors.mock.calls.filter((a) => String(a[0]).includes('SWEEP_TICKET_UNFILED'));
    expect(await keys()).toEqual(Array(3).fill('azul-handoff-' + c.callId + '-cb160-r1'));
    // Not final yet: the end of the call's lifetime makes one last attempt.
    expect(lines()).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(await keys()).toEqual(Array(4).fill('azul-handoff-' + c.callId + '-cb160-r1'));
    expect(lines()).toHaveLength(1);
    warns.mockRestore();
    errors.mockRestore();
  });

  it('the transcript snapshot is released when the sweep ends with nothing pending', async () => {
    const c = newCall();
    registerAzulTranscriptProvider(c.callId, () => 'Caller: hello.');
    c.end();
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    expect(azulSweepTranscriptHeld(c.callId)).toBe(true);
    await sweeping;
    expect(azulSweepTranscriptHeld(c.callId)).toBe(false);
    unregisterAzulTranscriptProvider(c.callId);
  });

  it('the transcript snapshot is held for a late hand-off until it finishes, and never past the hard cap', async () => {
    azulSweepTiming.handoffWaitMs = 50;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = newCall();
    registerAzulTranscriptProvider(c.callId, () => 'Caller: hello.');
    const releases: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff') await new Promise<void>((r) => { releases.push(r); });
      return new Response(JSON.stringify({ tool, result: tool === 'sage_handoff' ? callbackRecorded : {} }));
    }));
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late question' });
    while (releases.length === 0) await new Promise((r) => setImmediate(r));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    expect(azulSweepTranscriptHeld(c.callId)).toBe(true);
    releases[0]();
    await running;
    await new Promise((r) => setTimeout(r, 0));
    expect(azulSweepTranscriptHeld(c.callId)).toBe(false);

    // Hard cap (hand-off wait + every attempt timing out + backoff + margin):
    // a hand-off that never answers does not keep it.
    azulSweepTiming.filingTimeoutMs = 10;
    azulSweepTiming.transcriptMarginMs = 10;
    expect(azulSweepInternals.sweepTranscriptCapMs()).toBe(90);
    const d = newCall();
    registerAzulTranscriptProvider(d.callId, () => 'Caller: hello again.');
    const stuck = d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'stuck question' });
    while (releases.length < 2) await new Promise((r) => setImmediate(r));
    d.end();
    await sweepAzulUnresolvedCall(d.callId);
    expect(azulSweepTranscriptHeld(d.callId)).toBe(true);
    await new Promise((r) => setTimeout(r, 120));
    expect(azulSweepTranscriptHeld(d.callId)).toBe(false);
    releases[1]();
    await stuck;
    unregisterAzulTranscriptProvider(c.callId);
    unregisterAzulTranscriptProvider(d.callId);
    warns.mockRestore();
  });

  it('a replayed hand-off key retried by the sweep settles only what its first post covered', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 161 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    // The retry joins call-back 92 again (same key); its post fails.
    vi.mocked(ticketingApiClient.createTicketExplicit).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss again' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toContain('azul-handoff-' + c.callId + '-cb161-r2');
  });

  it('an unrecorded hand-off ticket retried by the sweep never settles a transfer routed to its own office', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 162 } } },
      { status: 503, body: 'unavailable' },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    vi.mocked(ticketingApiClient.createTicketExplicit).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'unrecorded urgent question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toContain('azul-handoff-' + c.callId + '-cb162-r1');
  });

  it('a rebook ticket that fails is retried under its own key', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const d = newCall();
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
    await sweepAzulUnresolvedCall(d.callId);
    const keys = (await ticketCalls(d.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-rebook-' + d.callId, 'azul-rebook-' + d.callId]);
  });

  it('the rebook ticket is not suppressed when a transfer connects during its retries', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const { markAzulTransferAccepted } = await import('./azulSchedulingAgent');
    const d = newCall();
    d.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 164 } } }];
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
    expect((await d.run('transfer_to_office', {})).transferred).toBe(false);
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    // The first rebook post fails, and a transfer is accepted before the retry.
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(async () => {
      markAzulTransferAccepted(d.callId);
      return { ok: false, status: 503, text: 'x' } as never;
    });
    await sweepAzulUnresolvedCall(d.callId);
    const rebook = (await ticketCalls(d.callId)).filter((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey === 'azul-rebook-' + d.callId);
    expect(rebook).toHaveLength(2);
    expect(JSON.stringify(rebook[1])).toMatch(/RESCHEDULE LEFT INCOMPLETE/);
    unregisterAzulOfficeTransferCallback(d.callId);
  });

  it('an urgent hand-off ticket that failed is still retried by the sweep after a routine transfer connects', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 165 } } },
    ];
    vi.mocked(ticketingApiClient.createTicketExplicit).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine transfer question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys.filter((k) => k.replace(/-(ah|fb)$/, '') === 'azul-handoff-' + c.callId + '-cb92-u-encinitas')).toHaveLength(2);
  });

  it('a stalled filing is bounded and aborted: the sweep goes on and retries its key', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    azulSweepTiming.filingTimeoutMs = 50;
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: callbackRecorded } }];
    let stalledSignal: AbortSignal | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(((params: { signal?: AbortSignal }) => {
      stalledSignal = params.signal;
      return new Promise(() => {});
    }) as never);
    let abortedBeforeRetry: boolean | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce((async () => {
      abortedBeforeRetry = stalledSignal?.aborted;
      return { ok: true, status: 200, text: '{}' };
    }) as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'stalled question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb92']);
    expect(stalledSignal).toBeInstanceOf(AbortSignal);
    expect(abortedBeforeRetry).toBe(true);
  });

  it('the transcript snapshot is re-armed per filing attempt: a sweep with several slow obligations keeps it to the last attempt', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    azulSweepTiming.handoffWaitMs = 10;
    azulSweepTiming.filingTimeoutMs = 40;
    azulSweepTiming.transcriptMarginMs = 10;
    expect(azulSweepInternals.sweepTranscriptCapMs()).toBe(140);
    const c = newCall();
    let live = 'Caller: please move both appointments.';
    registerAzulTranscriptProvider(c.callId, () => live);
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 181 } } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 182 } } },
    ];
    const fail = { ok: false, status: 0, text: 'timeout' };
    const lq = vi.mocked(ticketingApiClient.createLocationQueueTicket);
    lq.mockResolvedValueOnce(fail as never).mockResolvedValueOnce(fail as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first question' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second question' });
    await new Promise((r) => setTimeout(r, 300));
    // In the sweep: five slow failures (35 ms each), then the sixth attempt
    // succeeds about 175 ms in, past one 140 ms cap.
    const slow = (r: typeof fail) => (async () => { await new Promise((x) => setTimeout(x, 35)); return r; }) as never;
    for (let i = 0; i < 5; i++) lq.mockImplementationOnce(slow(fail));
    lq.mockImplementationOnce(slow({ ok: true, status: 200, text: '{}' }));
    c.end();
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    live = ''; // teardown cleared the live transcript
    await sweeping;
    unregisterAzulTranscriptProvider(c.callId);
    const calls = await ticketCalls(c.callId);
    const last = calls[calls.length - 1][0] as { body: { idempotencyKey: string; callData: { transcript?: string } } };
    expect(last.body.idempotencyKey).toBe('azul-handoff-' + c.callId + '-cb182');
    expect(last.body.callData.transcript).toMatch(/move both appointments/);
    errors.mockRestore();
  });

  it('the transfer-connected record outlives teardown: a routine hand-off answered after the sweep files no call-back', async () => {
    azulSweepTiming.handoffWaitMs = 50;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = newCall();
    let handoffs = 0;
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      let result: unknown = {};
      if (tool === 'sage_handoff') {
        handoffs += 1;
        if (handoffs === 1) result = recordedTransfer;
        else {
          await new Promise<void>((r) => { release = r; });
          result = { ...callbackRecorded, callbackId: 171 };
        }
      }
      return new Response(JSON.stringify({ tool, result }));
    }));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
    const late = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late routine question' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    release();
    await late;
    await new Promise((r) => setTimeout(r, 50));
    expect(JSON.stringify(await ticketCalls(c.callId))).not.toMatch(/late routine question/);
    warns.mockRestore();
  });

  it('the swept marker is set in the same step that finds the filing queue empty', async () => {
    const id = 'rtc_drain_internals_1';
    const order: string[] = [];
    let first!: () => void;
    let second!: () => void;
    const link = azulSweepInternals.enqueueTicket(id, () => new Promise<void>((r) => { first = r; }));
    // A filing queued from the first one's result is still waited for.
    void (link as Promise<unknown>).then(() => {
      void azulSweepInternals.enqueueTicket(id, () => new Promise<void>((r) => { second = r; order.push('second queued'); }));
    });
    const draining = azulSweepInternals.drainTicketChain(id, () => order.push('stable'));
    while (!first) await new Promise((r) => setImmediate(r));
    first();
    while (!second) await new Promise((r) => setImmediate(r));
    expect(order).toEqual(['second queued']);
    second();
    await draining;
    order.push('after drain');
    expect(order).toEqual(['second queued', 'stable', 'after drain']);
  });

  it('an urgent hand-off answered while the sweep waits for it does not page on-call after hangup', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'sage_handoff') await new Promise<void>((r) => { release = r; });
      return new Response(JSON.stringify({ tool, result: tool === 'sage_handoff' ? { ...callbackRecorded, callbackId: 166 } : {} }));
    }));
    const running = c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'urgent during teardown' });
    while (!release) await new Promise((r) => setImmediate(r));
    c.end();
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    await new Promise((r) => setTimeout(r, 20));
    release();
    await running;
    await sweeping;
    expect(page).not.toHaveBeenCalled();
    expect(JSON.stringify(await ticketCalls(c.callId))).toMatch(/urgent during teardown/);
  });

  it('a partial reschedule files its rebook under its own key; a hand-off key that may have saved is retried as it was', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const d = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: callbackRecorded } }];
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'callback question' });
    await new Promise((r) => setTimeout(r, 300));
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    await sweepAzulUnresolvedCall(d.callId);
    const keys = (await ticketCalls(d.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + d.callId + '-cb92', 'azul-rebook-' + d.callId, 'azul-handoff-' + d.callId + '-cb92']);
  });

  it('a transfer registration that reuses an already-ticketed callbackId files its obligation under a key of its own', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 92 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback question' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb92-r2']);
  });

  it('a rebook ticket still unfiled after its retries is reported once, PHI-free; the transfer ticket still files', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const d = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 146 } } }];
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    // Every attempt at the rebook ticket is refused.
    for (let i = 0; i < 3; i++) {
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sweepAzulUnresolvedCall(d.callId);
    const lines = errors.mock.calls.map((a) => String(a[0])).filter((l) => l.includes('SWEEP_TICKET_UNFILED'));
    errors.mockRestore();
    const keys = (await ticketCalls(d.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual([...Array(3).fill('azul-rebook-' + d.callId), 'azul-handoff-' + d.callId + '-cb146-r1']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('azul-rebook-' + d.callId);
    expect(lines[0]).not.toMatch(/Test Patient|RESCHEDULE|555/);
  });

  it('an unfiled rebook reservation (name, phone) is dropped when the swept marker expires, even mid-filing', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const d = newCall();
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [
      { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
      { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
    ];
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 3; i++) vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
    try {
      await sweepAzulUnresolvedCall(d.callId);
      expect(azulSweepInternals.rebookHeld(d.callId)).toBe(true);
      // A late partial starts a retry that is still running when the marker expires.
      let finish: (() => void) | undefined;
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
        () => new Promise((r) => { finish = () => r({ ok: false, status: 503, text: 'x' } as never); }) as never,
      );
      for (let i = 0; i < 2; i++) vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
      const late = d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
      while (!finish) await new Promise((r) => setImmediate(r));
      azulSweepInternals.forgetSweptCall(d.callId);
      expect(azulSweepInternals.rebookHeld(d.callId)).toBe(true);
      finish();
      await late;
      expect(azulSweepInternals.rebookHeld(d.callId)).toBe(false);
    } finally {
      errors.mockRestore();
      warns.mockRestore();
    }
  });

  it('a filed rebook is settled: a later partial result on the same call posts nothing more', async () => {
    const d = newCall();
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [
      { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
      { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
    ];
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sweepAzulUnresolvedCall(d.callId);
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    warns.mockRestore();
    const rebook = (await ticketCalls(d.callId)).filter((f) => /RESCHEDULE LEFT INCOMPLETE/.test(JSON.stringify(f)));
    expect(rebook).toHaveLength(1);
    expect((rebook[0][0] as { body: { idempotencyKey: string } }).body.idempotencyKey).toBe('azul-rebook-' + d.callId);
  });

  it('an unfiled rebook is retried by a later path under the same key and payload', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const d = newCall();
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [
      { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
      { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
    ];
    await d.run('get_patient_appointments', {});
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    d.end();
    for (let i = 0; i < 3; i++) {
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sweepAzulUnresolvedCall(d.callId);
    // A partial answered after the sweep: the same key, the same payload.
    await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    errors.mockRestore();
    warns.mockRestore();
    const rebook = (await ticketCalls(d.callId)).filter((f) => /RESCHEDULE LEFT INCOMPLETE/.test(JSON.stringify(f)));
    expect(rebook).toHaveLength(4);
    for (const f of rebook) expect((f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey).toBe('azul-rebook-' + d.callId);
    const reason = (f: unknown[]) => JSON.stringify((f[0] as { body: { description?: unknown; patientPhone?: unknown } }).body);
    expect(reason(rebook[3])).toBe(reason(rebook[0]));
  });

  it('a late partial result gets its own rebook key, distinct from the generic ticket the sweep filed meanwhile', async () => {
    azulSweepTiming.handoffWaitMs = 30;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const d = newCall();
    let release: ((status: string) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'get_patient_appointments') return new Response(JSON.stringify({ tool, result: { appointments: [{ number: 1 }] } }));
      if (tool === 'sage_availability') return new Response(JSON.stringify({ tool, result: { slots: [{ number: 1, time: '11:00' }] } }));
      if (tool === 'sage_reschedule') {
        const status = await new Promise<string>((r) => { release = r; });
        return new Response(JSON.stringify({ tool, result: { reschedule_status: status } }));
      }
      return new Response(JSON.stringify({ tool, result: {} }));
    }));
    await d.run('get_patient_appointments', {});
    await d.run('sage_availability', { eventName: 'Routine Eye Exam', locationName: 'Encinitas' });
    const running = d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    while (!release) await new Promise((r) => setImmediate(r));
    d.end();
    await sweepAzulUnresolvedCall(d.callId);
    release('cancelled_not_rebooked');
    await running;
    warns.mockRestore();
    const filed = await ticketCalls(d.callId);
    const rebook = filed.filter((f) => /RESCHEDULE LEFT INCOMPLETE/.test(JSON.stringify(f)));
    expect(rebook).toHaveLength(1);
    expect((rebook[0][0] as { body: { idempotencyKey: string } }).body.idempotencyKey).toBe('azul-rebook-' + d.callId);
    for (const f of filed) if ((f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey === 'azul-sweep-' + d.callId) expect(JSON.stringify(f)).not.toMatch(/RESCHEDULE LEFT INCOMPLETE/);
  });

  const rescheduleInFlight = () => {
    let release: ((status: string) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
      if (tool === 'get_patient_appointments') return new Response(JSON.stringify({ tool, result: { appointments: [{ number: 1 }] } }));
      if (tool === 'sage_reschedule') {
        const status = await new Promise<string>((r) => { release = r; });
        return new Response(JSON.stringify({ tool, result: { reschedule_status: status } }));
      }
      return new Response(JSON.stringify({ tool, result: {} }));
    }));
    return async () => { while (!release) await new Promise((r) => setImmediate(r)); return release; };
  };

  it('a reschedule in flight at hang-up is waited for: its partial result gets one urgent rebook ticket', async () => {
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const d = newCall();
    const waitRelease = rescheduleInFlight();
    await d.run('get_patient_appointments', {});
    const running = d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    const release = await waitRelease();
    d.end();
    const sweeping = sweepAzulUnresolvedCall(d.callId);
    await new Promise((r) => setTimeout(r, 20));
    release('cancelled_not_rebooked');
    await running;
    await sweeping;
    const filed = (await ticketCalls(d.callId)).filter((f) => /RESCHEDULE LEFT INCOMPLETE/.test(JSON.stringify(f)));
    expect(filed).toHaveLength(1);
    warns.mockRestore();
  });

  it('a partial reschedule answered after the sweep stopped waiting still files its urgent rebook ticket', async () => {
    azulSweepTiming.handoffWaitMs = 30;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const d = newCall();
    const waitRelease = rescheduleInFlight();
    await d.run('get_patient_appointments', {});
    const running = d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    const release = await waitRelease();
    d.end();
    await sweepAzulUnresolvedCall(d.callId);
    release('cancelled_not_rebooked');
    await running;
    const filed = (await ticketCalls(d.callId)).filter((f) => /RESCHEDULE LEFT INCOMPLETE/.test(JSON.stringify(f)));
    expect(filed).toHaveLength(1);
    const body = (filed[0][0] as { body: { idempotencyKey: string; priority: string } }).body;
    expect(body.idempotencyKey).toBe('azul-rebook-' + d.callId);
    expect(body.priority).toBe('urgent');
    warns.mockRestore();
  });

  it('a rebook filed after the sweep flushes the timeline with its outcome (round 17)', async () => {
    azulSweepTiming.handoffWaitMs = 30;
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hook = azulSweepInternals.lateTimelineFlush();
    const original = hook.run;
    const flushed: string[] = [];
    hook.run = async (id: string) => { flushed.push(id); };
    try {
      const d = newCall();
      const waitRelease = rescheduleInFlight();
      await d.run('get_patient_appointments', {});
      const running = d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
      const release = await waitRelease();
      d.end();
      await sweepAzulUnresolvedCall(d.callId);
      expect(flushed.filter((id) => id === d.callId)).toEqual([]);
      release('cancelled_not_rebooked');
      await running;
      await new Promise((r) => setTimeout(r, 20));
      expect(flushed.filter((id) => id === d.callId).length).toBeGreaterThan(0);
    } finally {
      hook.run = original;
      warns.mockRestore();
    }
  });

  it('the empty-timeline duration is measured to the sweep start, not past its waits', async () => {
    const { callMetadataForDB } = await import('../services/callMetadataStore');
    const keysFor = async (id: string) => (await ticketCalls(id)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    // 44.2 s on the line at hang-up (the floor is 45 s); the sweep then waits
    // about a second on a queued filing.
    const short = 'rtc_handoff_test_short_' + Date.now();
    callMetadataForDB.set(short, { twilioCallSid: 'CAshort', startTime: new Date(Date.now() - 44_200) } as never);
    void azulSweepInternals.enqueueTicket(short, () => new Promise((r) => setTimeout(r, 1_000)));
    await sweepAzulUnresolvedCall(short);
    expect(await keysFor(short)).toEqual([]);
    // A real dead end (past the floor at hang-up) still files.
    const long = 'rtc_handoff_test_long_' + Date.now();
    callMetadataForDB.set(long, { twilioCallSid: 'CAlong', startTime: new Date(Date.now() - 46_000) } as never);
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sweepAzulUnresolvedCall(long);
    warns.mockRestore();
    expect((await keysFor(long)).length).toBeGreaterThan(0);
    callMetadataForDB.delete(short);
    callMetadataForDB.delete(long);
  });

  it('a retry that joins the same recorded call-back reuses its key; a hand-off with no callbackId is keyed by sequence', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: undefined } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'booking_status_unknown' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', HANDOFF_ARGS);
    await new Promise((r) => setTimeout(r, 300));
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-3']);
    c.end();
  });

  it('an urgent hand-off that joins an already-ticketed call-back gets its own key, never the routine replay', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_handoff', HANDOFF_ARGS);
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    await new Promise((r) => setTimeout(r, 300));
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toEqual(['azul-handoff-' + c.callId + '-cb92', 'azul-handoff-' + c.callId + '-cb92-u-encinitas-ah']);
    c.end();
  });

  it('a routine target registered behind an urgent obligation is promoted, not lost, when an urgent ticket settles it', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 130 } } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 131 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 132 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createTicketExplicit).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, text: '{}' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'urgent callback question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'routine oceanside question' });
    finish();
    await new Promise((r) => setTimeout(r, 50));
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    const keys = filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(JSON.stringify(filed)).toMatch(/routine oceanside question/);
    expect(keys).toContain('azul-transfer-fail-' + c.callId + '-cb132-r3');
  });

  it('a queued routine ticket is dropped if a newer transfer connected while it waited', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 96 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 123 } } },
    ];
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, text: '{}' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'queued question' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
    finish();
    await new Promise((r) => setTimeout(r, 300));
    expect(JSON.stringify(await ticketCalls(c.callId))).not.toMatch(/queued question/);
    c.end();
  });

  it('a queued routine ticket still files when the newer hand-off sent after it fails', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 99 } } },
      { body: { tool: 'sage_handoff', result: notRecorded } },
    ];
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, text: '{}' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'queued question' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'failed newer question' });
    finish();
    await new Promise((r) => setTimeout(r, 300));
    const filed = await ticketCalls(c.callId);
    const keys = filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(JSON.stringify(filed)).toMatch(/queued question/);
    expect(keys).toContain('azul-handoff-' + c.callId + '-cb99');
    c.end();
  });

  it('the sweep drains filings queued while it waited before judging the obligation', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 124 } } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 97 } } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 98 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: false, status: 503, text: 'x' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    await new Promise((r) => setTimeout(r, 20));
    // A newer hand-off queues its ticket while the sweep is waiting.
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late callback question' });
    finish();
    await sweeping;
    c.end();
    const text = JSON.stringify(await ticketCalls(c.callId));
    expect(text).toMatch(/late callback question/);
    expect(text).not.toMatch(/transfer question/);
  });

  it('ticket filings on one call are serialized: an urgent filing waits for a routine one still in flight', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 93 } } },
    ];
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, text: '{}' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    await new Promise((r) => setTimeout(r, 100));
    expect(await ticketCalls(c.callId)).toHaveLength(1);
    finish();
    await new Promise((r) => setTimeout(r, 300));
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(2);
    expect(JSON.stringify(filed.slice(-1))).toMatch(/sudden vision loss/);
    c.end();
  });

  it('a routine registration never replaces an urgent transfer obligation', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 115 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 116 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'routine oceanside question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    // Both stay owed and the sweep files both, each under its own key.
    const filed = await ticketCalls(c.callId);
    const keys = filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(filed).toHaveLength(2);
    const byKey = Object.fromEntries(filed.map((f, i) => [keys[i], JSON.stringify(f)]));
    expect(byKey['azul-handoff-' + c.callId + '-cb115-u-encinitas-r1-ah']).toMatch(/sudden vision loss/);
    expect(byKey['azul-handoff-' + c.callId + '-cb116-r2']).toMatch(/routine oceanside question/);
  });

  it('with no timeline at all, the sweep still files the routine obligation waiting behind an urgent one', async () => {
    const { getAzulTimeline } = await import('../services/toolTimeline');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 140 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 141 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'routine oceanside question' });
    getAzulTimeline(c.callId)?.splice(0);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const text = JSON.stringify(await ticketCalls(c.callId));
    expect(text).toMatch(/sudden vision loss/);
    expect(text).toMatch(/routine oceanside question/);
  });

  it('a call-back retry that reuses an earlier callbackId never settles an obligation registered after its first filing', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 142 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback question' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    // The retry joins call-back 92 again: the service would replay the first ticket.
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'retry callback question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    const keys = filed.map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toContain('azul-handoff-' + c.callId + '-cb142-r2');
    expect(JSON.stringify(filed)).toMatch(/oceanside transfer question/);
  });

  it('a call-back whose first post lost its response still covers only what that first post covered', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 145 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    // The first post times out: the ticket may or may not have been saved.
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback question' });
    await new Promise((r) => setTimeout(r, 300));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside transfer question' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'retry callback question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toContain('azul-handoff-' + c.callId + '-cb145-r2');
  });

  it('a queued call-back ticket is dropped when a live transfer connected, even if teardown ran before the queue drained', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
      { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 143 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 144 } } },
    ];
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, text: '{}' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'queued question' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
    c.end();
    finish();
    await new Promise((r) => setTimeout(r, 300));
    expect(JSON.stringify(await ticketCalls(c.callId))).not.toMatch(/queued question/);
  });

  it('a cancelled-but-not-rebooked reschedule alone fires the urgent rebook ticket (real tool path)', async () => {
    const c = newCall();
    replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
    replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
    await c.run('get_patient_appointments', {});
    await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    expect(JSON.stringify(filed)).toMatch(/RESCHEDULE LEFT INCOMPLETE/);
    expect((filed[0][0] as { body: { priority: string } }).body.priority).toBe('urgent');
  });

  it('an outstanding obligation is filed even when the call has no timeline at all', async () => {
    const { getAzulTimeline } = await import('../services/toolTimeline');
    const c = newCall();
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 113 } } }];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'no timeline question' });
    getAzulTimeline(c.callId)?.splice(0);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    expect(JSON.stringify(filed)).toMatch(/no timeline question/);
  });

  it('an urgent transfer obligation is not settled by a routine ticket: the sweep still files the urgent one', async () => {
    const c = newCall();
    c.dial.mockResolvedValueOnce({ ok: false });
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 114 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    expect((await c.run('transfer_to_office', {})).transferred).toBe(false);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine callback question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(2);
    expect(JSON.stringify(filed.slice(-1))).toMatch(/sudden vision loss/);
  });

  it('a hangup while the newer hand-off ticket is still being filed does not file a second one for the older transfer', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 111 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'older transfer question' });
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, text: '{}' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'newer callback question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    c.end();
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    await new Promise((r) => setTimeout(r, 100));
    finish();
    await sweeping;
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    expect(JSON.stringify(filed)).toMatch(/newer callback question/);
  });

  it('the sweep keeps the call metadata it started with when teardown deletes it during the wait', async () => {
    const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
    const { callMetadataForDB } = await import('../services/callMetadataStore');
    const c = newCall();
    callMetadataForDB.set(c.callId, { twilioCallSid: 'CAmetasnapshot' } as never);
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 112 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'older transfer question' });
    let finish: (() => void) | undefined;
    vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ ok: false, status: 503, text: 'unavailable' } as never); }),
    );
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'newer callback question' });
    while (!finish) await new Promise((r) => setImmediate(r));
    c.end();
    const sweeping = sweepAzulUnresolvedCall(c.callId);
    callMetadataForDB.delete(c.callId); // teardown, right after starting the sweep
    finish();
    await sweeping;
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(3);
    for (const f of filed.slice(1)) expect(JSON.stringify(f)).toMatch(/CAmetasnapshot/);
  });

  it('a ticket filed by a newer hand-off settles an older transfer obligation: no second ticket at the sweep', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 108 } } },
      { body: { tool: 'sage_handoff', result: callbackRecorded } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'older transfer question' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'newer callback question' });
    await new Promise((r) => setTimeout(r, 300));
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    expect(JSON.stringify(filed)).toMatch(/newer callback question/);
  });

  it('the sweep files the NEWEST transfer packet, not an older withdrawn one', async () => {
    const c = newCall();
    replies.sage_handoff = [
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 97 } } },
      { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: 'Encinitas OCS', callbackId: 98 } } },
    ];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'encinitas question' });
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed).toHaveLength(1);
    const text = JSON.stringify(filed);
    expect(text).toMatch(/encinitas question/);
    expect(text).not.toMatch(/oceanside question/);
  });

  it('two urgent hand-offs (one routed by the service alone) page on-call only once', async () => {
    const page = vi.fn(async () => {});
    const c = newCall(page);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: urgentRecorded } }, { body: { tool: 'sage_handoff', result: urgentRecorded } }];
    await c.run('sage_handoff', URGENT);
    await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
    expect(page).toHaveBeenCalledTimes(1);
    c.end();
  });

  it('a failed page can be retried by the next urgent hand-off', async () => {
    const page = vi.fn().mockRejectedValueOnce(new Error('handoff_failed:FAILED')).mockResolvedValue(undefined);
    const c = newCall(page);
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: urgentRecorded } }, { body: { tool: 'sage_handoff', result: urgentRecorded } }];
    await c.run('sage_handoff', URGENT);
    await c.run('sage_handoff', URGENT);
    expect(page).toHaveBeenCalledTimes(2);
    c.end();
  });

  it('Option B: a withdrawn transfer is ticketed by the end-of-call sweep for its own office, not the generic default', async () => {
    const c = newCall();
    const oceanside = { ...recordedTransfer, queueTeam: 'Oceanside OCS', callbackId: 94 };
    replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: oceanside } }];
    await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'wants an Oceanside appointment sooner' });
    const refused = await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'patient_requested_human', schedulableHere: 'yes' });
    expect(refused.result.error).toBe('offer_first');
    expect(await ticketCalls(c.callId)).toHaveLength(0);
    c.end();
    await sweepAzulUnresolvedCall(c.callId);
    const filed = await ticketCalls(c.callId);
    expect(filed.length).toBeGreaterThan(0);
    const text = JSON.stringify(filed);
    expect(text).toMatch(/Oceanside/);
    expect(text).toMatch(/wants an Oceanside appointment sooner/);
    expect(text).not.toMatch(/unresolved_call_end/);
  });

  describe('round 11: one pending filing per ticket key; the office comes from the routing answer', () => {
    const keyOf = (f: unknown[]) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey;
    const { locationName: _drop, ...NO_OFFICE } = HANDOFF_ARGS;

    it('two failed posts under one call-back key leave one pending entry: the sweep files that key once, with its first payload', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 301 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 301 } } },
      ];
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback wording' });
      await new Promise((r) => setTimeout(r, 300));
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'retry callback wording' });
      await new Promise((r) => setTimeout(r, 300));
      const before = (await ticketCalls(c.callId)).length;
      expect(before).toBe(2);
      const key = keyOf((await ticketCalls(c.callId))[0]);
      c.end();
      for (let i = 0; i < 3; i++) {
        vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
      }
      await sweepAzulUnresolvedCall(c.callId);
      const swept = (await ticketCalls(c.callId)).slice(before);
      // One entry: one bounded retry run (3 attempts), never a 4th post for a duplicate.
      expect(swept.map(keyOf)).toEqual(Array(3).fill(key));
      for (const f of swept) {
        expect(JSON.stringify(f)).toMatch(/first callback wording/);
        expect(JSON.stringify(f)).not.toMatch(/retry callback wording/);
      }
      expect(errors.mock.calls.filter((a) => String(a[0]).includes('SWEEP_TICKET_UNFILED'))).toHaveLength(1);
      errors.mockRestore();
    });

    it('a success under the key settles its pending entry: the sweep files nothing more under it', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 302 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 302 } } },
      ];
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first callback wording' });
      await new Promise((r) => setTimeout(r, 300));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'retry callback wording' });
      await new Promise((r) => setTimeout(r, 300));
      const before = (await ticketCalls(c.callId)).length;
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect((await ticketCalls(c.callId)).length).toBe(before);
    });

    it('with no office argument, the office comes from the answer\'s queueTeam: an Encinitas urgent ticket leaves the Oceanside obligation', async () => {
      const c = newCall();
      replies.sage_handoff = [urgentTransfer('Oceanside', 303), { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 304 } } }];
      await c.run('sage_handoff', { ...NO_OFFICE, handoffReason: 'urgent_symptom', reasonForCall: 'oceanside urgent' });
      await c.run('sage_handoff', { ...URGENT, locationName: 'Encinitas', reasonForCall: 'encinitas urgent callback' });
      await new Promise((r) => setTimeout(r, 300));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const text = JSON.stringify(await ticketCalls(c.callId));
      expect(text).toMatch(/encinitas urgent callback/);
      expect(text).toMatch(/oceanside urgent/);
    });

    it('the answer\'s locationName wins over a different request argument', async () => {
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: undefined, locationName: 'Oceanside', callbackId: 305 } } },
        { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 306 } } },
      ];
      // The request says Encinitas, but the service routed it to Oceanside.
      await c.run('sage_handoff', URGENT_AT('Encinitas', 'routed to oceanside urgent'));
      await c.run('sage_handoff', { ...URGENT, locationName: 'Encinitas', reasonForCall: 'encinitas urgent callback' });
      await new Promise((r) => setTimeout(r, 300));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const text = JSON.stringify(await ticketCalls(c.callId));
      expect(text).toMatch(/encinitas urgent callback/);
      expect(text).toMatch(/routed to oceanside urgent/);
    });

    it('round 16: an unknown-office urgent obligation is not settled by a named office\'s urgent ticket (positive match only)', async () => {
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, queueTeam: undefined, callbackId: 307 } } },
        { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 308 } } },
      ];
      await c.run('sage_handoff', { ...NO_OFFICE, handoffReason: 'urgent_symptom', reasonForCall: 'unknown office urgent' });
      await c.run('sage_handoff', { ...URGENT, locationName: 'Encinitas', reasonForCall: 'encinitas urgent callback' });
      await new Promise((r) => setTimeout(r, 300));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const text = JSON.stringify(await ticketCalls(c.callId));
      expect(text).toMatch(/encinitas urgent callback/);
      expect(text).toMatch(/unknown office urgent/);
    });
  });

  describe('round 11b: the ticket\'s own urgency; a connected transfer on an empty timeline', () => {
    it('a routine hand-off whose words make the ticket urgent keeps its pending filing after a routine transfer connects', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const [origLoc, origExp] = [loc.getMockImplementation(), exp.getMockImplementation()];
      const fail = async () => ({ ok: false, status: 503, text: 'x' }) as never;
      loc.mockImplementation(fail);
      exp.mockImplementation(fail);
      try {
        const c = newCall();
        replies.sage_handoff = [
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 403 } } },
          { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 404 } } },
        ];
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'sudden vision loss in the right eye' });
        await new Promise((r) => setTimeout(r, 300));
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine transfer question' });
        expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
        const before = (await ticketCalls(c.callId)).length;
        c.end();
        await sweepAzulUnresolvedCall(c.callId);
        const swept = (await ticketCalls(c.callId)).slice(before);
        expect(JSON.stringify(swept)).toMatch(/sudden vision loss in the right eye/);
      } finally {
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
      }
    });

    it('a routine call-back post that fails after a transfer connected is not filed by an empty-timeline sweep', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { getAzulTimeline } = await import('../services/toolTimeline');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      let release: ((v: unknown) => void) | undefined;
      loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 405 } } },
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 406 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine callback question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine transfer question' });
      expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
      release({ ok: false, status: 0, text: 'timeout' });
      await new Promise((r) => setTimeout(r, 300));
      const before = (await ticketCalls(c.callId)).length;
      getAzulTimeline(c.callId)?.splice(0);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect((await ticketCalls(c.callId)).length).toBe(before);
    });
  });

  describe('round 11c: a connected empty-timeline call; the symptom route survives teardown', () => {
    it('an empty-timeline call whose live transfer connected gets no generic "nothing was done" ticket', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { getAzulTimeline } = await import('../services/toolTimeline');
      const { callMetadataForDB } = await import('../services/callMetadataStore');
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 407 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine transfer question' });
      expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
      callMetadataForDB.set(c.callId, { twilioCallSid: 'CAconnected', startTime: new Date(Date.now() - 120_000) } as never);
      getAzulTimeline(c.callId)?.splice(0);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const all = [
        ...vi.mocked(ticketingApiClient.createLocationQueueTicket).mock.calls,
        ...vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls,
      ].filter((a) => JSON.stringify(a).includes(c.callId));
      expect(JSON.stringify(all)).not.toMatch(/took NO action|unresolved_call_end/);
      callMetadataForDB.delete(c.callId);
    });

    it('a pending filing made urgent by the caller\'s speech keeps the After Hours route on a retry after the speech is released', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const [origLoc, origExp] = [loc.getMockImplementation(), exp.getMockImplementation()];
      const fail = async () => ({ ok: false, status: 503, text: 'x' }) as never;
      try {
        const c = newCall();
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 408 } } }];
        loc.mockImplementation(fail);
        exp.mockImplementation(fail);
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'wants an earlier appointment' });
        await new Promise((r) => setTimeout(r, 300));
        const first = exp.mock.calls.filter((a) => JSON.stringify(a).includes(c.callId)).length;
        expect(first).toBeGreaterThan(0);
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
        releaseCallerSpeech(c.callId);
        c.end();
        await sweepAzulUnresolvedCall(c.callId);
        const after = exp.mock.calls.filter((a) => JSON.stringify(a).includes(c.callId)).length;
        expect(after).toBeGreaterThan(first);
      } finally {
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
      }
    });
  });

  describe('round 11d: symptom routing is read before routing, kept for the rebook, and keyed', () => {
    const explicitFor = async (match: (key: string) => boolean) => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      return vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls.filter((a) => match(String((a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '')));
    };

    it('the caller\'s symptom words are read before routing is awaited: released speech still routes After Hours', async () => {
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const c = newCall();
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      const getRelease = deferFirstThen({ ...callbackRecorded, callbackId: 411 }, {});
      const p = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'wants an earlier appointment' });
      const release = await getRelease();
      releaseCallerSpeech(c.callId);
      release();
      await p;
      await new Promise((r) => setTimeout(r, 300));
      expect((await explicitFor((k) => k.includes('-' + c.callId + '-'))).length).toBeGreaterThan(0);
      c.end();
    });

    it('the rebook keeps the symptom route decided at its first filing on a retry after the speech is released', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const [origLoc, origExp] = [loc.getMockImplementation(), exp.getMockImplementation()];
      const fail = async () => ({ ok: false, status: 503, text: 'x' }) as never;
      try {
        const d = newCall();
        replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
        replies.sage_reschedule = [
          { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
          { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } },
        ];
        await d.run('get_patient_appointments', {});
        await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
        d.end();
        recordCallerSpeech(d.callId, 'I have sudden vision loss in my right eye');
        loc.mockImplementation(fail);
        exp.mockImplementation(fail);
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await sweepAzulUnresolvedCall(d.callId);
        const rebookKey = (k: string) => k === 'azul-rebook-' + d.callId + '-ah';
        const atSweep = (await explicitFor(rebookKey)).length;
        expect(atSweep).toBeGreaterThan(0);
        releaseCallerSpeech(d.callId);
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
        await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
        errors.mockRestore();
        warns.mockRestore();
        expect((await explicitFor(rebookKey)).length).toBeGreaterThan(atSweep);
      } finally {
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
      }
    });

    it('a call-back first urgent by method, then reporting urgent symptoms, gets an After Hours key of its own', async () => {
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 410 } } },
        { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 410 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'needs a call back today' });
      await new Promise((r) => setTimeout(r, 300));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'sudden vision loss in my right eye' });
      await new Promise((r) => setTimeout(r, 300));
      const keys = (await ticketCalls(c.callId)).map((f) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey);
      expect(keys).toContain('azul-handoff-' + c.callId + '-cb410-u-encinitas');
      expect(keys).toContain('azul-handoff-' + c.callId + '-cb410-u-encinitas-ah');
      const s = await explicitFor((k) => k === 'azul-handoff-' + c.callId + '-cb410-u-encinitas-ah');
      expect(JSON.stringify(s)).toMatch(/sudden vision loss in my right eye/);
      c.end();
    });
  });

  describe('round 11e: queued filings reassess; the rebook reads speech at detection; one office resolver', () => {
    const explicitFor = async (match: (key: string) => boolean) => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      return vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls.filter((a) => match(String((a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '')));
    };
    const locBodies = async (callId: string) => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      return vi.mocked(ticketingApiClient.createLocationQueueTicket).mock.calls
        .map((a) => (a[0] as { body: { idempotencyKey?: string; locationName?: string } }).body)
        .filter((b) => String(b.idempotencyKey ?? '').includes('-' + callId));
    };

    it('a queued filing whose caller reports urgent symptoms before its post routes After Hours', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      let release: ((v: unknown) => void) | undefined;
      loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 412 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 413 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first routine question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second routine question' });
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      expect((await explicitFor((k) => k.includes('-' + c.callId + '-cb413'))).length).toBeGreaterThan(0);
      releaseCallerSpeech(c.callId);
      c.end();
    });

    it('the rebook reads the caller\'s speech at detection: released before the sweep, it still routes After Hours', async () => {
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const d = newCall();
      recordCallerSpeech(d.callId, 'I have sudden vision loss in my right eye');
      replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
      replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
      await d.run('get_patient_appointments', {});
      await d.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
      releaseCallerSpeech(d.callId);
      d.end();
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await sweepAzulUnresolvedCall(d.callId);
      warns.mockRestore();
      expect((await explicitFor((k) => k === 'azul-rebook-' + d.callId + '-ah')).length).toBeGreaterThan(0);
    });

    it('a queueTeam with a team word ("Oceanside Front") files to Oceanside, the office settlement uses', async () => {
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, queueTeam: 'Oceanside Front', callbackId: 414 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'front desk question' });
      await new Promise((r) => setTimeout(r, 300));
      const bodies = await locBodies(c.callId);
      expect(bodies.length).toBeGreaterThan(0);
      for (const b of bodies) expect(b.locationName).toBe('Oceanside');
      c.end();
    });

    it('with no routing in the answer, the ticket files to the request\'s office, not the default', async () => {
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 415 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Redlands', reasonForCall: 'redlands question' });
      await new Promise((r) => setTimeout(r, 300));
      const bodies = await locBodies(c.callId);
      expect(bodies.length).toBeGreaterThan(0);
      for (const b of bodies) expect(b.locationName).toBe('Redlands');
      c.end();
    });
  });

  describe('round 11f: After Hours coverage; the symptom latch', () => {
    const explicitFor = async (match: (key: string) => boolean) => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      return vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls.filter((a) => match(String((a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '')));
    };

    it('a failed After Hours symptom ticket is not settled by a later urgent location-queue ticket for the same office', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 416 } } },
        { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 417 } } },
      ];
      vi.mocked(ticketingApiClient.createTicketExplicit).mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 300));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'needs a call back today' });
      await new Promise((r) => setTimeout(r, 300));
      const key = 'azul-handoff-' + c.callId + '-cb416-u-encinitas-ah';
      const before = (await explicitFor((k) => k === key)).length;
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect((await explicitFor((k) => k === key)).length).toBeGreaterThan(before);
    });

    it('symptoms the caller reports while routing is awaited are latched at teardown, before the speech is released', async () => {
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const c = newCall();
      const getRelease = deferFirstThen({ ...callbackRecorded, callbackId: 420 }, {});
      const p = c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'wants an earlier appointment' });
      const release = await getRelease();
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      c.end();
      releaseCallerSpeech(c.callId);
      release();
      await p;
      await new Promise((r) => setTimeout(r, 300));
      expect((await explicitFor((k) => k.includes('-' + c.callId + '-cb420'))).length).toBeGreaterThan(0);
    });

    it('a filing-time symptom upgrade persists: the sweep retries the failed post on the After Hours route after the speech is released', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const [origLoc, origExp] = [loc.getMockImplementation(), exp.getMockImplementation()];
      const fail = async () => ({ ok: false, status: 503, text: 'x' }) as never;
      let release: ((v: unknown) => void) | undefined;
      try {
        loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
        const c = newCall();
        replies.sage_handoff = [
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 418 } } },
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 419 } } },
        ];
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first routine question' });
        while (!release) await new Promise((r) => setTimeout(r, 5));
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second routine question' });
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        loc.mockImplementation(fail);
        exp.mockImplementation(fail);
        release({ ok: true, status: 200, text: '{}' });
        await new Promise((r) => setTimeout(r, 300));
        releaseCallerSpeech(c.callId);
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
        const mine = (k: string) => k.includes('-' + c.callId + '-cb419');
        const before = (await explicitFor(mine)).length;
        c.end();
        await sweepAzulUnresolvedCall(c.callId);
        expect((await explicitFor(mine)).length).toBeGreaterThan(before);
      } finally {
        loc.mockImplementation(origLoc!);
        exp.mockImplementation(origExp!);
      }
    });
  });

  describe('round 11g: After Hours duty survives a same-office replacement and a connected transfer', () => {
    const explicitFor = async (match: (key: string) => boolean) => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      return vi.mocked(ticketingApiClient.createTicketExplicit).mock.calls.filter((a) => match(String((a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '')));
    };

    it('an urgent_symptom transfer is not replaced by a later same-office transfer urgent only by method', async () => {
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 421 } } },
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 422 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'needs a call back today' });
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect(JSON.stringify(await explicitFor((k) => k.includes('-' + c.callId + '-cb421')))).toMatch(/sudden vision loss/);
    });

    it('a queued routine filing is not dropped by a connected transfer once the call is symptom-latched', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      let release: ((v: unknown) => void) | undefined;
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 423 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 424 } } },
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 425 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first routine question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second routine question' });
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine transfer question' });
      expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      c.end();
      releaseCallerSpeech(c.callId);
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      expect((await explicitFor((k) => k.includes('-' + c.callId + '-cb424'))).length).toBeGreaterThan(0);
    });

    it('a queued routine filing reads speech said while it waited before a connected transfer can drop it', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      let release: ((v: unknown) => void) | undefined;
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 426 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 427 } } },
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 428 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first routine question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second routine question' });
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine transfer question' });
      expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      expect((await explicitFor((k) => k.includes('-' + c.callId + '-cb427'))).length).toBeGreaterThan(0);
      releaseCallerSpeech(c.callId);
      c.end();
    });
  });

  describe('round 11h: settlement uses the route the filer actually took', () => {
    it('a location-queue post in flight when symptoms are latched does not settle a failed After Hours filing', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 430 } } },
        { body: { tool: 'sage_handoff', result: { ...urgentRecorded, callbackId: 431 } } },
      ];
      exp.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 300));
      let release: ((v: unknown) => void) | undefined;
      loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'needs a call back today' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      c.end();
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      releaseCallerSpeech(c.callId);
      const key = 'azul-handoff-' + c.callId + '-cb430-u-encinitas-ah';
      const mine = () => exp.mock.calls.filter((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey === key).length;
      const before = mine();
      await sweepAzulUnresolvedCall(c.callId);
      expect(mine()).toBeGreaterThan(before);
    });
  });

  describe('round 11i: a location fallback is not After Hours coverage', () => {
    it('a newer symptom ticket whose After Hours post failed but location fallback filed does not settle an older After Hours filing', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 432 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 433 } } },
      ];
      exp.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 300));
      exp.mockResolvedValueOnce({ ok: false, status: 422, text: 'name gate' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss again' });
      await new Promise((r) => setTimeout(r, 300));
      const key = 'azul-handoff-' + c.callId + '-cb432-u-encinitas-ah';
      const mine = () => exp.mock.calls.filter((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey === key).length;
      const before = mine();
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect(mine()).toBeGreaterThan(before);
    });
  });

  describe('round 12: the route is part of the key, decided at the last moment', () => {
    const keysOf = (calls: unknown[][], callId: string) =>
      calls.map((a) => String((a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '')).filter((k) => k.includes('-' + callId));

    it('After Hours and location-queue posts never share a key: a fallback and its retries can never be replayed as After Hours', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 440 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 441 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 441 } } },
      ];
      exp.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 300));
      exp.mockResolvedValueOnce({ ok: false, status: 422, text: 'name gate' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss again' });
      await new Promise((r) => setTimeout(r, 300));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss once more' });
      await new Promise((r) => setTimeout(r, 300));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const explicitKeys = new Set(keysOf(exp.mock.calls, c.callId));
      const locationKeys = new Set(keysOf(loc.mock.calls, c.callId));
      expect(explicitKeys.size).toBeGreaterThan(0);
      expect(locationKeys.size).toBeGreaterThan(0);
      for (const k of explicitKeys) {
        expect(k.endsWith('-ah')).toBe(true);
        expect(locationKeys.has(k)).toBe(false);
      }
      expect([...locationKeys].some((k) => k.endsWith('-cb441-u-encinitas-fb'))).toBe(true);
    });

    it('an After Hours upgrade at filing time takes its own -ah key and payload, never the earlier location ticket of the same call-back', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 443 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 443 } } },
      ];
      // The first post is held, so the second is queued as routine (key cb443)
      // and the caller's symptom words arrive before it posts.
      let release: ((v: unknown) => void) | undefined;
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first routine question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'second question' });
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      releaseCallerSpeech(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb443';
      const ah = exp.mock.calls.filter((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey === base + '-ah');
      expect(ah.length).toBeGreaterThan(0);
      expect(JSON.stringify(ah)).toMatch(/second question/);
      expect(keysOf(exp.mock.calls, c.callId)).not.toContain(base);
      c.end();
    });
  });

  describe('round 12b: pending filings are keyed by the routed key', () => {
    it('a location success under the same base key does not clear pending After Hours duty: the sweep retries -ah', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 450 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 450 } } },
      ];
      exp.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 300));
      // The same call-back, urgent by method only: location route, same base key.
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'needs a call back today' });
      await new Promise((r) => setTimeout(r, 300));
      const ah = 'azul-handoff-' + c.callId + '-cb450-u-encinitas-ah';
      const mine = () => exp.mock.calls.filter((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey === ah).length;
      const before = mine();
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect(mine()).toBeGreaterThan(before);
    });
  });

  describe('round 12c: a pending filing keeps its decided route', () => {
    it('a pending location filing is retried on the location route, never under the -ah key reserved for a newer symptom filing', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 460 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 460 } } },
      ];
      loc.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'needs a call back today' });
      await new Promise((r) => setTimeout(r, 300));
      exp.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 300));
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      c.end();
      releaseCallerSpeech(c.callId);
      const ah = 'azul-handoff-' + c.callId + '-cb460-u-encinitas-ah';
      const before = exp.mock.calls.length;
      await sweepAzulUnresolvedCall(c.callId);
      const swept = exp.mock.calls.slice(before).filter((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey === ah);
      expect(swept.length).toBeGreaterThan(0);
      for (const f of swept) {
        expect(JSON.stringify(f)).toMatch(/sudden vision loss/);
        expect(JSON.stringify(f)).not.toMatch(/needs a call back today/);
      }
    });
  });

  describe('round 13: symptoms reported during a routine post in flight', () => {
    it('a routine ticket that succeeds after the caller reported urgent symptoms leaves After Hours duty for the sweep', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      let release: ((v: unknown) => void) | undefined;
      vi.mocked(ticketingApiClient.createLocationQueueTicket).mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 470 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      releaseCallerSpeech(c.callId);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const ah = 'azul-handoff-' + c.callId + '-cb470-ah';
      expect(exp.mock.calls.filter((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey === ah).length).toBeGreaterThan(0);
    });
  });

  describe('round 14: a rejected After Hours route sticks across hand-off retries and the sweep', () => {
    it('never posts After Hours again after a definitive rejection; every retry is the original -fb fallback', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValueOnce({ ok: false, status: 422, text: 'refused' } as never);
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      // The fallback saves remotely but times out locally on every hand-off attempt.
      loc.mockResolvedValue({ ok: false, status: 0, text: 'timeout' } as never);
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 480 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 300));
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb480';
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const ahKeys = exp.mock.calls.map(key).filter((k) => k?.startsWith(base));
      const locKeys = loc.mock.calls.map(key).filter((k) => k?.startsWith(base));
      expect(ahKeys).toHaveLength(1);
      expect(ahKeys[0]).toMatch(/-ah$/);
      const routed = ahKeys[0]!.replace(/-ah$/, '');
      expect(locKeys.length).toBeGreaterThan(1);
      expect(new Set(locKeys)).toEqual(new Set([routed + '-fb']));
      errors.mockRestore();
    });
  });

  describe('round 14b: a hand-off retry under a rejected key keeps the After Hours route', () => {
    it('an urgent-by-method retry without symptom words posts only the original -fb fallback with the symptom payload', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValueOnce({ ok: false, status: 422, text: 'refused' } as never);
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      loc.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 481 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 481 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 200));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'wants an earlier appointment' });
      await new Promise((r) => setTimeout(r, 200));
      const base = 'azul-handoff-' + c.callId + '-cb481';
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const ahKeys = exp.mock.calls.map(key).filter((k) => k?.startsWith(base));
      expect(ahKeys).toHaveLength(1);
      const routed = ahKeys[0]!.replace(/-ah$/, '');
      const locCalls = loc.mock.calls.filter((a) => key(a)?.startsWith(base));
      expect(locCalls.map(key)).toEqual([routed + '-fb', routed + '-fb']);
      expect(JSON.stringify(locCalls[1])).toMatch(/sudden vision loss/);
      errors.mockRestore();
    });
  });

  describe('round 14c: a rejection seen on one sweep attempt holds for the next', () => {
    it('a latch cleared between attempts does not send the retry back to After Hours', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      // Hand-off path: an ambiguous After Hours failure leaves the -ah filing pending.
      exp.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 482 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 200));
      // Sweep attempt 1: rejected, and the fallback saves but times out while the latch expires.
      exp.mockResolvedValueOnce({ ok: false, status: 422, text: 'refused' } as never);
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      loc.mockImplementationOnce(async () => {
        azulSweepInternals.forgetSweptCall(c.callId);
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb482';
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const ahKeys = exp.mock.calls.map(key).filter((k) => k?.startsWith(base));
      expect(ahKeys).toHaveLength(2);
      const routed = ahKeys[0]!.replace(/-ah$/, '');
      expect(new Set(loc.mock.calls.map(key).filter((k) => k?.startsWith(base)))).toEqual(new Set([routed + '-fb']));
      errors.mockRestore();
    });
  });

  describe('round 14d: a speech-upgraded sweep filing keeps its rejected route across attempts', () => {
    it('after a 422 and a latch expiry, the next attempt posts the -fb fallback, not the base key', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 483 } } }];
      await c.run('sage_handoff', HANDOFF_ARGS);
      // The transfer is promised but never connects; the caller then reports a symptom.
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      exp.mockResolvedValueOnce({ ok: false, status: 422, text: 'refused' } as never);
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      loc.mockImplementationOnce(async () => {
        azulSweepInternals.forgetSweptCall(c.callId);
        releaseCallerSpeech(c.callId);
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const prefix = 'azul-handoff-' + c.callId;
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const ahKeys = exp.mock.calls.map(key).filter((k) => k?.startsWith(prefix));
      expect(ahKeys).toHaveLength(1);
      const routed = ahKeys[0]!.replace(/-ah$/, '');
      const locKeys = loc.mock.calls.map(key).filter((k) => k?.startsWith(prefix));
      expect(locKeys.length).toBeGreaterThan(1);
      expect(new Set(locKeys)).toEqual(new Set([routed + '-fb']));
      errors.mockRestore();
    });
  });

  describe('round 14e: a sweep retry keeps its first route; a later symptom escalates separately', () => {
    it('a location post lost in flight is retried under the same location key, and the new symptom files its own After Hours ticket', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 484 } } }];
      await c.run('sage_handoff', HANDOFF_ARGS);
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      // The first location post saves but its response is lost; the caller's
      // symptom is latched during the backoff.
      loc.mockImplementationOnce(async () => {
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const prefix = 'azul-handoff-' + c.callId;
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const locKeys = loc.mock.calls.map(key).filter((k) => k?.startsWith(prefix));
      expect(locKeys.length).toBeGreaterThan(1);
      expect(new Set(locKeys).size).toBe(1);
      expect(locKeys[0]).not.toMatch(/-(ah|fb)$/);
      const ahKeys = exp.mock.calls.map(key).filter((k) => k?.startsWith(prefix));
      expect(ahKeys).toEqual([locKeys[0] + '-ah']);
      errors.mockRestore();
    });
  });

  describe('round 14f: a symptom heard during a rebook retry escalates separately', () => {
    it('the rebook retries under its own location key and the new symptom files azul-rebook-<callId>-ah', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      loc.mockImplementationOnce(async () => {
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
      replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
      await c.run('get_patient_appointments', {});
      await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const rebook = 'azul-rebook-' + c.callId;
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const locKeys = loc.mock.calls.map(key).filter((k) => k?.startsWith(rebook));
      expect(locKeys.length).toBeGreaterThan(1);
      expect(new Set(locKeys)).toEqual(new Set([rebook]));
      expect(exp.mock.calls.map(key).filter((k) => k?.startsWith(rebook))).toEqual([rebook + '-ah']);
      errors.mockRestore();
    });
  });

  describe('round 14g: an escalation posts the After Hours key\'s reserved payload', () => {
    it('a symptom hand-off\'s reserved -ah payload is the one the escalation posts, not the location filing\'s', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 485 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 485 } } },
      ];
      loc.mockResolvedValueOnce({ ok: false, status: 503, text: 'unavailable' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'routine billing question' });
      await new Promise((r) => setTimeout(r, 200));
      exp.mockResolvedValueOnce({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 200));
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      loc.mockImplementationOnce(async () => {
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const prefix = 'azul-handoff-' + c.callId;
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const ah = exp.mock.calls.filter((a) => key(a)?.startsWith(prefix) && key(a)!.endsWith('-ah'));
      expect(ah.length).toBeGreaterThan(1);
      for (const a of ah) {
        expect(JSON.stringify(a)).toMatch(/sudden vision loss/);
        expect(JSON.stringify(a)).not.toMatch(/routine billing question/);
      }
      errors.mockRestore();
    });
  });

  describe('round 14h: escalation coverage and failure', () => {
    it('a rebook whose location ticket filed still gets its After Hours ticket attempted at sweep end', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: false, status: 0, text: 'timeout' } as never);
      const c = newCall();
      loc.mockImplementationOnce(async () => {
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
      replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
      await c.run('get_patient_appointments', {});
      await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const rebook = 'azul-rebook-' + c.callId;
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      expect(loc.mock.calls.map(key)).toContain(rebook);
      expect(exp.mock.calls.map(key)).toContain(rebook + '-ah');
      errors.mockRestore();
    });

    it('an escalation that replays an older reserved -ah payload settles only what that payload covered', async () => {
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 486 } } },
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 487 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 486 } } },
      ];
      // seq 1: a symptom hand-off whose After Hours post is ambiguous (reserved, pending).
      exp.mockResolvedValue({ ok: false, status: 0, text: 'timeout' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, handoffReason: 'urgent_symptom', reasonForCall: 'sudden vision loss' });
      await new Promise((r) => setTimeout(r, 200));
      // seq 2: a transfer promised to another office, never connected.
      await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
      // seq 3: an urgent-by-method location filing on seq 1's call-back fails.
      loc.mockResolvedValueOnce({ ok: false, status: 503, text: 'unavailable' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, method: 'urgent_escalation', reasonForCall: 'routine billing question' });
      await new Promise((r) => setTimeout(r, 200));
      // Sweep: seq 1's After Hours retries keep failing; then seq 3's location
      // retries fail too while the caller's symptom latches, and its
      // escalation replays seq 1's reserved -ah payload successfully.
      let locFirst = true;
      loc.mockImplementation(async (...a: unknown[]) => {
        if (locFirst && String(key(a)).includes('-cb486')) {
          locFirst = false;
          recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        }
        return (String(key(a)).includes('-cb486') ? { ok: false, status: 503, text: 'unavailable' } : { ok: true, status: 200, text: '{}' }) as never;
      });
      let ahCalls = 0;
      exp.mockImplementation(async () => (++ahCalls > 3 ? { ok: true, status: 200, text: '{}' } : { ok: false, status: 0, text: 'timeout' }) as never);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      // seq 2's own ticket still filed: the replayed seq-1 ticket does not cover it.
      expect([...loc.mock.calls, ...exp.mock.calls].map(key).some((k) => String(k).includes('-cb487'))).toBe(true);
      errors.mockRestore();
    });
  });

  describe('round 14i: both failures are reported', () => {
    it('a routine filing that exhausts its retries and a failed escalation each log SWEEP_TICKET_UNFILED', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: false, status: 0, text: 'timeout' } as never);
      const c = newCall();
      loc.mockImplementationOnce(async () => {
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: false, status: 0, text: 'timeout' } as never);
      replies.get_patient_appointments = [{ body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } }];
      replies.sage_reschedule = [{ body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } }];
      await c.run('get_patient_appointments', {});
      await c.run('sage_reschedule', { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' });
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const rebook = 'azul-rebook-' + c.callId;
      const unfiled = errors.mock.calls
        .map((a) => a.map(String).join(' '))
        .filter((l) => l.includes('SWEEP_TICKET_UNFILED'))
        .map((l) => JSON.parse(l.slice(l.indexOf('{'))).ticketKey);
      // Logged under the base key for each route: the location filing and its escalation.
      expect(unfiled.filter((k) => k === rebook).length).toBeGreaterThanOrEqual(2);
      errors.mockRestore();
    });
  });

  describe('round 15: the After Hours invariant at sweep end, whenever the symptom was heard', () => {
    const setup = async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const sc = await import('../services/symptomCorroboration');
      return { exp: vi.mocked(ticketingApiClient.createTicketExplicit), loc: vi.mocked(ticketingApiClient.createLocationQueueTicket), ...sc };
    };
    const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;

    it('heard BEFORE the sweep retries a failed routine filing: its office still gets an -ah ticket', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      loc.mockResolvedValueOnce({ ok: false, status: 503, text: 'unavailable' } as never);
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 490 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      await new Promise((r) => setTimeout(r, 200));
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb490';
      const locKeys = loc.mock.calls.map(key).filter((k) => k?.startsWith(base));
      expect(new Set(locKeys)).toEqual(new Set([base]));
      expect(exp.mock.calls.map(key).filter((k) => k?.startsWith(base))).toEqual([base + '-ah']);
      expect(JSON.stringify(exp.mock.calls)).toMatch(/routine question/);
      errors.mockRestore();
    });

    it('heard DURING the retry: the retry keeps its location key and the office gets an -ah ticket', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      loc.mockResolvedValueOnce({ ok: false, status: 503, text: 'unavailable' } as never);
      loc.mockImplementationOnce(async () => {
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        return { ok: false, status: 0, text: 'timeout' } as never;
      });
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 491 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      await new Promise((r) => setTimeout(r, 200));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb491';
      const locKeys = loc.mock.calls.map(key).filter((k) => k?.startsWith(base));
      expect(locKeys.length).toBeGreaterThan(2);
      expect(new Set(locKeys)).toEqual(new Set([base]));
      expect(exp.mock.calls.map(key).filter((k) => k?.startsWith(base))).toEqual([base + '-ah']);
      errors.mockRestore();
    });

    it('an office whose -ah post had an ambiguous outcome is re-posted under that key, never a second -ah key', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: false, status: 0, text: 'timeout' } as never);
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 601 } } },
        { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 602 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      await new Promise((r) => setTimeout(r, 200));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const ah = exp.mock.calls.map(key).filter((k) => k?.startsWith('azul-handoff-' + c.callId + '-') && k.endsWith('-ah'));
      expect(ah.length).toBeGreaterThan(0);
      expect(ah.every((k) => String(k).includes('-cb602'))).toBe(true);
      errors.mockRestore();
    });

    it('a shared call-back key reserved -ah for another office: this office gets its own distinct -ah key', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 700, locationName: 'Encinitas' } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 700, locationName: 'Oceanside' } } },
      ];
      // Encinitas's routine post is in flight while Oceanside's (same routine
      // call-back key) waits behind it; the symptom arrives before Oceanside posts.
      let release: ((v: unknown) => void) | undefined;
      loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'encinitas question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb700';
      const ah = exp.mock.calls.filter((a) => key(a)?.startsWith(base) && key(a)!.endsWith('-ah'));
      const oceanside = ah.find((a) => JSON.stringify(a).includes('oceanside question'));
      expect(key(oceanside!)).toBe(base + '-ah');
      const keys = new Set(ah.map(key));
      expect(keys.size).toBe(2);
      const encinitas = ah.find((a) => JSON.stringify(a).includes('encinitas question'));
      expect(encinitas).toBeDefined();
      expect(key(encinitas!)).not.toBe(base + '-ah');
      errors.mockRestore();
    });

    for (const [label, oceansideAh] of [
      ['rejected (422) and filed through its -fb fallback', 'reject'],
      ['saved but timed out, then replayed by a retry carrying the other office payload', 'timeout'],
    ] as const) {
      it('another office shared-key -ah ' + label + ': this office still gets its own -ah ticket', async () => {
        const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        exp.mockResolvedValueOnce((oceansideAh === 'reject' ? { ok: false, status: 422, text: 'refused' } : { ok: false, status: 0, text: 'timeout' }) as never);
        exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
        loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
        const c = newCall();
        replies.sage_handoff = [
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 710, locationName: 'Encinitas' } } },
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 710, locationName: 'Oceanside' } } },
        ];
        let release: ((v: unknown) => void) | undefined;
        loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'encinitas question' });
        while (!release) await new Promise((r) => setTimeout(r, 5));
        await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        release({ ok: true, status: 200, text: '{}' });
        await new Promise((r) => setTimeout(r, 300));
        c.end();
        await sweepAzulUnresolvedCall(c.callId);
        releaseCallerSpeech(c.callId);
        const base = 'azul-handoff-' + c.callId + '-cb710';
        const own = exp.mock.calls.filter((a) => key(a)?.startsWith(base) && key(a)!.endsWith('-ah') && key(a) !== base + '-ah');
        expect(own.length).toBeGreaterThan(0);
        expect(JSON.stringify(own)).toMatch(/encinitas question/);
        errors.mockRestore();
      });
    }

    it('a second office reusing the first office\'s reserved payload is still registered and gets its own -ah ticket', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 720, locationName: 'Encinitas' } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 720, locationName: 'Oceanside' } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'encinitas question' });
      await new Promise((r) => setTimeout(r, 200));
      await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
      await new Promise((r) => setTimeout(r, 200));
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb720';
      const ah = exp.mock.calls.filter((a) => key(a)?.startsWith(base) && key(a)!.endsWith('-ah'));
      expect(new Set(ah.map(key)).size).toBe(2);
      expect(JSON.stringify(ah)).toMatch(/oceanside question/);
      errors.mockRestore();
    });

    it('speech released by another teardown path before the sweep still leaves the symptom latched', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      let release: ((v: unknown) => void) | undefined;
      loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 730 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      // The telemetry flush releases the speech while the routine post is in flight.
      releaseCallerSpeech(c.callId);
      release({ ok: true, status: 200, text: '{}' });
      await new Promise((r) => setTimeout(r, 300));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect(exp.mock.calls.map(key)).toContain('azul-handoff-' + c.callId + '-cb730-ah');
      errors.mockRestore();
    });

    it('the ten-minute cleanup never fires mid-sweep: a long sweep keeps the latch for its final check', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      try {
        exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
        loc.mockResolvedValueOnce({ ok: false, status: 503, text: 'unavailable' } as never);
        const c = newCall();
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 701 } } }];
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
        await new Promise((r) => setTimeout(r, 200));
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        let release: (() => void) | undefined;
        let entered = false;
        loc.mockImplementationOnce(() => new Promise((r) => {
          entered = true;
          release = () => r({ ok: true, status: 200, text: '{}' });
          // The speech is gone; only the latch remembers the symptom.
          releaseCallerSpeech(c.callId);
        }) as never);
        loc.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
        c.end();
        const sweep = sweepAzulUnresolvedCall(c.callId);
        while (!entered) await new Promise((r) => setTimeout(r, 5));
        vi.advanceTimersByTime(11 * 60_000);
        release?.();
        await sweep;
        const base = 'azul-handoff-' + c.callId + '-cb701';
        expect(exp.mock.calls.map(key)).toContain(base + '-ah');
      } finally {
        vi.useRealTimers();
        errors.mockRestore();
      }
    });

    it('heard AFTER the retry (during a later filing for another office): each office gets its own -ah ticket', async () => {
      const { exp, loc, recordCallerSpeech, releaseCallerSpeech } = await setup();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 492 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 493, locationName: 'Oceanside' } } },
      ];
      loc.mockResolvedValue({ ok: false, status: 503, text: 'unavailable' } as never);
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
      await new Promise((r) => setTimeout(r, 200));
      // Sweep: the Encinitas retry succeeds first; the symptom is heard only
      // during the later Oceanside retry.
      loc.mockImplementation(async (...a: unknown[]) => {
        if (String(key(a)).includes('-cb493')) recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        return { ok: true, status: 200, text: '{}' } as never;
      });
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const ah = exp.mock.calls.map(key).filter((k) => k?.endsWith('-ah'));
      expect(ah).toContain('azul-handoff-' + c.callId + '-cb492-ah');
      expect(ah.some((k) => String(k).includes('-cb493'))).toBe(true);
      errors.mockRestore();
    });
  });

  describe('round 16: a connected transfer never hides a later or earlier symptom from the sweep', () => {
    for (const when of ['after', 'before'] as const) {
      it('a symptom heard ' + when + ' a routine transfer connects still gets an After Hours ticket', async () => {
        const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
        const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
        const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
        const c = newCall();
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 740 } } }];
        await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        const { markAzulTransferAccepted } = await import('./azulSchedulingAgent');
        if (when === 'before') recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
        markAzulTransferAccepted(c.callId);
        if (when === 'after') recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        c.end();
        await sweepAzulUnresolvedCall(c.callId);
        releaseCallerSpeech(c.callId);
        const ah = exp.mock.calls.map((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey)
          .filter((k) => k?.startsWith('azul-handoff-' + c.callId + '-') && k.endsWith('-ah'));
        expect(ah.length).toBeGreaterThan(0);
        errors.mockRestore();
      });
    }
  });

  describe('round 16b: the After Hours ledger holds no payload after the sweep', () => {
    it('payloads are released at sweep end, and a late filing after the sweep adds none', async () => {
      const c = newCall();
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 750 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 751 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'first question' });
      await new Promise((r) => setTimeout(r, 200));
      expect(azulSweepInternals.afterHoursPayloadsHeld(c.callId)).toBe(true);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      expect(azulSweepInternals.afterHoursPayloadsHeld(c.callId)).toBe(false);
      // A hand-off answered after the sweep files late; it must not refill the ledger.
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late question' });
      await new Promise((r) => setTimeout(r, 200));
      expect(azulSweepInternals.afterHoursPayloadsHeld(c.callId)).toBe(false);
    });
  });

  describe('round 17: SWEEP_TICKET_UNFILED waits for the After Hours reconciliation', () => {
    const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
    const unfiledLines = (errors: { mock: { calls: unknown[][] } }, callId: string) => errors.mock.calls
      .map((a) => a.map(String).join(' '))
      .filter((l) => l.includes('SWEEP_TICKET_UNFILED') && l.includes(callId))
      .map((l) => JSON.parse(l.slice(l.indexOf('{'))) as { ticketKey: string; routedKey: string });

    it('a key the reconciliation replays successfully is not reported unfiled', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const c = newCall();
      const base = 'azul-handoff-' + c.callId + '-cb760-u-encinitas';
      let sweeping = false;
      let inSweep = 0;
      exp.mockImplementation(async (a: unknown) => {
        const k = String((a as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
        // Every attempt fails until the sweep's own retries (3) have run out:
        // only the reconciliation's replay succeeds.
        if (k.startsWith(base) && (!sweeping || ++inSweep <= 3)) return { ok: false, status: 0, text: 'timeout' } as never;
        return { ok: true, status: 200, text: '{}' } as never;
      });
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 760 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      await new Promise((r) => setTimeout(r, 200));
      c.end();
      sweeping = true;
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      // The reconciliation did replay the -ah key, and it filed.
      expect(inSweep).toBeGreaterThan(3);
      expect(exp.mock.calls.map(key).filter((k) => k === base + '-ah').length).toBeGreaterThan(3);
      expect(unfiledLines(errors, c.callId)).toEqual([]);
      errors.mockRestore();
    });

    it('a key still unfiled after the reconciliation is reported once', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: false, status: 0, text: 'timeout' } as never);
      const c = newCall();
      const base = 'azul-handoff-' + c.callId + '-cb761-u-encinitas';
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 761 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      await new Promise((r) => setTimeout(r, 200));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      releaseCallerSpeech(c.callId);
      const lines = unfiledLines(errors, c.callId).filter((l) => l.ticketKey === base);
      expect(lines.map((l) => l.routedKey)).toEqual([base + '-ah']);
      errors.mockRestore();
    });
  });

  describe('round 17b: a connected transfer keeps an obligation that still needs After Hours', () => {
    it('a transfer whose hand-off reports a symptom (corroborated, never latched from speech) is still filed After Hours after it connects', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 770 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'I have sudden vision loss in my right eye' });
      const { markAzulTransferAccepted } = await import('./azulSchedulingAgent');
      expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
      markAzulTransferAccepted(c.callId);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const ah = exp.mock.calls.map((a) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey)
        .filter((k) => k?.includes(c.callId) && k.endsWith('-ah'));
      expect(ah.length).toBeGreaterThan(0);
      errors.mockRestore();
    });
  });

  describe('round 17c: a late hand-off never replays another office\'s After Hours ticket', () => {
    it('a hand-off answered after the sweep whose -ah key another office owns posts under its own key', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      exp.mockResolvedValue({ ok: true, status: 200, text: '{}' } as never);
      const c = newCall();
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      replies.sage_handoff = [
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, queueTeam: 'Encinitas OCS', callbackId: 780 } } },
        { body: { tool: 'sage_handoff', result: { ...callbackRecorded, queueTeam: 'Oceanside OCS', callbackId: 780 } } },
      ];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'encinitas question' });
      await new Promise((r) => setTimeout(r, 200));
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      // Its -ah key is already another office's (a shared call-back key: the
      // ledger's owner record outlives the sweep for exactly this).
      const shared = 'azul-handoff-' + c.callId + '-cb780-u-oceanside';
      azulSweepInternals.claimAfterHoursKey(c.callId, shared, 'Encinitas');
      // Answered after the sweep, for another office, under the same call-back id.
      await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
      await new Promise((r) => setTimeout(r, 200));
      releaseCallerSpeech(c.callId);
      const posts = exp.mock.calls
        .map((a) => a[0] as { body?: { idempotencyKey?: string } })
        .filter((b) => String(b?.body?.idempotencyKey ?? '').includes(c.callId));
      const oceanside = posts.filter((b) => JSON.stringify(b).includes('oceanside question'));
      expect(oceanside.length).toBeGreaterThan(0);
      const encinitasKeys = new Set(posts.filter((b) => JSON.stringify(b).includes('encinitas question')).map((b) => b.body?.idempotencyKey));
      // Never the Encinitas ticket's key: that would replay it and page no one in Oceanside.
      for (const b of oceanside) {
        expect(encinitasKeys.has(b.body?.idempotencyKey)).toBe(false);
        expect(b.body?.idempotencyKey).not.toBe(shared + '-ah');
      }
      errors.mockRestore();
    });
  });

  describe('round 13b: symptoms reported during a routine post that fails', () => {
    it('a failed routine post leaves After Hours duty for the sweep', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      let release: ((v: unknown) => void) | undefined;
      loc.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
      const c = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 471 } } }];
      await c.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
      while (!release) await new Promise((r) => setTimeout(r, 5));
      recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
      release({ ok: false, status: 0, text: 'timeout' });
      await new Promise((r) => setTimeout(r, 300));
      releaseCallerSpeech(c.callId);
      c.end();
      await sweepAzulUnresolvedCall(c.callId);
      const base = 'azul-handoff-' + c.callId + '-cb471';
      const key = (a: unknown[]) => (a[0] as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey;
      expect(exp.mock.calls.filter((a) => key(a) === base + '-ah').length).toBeGreaterThan(0);
      // The After Hours ticket carries the same payload and covers the routine retry.
      expect(JSON.stringify(exp.mock.calls.filter((a) => key(a) === base + '-ah'))).toMatch(/routine question/);
    });
  });

  describe('round 18: call-state lifetimes follow tracked work', () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const PARTIAL = { body: { tool: 'sage_reschedule', result: { reschedule_status: 'cancelled_not_rebooked' } } };
    const APPOINTMENTS = { body: { tool: 'get_patient_appointments', result: { appointments: [{ number: 1 }] } } };
    const RESCHEDULE_ARGS = { appointmentOrdinal: 1, optionNumber: 1, confirmedTimeSpoken: '11:00' };
    const keyOf = (f: unknown[]) => (f[0] as { body: { idempotencyKey: string } }).body.idempotencyKey;
    const unfiledKeys = (errors: { mock: { calls: unknown[][] } }, callId: string) => errors.mock.calls
      .map((a) => a.map(String).join(' '))
      .filter((l) => l.includes('SWEEP_TICKET_UNFILED') && l.includes(callId))
      .map((l) => (JSON.parse(l.slice(l.indexOf('{'))) as { ticketKey: string }).ticketKey);

    it('a connected transfer stays accepted while a sweep filing outlasts the idle window, and is dropped once the work is done', async () => {
      azulSweepTiming.idleMemoryMs = 30;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { hasAzulTransferAccepted } = await import('./azulSchedulingAgent');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.sage_handoff = [
          { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 800 } } },
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 801 } } },
        ];
        replies.get_patient_appointments = [APPOINTMENTS];
        replies.sage_reschedule = [PARTIAL];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        expect((await d.run('transfer_to_office', {})).transferred).toBe(true);
        await d.run('get_patient_appointments', {});
        await d.run('sage_reschedule', RESCHEDULE_ARGS);
        // The sweep's rebook filing is slow: it outlasts the idle window.
        let release: (() => void) | undefined;
        loc.mockImplementationOnce(() => new Promise((r) => { release = () => r({ ok: true, status: 200, text: '{}' }); }) as never);
        d.end();
        const sweep = sweepAzulUnresolvedCall(d.callId);
        while (!release) await new Promise((r) => setImmediate(r));
        await sleep(100);
        expect(hasAzulTransferAccepted(d.callId)).toBe(true);
        // A routine hand-off for the connected office answered meanwhile is not owed.
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late routine question' });
        await sleep(100);
        expect(hasAzulTransferAccepted(d.callId)).toBe(true);
        release();
        await sweep;
        expect(hasAzulTransferAccepted(d.callId)).toBe(true);
        expect((await ticketCalls(d.callId)).map(keyOf).filter((k) => k.includes('-cb801'))).toEqual([]);
        // The work is done: the record goes one idle window later.
        await sleep(150);
        expect(hasAzulTransferAccepted(d.callId)).toBe(false);
      } finally {
        warns.mockRestore();
      }
    });

    it('an unregistered call whose sweep never starts still drops its acceptance record at the hard cap', async () => {
      azulSweepTiming.hardCapMs = 50;
      const { hasAzulTransferAccepted } = await import('./azulSchedulingAgent');
      const d = newCall();
      replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 802 } } }];
      await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
      expect((await d.run('transfer_to_office', {})).transferred).toBe(true);
      d.end();
      expect(hasAzulTransferAccepted(d.callId)).toBe(true);
      await sleep(150);
      expect(hasAzulTransferAccepted(d.callId)).toBe(false);
    });

    it('a partial reschedule in flight past the old ten-minute window still files its rebook ticket', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        azulSweepTiming.handoffWaitMs = 30;
        const d = newCall();
        const waitRelease = rescheduleInFlight();
        await d.run('get_patient_appointments', {});
        const running = d.run('sage_reschedule', RESCHEDULE_ARGS);
        const release = await waitRelease();
        d.end();
        await sweepAzulUnresolvedCall(d.callId);
        // Still in flight eleven minutes after the sweep stopped waiting.
        vi.advanceTimersByTime(11 * 60_000);
        release('cancelled_not_rebooked');
        await running;
        const rebook = (await ticketCalls(d.callId)).filter((f) => keyOf(f) === 'azul-rebook-' + d.callId);
        expect(rebook).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        warns.mockRestore();
      }
    });

    it('a partial reschedule answered after the call lifetime ended files its rebook ticket at once', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.get_patient_appointments = [APPOINTMENTS];
        replies.sage_reschedule = [PARTIAL];
        await d.run('get_patient_appointments', {});
        d.end();
        await sweepAzulUnresolvedCall(d.callId);
        // The call's lifetime (and the old ten-minute marker) is over.
        vi.advanceTimersByTime(11 * 60_000);
        await new Promise((r) => setImmediate(r));
        await d.run('sage_reschedule', RESCHEDULE_ARGS);
        const rebook = (await ticketCalls(d.callId)).filter((f) => keyOf(f) === 'azul-rebook-' + d.callId);
        expect(rebook).toHaveLength(1);
        expect(azulSweepInternals.rebookHeld(d.callId)).toBe(false);
      } finally {
        vi.useRealTimers();
        warns.mockRestore();
      }
    });

    it('a transfer answer that arrives after the call lifetime ended files its ticket at once, never only registers', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 810 } } }];
        d.end();
        await sweepAzulUnresolvedCall(d.callId);
        // The call's lifetime is over: nothing for a later sweep or expiry to file.
        vi.advanceTimersByTime(11 * 60_000);
        await new Promise((r) => setImmediate(r));
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late transfer question' });
        await new Promise((r) => setImmediate(r));
        const filed = (await ticketCalls(d.callId)).filter((f) => keyOf(f).includes('-cb810'));
        expect(filed.length).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
        warns.mockRestore();
      }
    });

    it('work still in flight after the sweep keeps the call state past the idle window', async () => {
      azulSweepTiming.idleMemoryMs = 30;
      azulSweepTiming.handoffWaitMs = 10;
      const { hasAzulTransferAccepted } = await import('./azulSchedulingAgent');
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 820 } } }];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        expect((await d.run('transfer_to_office', {})).transferred).toBe(true);
        const waitRelease = rescheduleInFlight();
        await d.run('get_patient_appointments', {});
        const running = d.run('sage_reschedule', RESCHEDULE_ARGS);
        const release = await waitRelease();
        d.end();
        // The sweep stops waiting for the reschedule; it is still in flight.
        await sweepAzulUnresolvedCall(d.callId);
        await sleep(120);
        expect(hasAzulTransferAccepted(d.callId)).toBe(true);
        release('confirmed');
        await running;
        await sleep(150);
        expect(hasAzulTransferAccepted(d.callId)).toBe(false);
      } finally {
        warns.mockRestore();
      }
    });

    it('the hard cap makes one last attempt at an unfiled rebook, reports it unfiled, and drops the reservation', async () => {
      azulSweepTiming.hardCapMs = 200;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.get_patient_appointments = [APPOINTMENTS];
        replies.sage_reschedule = [PARTIAL];
        await d.run('get_patient_appointments', {});
        await d.run('sage_reschedule', RESCHEDULE_ARGS);
        d.end();
        // Every attempt at the rebook ticket fails: the sweep's three and the cap's last one.
        for (let i = 0; i < 4; i++) loc.mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
        await sweepAzulUnresolvedCall(d.callId);
        const rebookKey = 'azul-rebook-' + d.callId;
        const posts = async () => (await ticketCalls(d.callId)).filter((f) => keyOf(f) === rebookKey).length;
        expect(await posts()).toBe(3);
        expect(unfiledKeys(errors, d.callId)).toEqual([rebookKey]);
        expect(azulSweepInternals.rebookHeld(d.callId)).toBe(true);
        await sleep(400);
        expect(await posts()).toBe(4);
        expect(unfiledKeys(errors, d.callId)).toEqual([rebookKey, rebookKey]);
        expect(azulSweepInternals.rebookHeld(d.callId)).toBe(false);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    const SYMPTOM = 'I have sudden vision loss in my right eye';
    const OK = { ok: true, status: 200, text: '{}' };

    it('with no sweep, a connected transfer kept for its symptom is paged After Hours at the hard cap, never suppressed', async () => {
      azulSweepTiming.hardCapMs = 100;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { markAzulTransferAccepted } = await import('./azulSchedulingAgent');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      exp.mockResolvedValue(OK as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 860 } } }];
        // A symptom corroborated from the hand-off, never latched from speech.
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: SYMPTOM });
        expect((await d.run('transfer_to_office', {})).transferred).toBe(true);
        markAzulTransferAccepted(d.callId);
        d.end();
        // No sweep ever starts: the hard cap ends the call.
        await sleep(400);
        const ah = exp.mock.calls.map(keyOf).filter((k) => k.includes(d.callId) && k.endsWith('-ah'));
        expect(ah.length).toBeGreaterThan(0);
        expect(azulSweepInternals.obligationsHeld(d.callId)).toBe(false);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a transfer ticket whose sweep attempts all fail gets one last attempt at idle expiry, then is dropped', async () => {
      azulSweepTiming.idleMemoryMs = 50;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let failing = 3;
      loc.mockImplementation((async (a: unknown) => {
        const k = String((a as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
        if (k.startsWith('azul-transfer-fail-') && failing-- > 0) return { ok: false, status: 503, text: 'x' };
        return OK;
      }) as never);
      try {
        const d = newCall();
        d.dial.mockResolvedValueOnce({ ok: false });
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 870 } } }];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        expect((await d.run('transfer_to_office', {})).transferred).toBe(false);
        d.end();
        await sweepAzulUnresolvedCall(d.callId);
        const posts = () => loc.mock.calls.map(keyOf).filter((k) => String(k ?? '').startsWith('azul-transfer-fail-' + d.callId + '-'));
        expect(posts()).toHaveLength(3);
        expect(unfiledKeys(errors, d.callId)).toHaveLength(1);
        await sleep(300);
        // The same key once more, and it filed: nothing more is reported.
        expect(posts()).toHaveLength(4);
        expect(new Set(posts()).size).toBe(1);
        expect(unfiledKeys(errors, d.callId)).toHaveLength(1);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        loc.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('the hard cap ends a stalled sweep: the After Hours page is filed and the payloads dropped, and the sweep leaves nothing unbounded', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 50;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      exp.mockResolvedValue(OK as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        const base = 'azul-handoff-' + d.callId + '-cb880';
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 880 } } }];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
        await sleep(200);
        // The symptom is heard after the routine ticket filed: After Hours is owed at the end.
        recordCallerSpeech(d.callId, SYMPTOM);
        // A filing that never settles stalls the sweep's drain.
        let releaseChain: (() => void) | undefined;
        void azulSweepInternals.enqueueTicket(d.callId, () => new Promise<void>((r) => { releaseChain = r; }));
        d.end();
        const sweep = sweepAzulUnresolvedCall(d.callId);
        await sleep(350);
        const ahPosts = () => exp.mock.calls.map(keyOf).filter((k) => k === base + '-ah').length;
        expect(ahPosts()).toBe(1);
        expect(azulSweepInternals.afterHoursPayloadsHeld(d.callId)).toBe(false);
        // The sweep still runs: its record stays, bounded.
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        releaseChain!();
        await sweep;
        releaseCallerSpeech(d.callId);
        expect(ahPosts()).toBe(1);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        await sleep(300);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.afterHoursPayloadsHeld(d.callId)).toBe(false);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a queued filing that fails after the call\'s end still gets a later end: its pending filing is retried once and dropped', async () => {
      azulSweepTiming.hardCapMs = 60;
      azulSweepTiming.idleMemoryMs = 30;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const d = newCall();
        const base = 'azul-handoff-' + d.callId + '-cb890';
        let release: (() => void) | undefined;
        loc.mockImplementationOnce(() => new Promise((r) => { release = () => r({ ok: false, status: 503, text: 'x' }); }) as never);
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 890 } } }];
        // Queued before hangup (not past the sweep): a failure leaves a pending filing.
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
        while (!release) await new Promise((r) => setImmediate(r));
        d.end();
        // No sweep: the hard cap ends the call while the filing is in flight.
        await sleep(200);
        release();
        await sleep(250);
        const posts = loc.mock.calls.map(keyOf).filter((k) => k === base);
        expect(posts).toHaveLength(2);
        expect(azulSweepInternals.obligationsHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        warns.mockRestore();
        errors.mockRestore();
      }
    });

    it('a transfer answered after the hard cap ended a sweep still awaiting its After Hours post files at once, and the sweep never drops it', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 50;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      exp.mockResolvedValue(OK as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.sage_handoff = [
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 900 } } },
          { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 901 } } },
        ];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
        await sleep(50);
        // Heard after the routine ticket filed: the sweep's final check owes After Hours.
        recordCallerSpeech(d.callId, SYMPTOM);
        // The sweep's own After Hours post does not answer until released.
        let releaseAh: (() => void) | undefined;
        exp.mockImplementationOnce(() => new Promise((r) => { releaseAh = () => r(OK); }) as never);
        d.end();
        const sweep = sweepAzulUnresolvedCall(d.callId);
        while (!releaseAh) await new Promise((r) => setImmediate(r));
        // The hard cap ends the call while the sweep still waits on that post
        // (past the deadline: only the sweep keeps the record).
        await sleep(150);
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late transfer question' });
        const late = async () => (await ticketCalls(d.callId)).map(keyOf).filter((k) => k.includes('-cb901'));
        expect(await late()).not.toEqual([]);
        // The sweep's end settles nothing the late answer left unfiled.
        releaseAh();
        await sweep;
        releaseCallerSpeech(d.callId);
        await sleep(200);
        expect(await late()).not.toEqual([]);
        expect(unfiledKeys(errors, d.callId)).toEqual([]);
        expect(azulSweepInternals.obligationsHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a hand-off answered after the sweep whose attempts all fail is not reported yet; once ticketing recovers the idle expiry files it under the same key', async () => {
      azulSweepTiming.idleMemoryMs = 50;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 910 } } }];
        d.end();
        await sweepAzulUnresolvedCall(d.callId);
        // All three attempts fail; ticketing recovers right after.
        for (let i = 0; i < 3; i++) loc.mockResolvedValueOnce({ ok: false, status: 503, text: 'x' } as never);
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late routine question' });
        const posts = () => loc.mock.calls.map(keyOf).filter((k) => String(k ?? '').includes(d.callId + '-cb910'));
        expect(posts()).toHaveLength(3);
        await sleep(300);
        expect(posts()).toHaveLength(4);
        expect(new Set(posts()).size).toBe(1);
        expect(unfiledKeys(errors, d.callId)).toEqual([]);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('the end of the call reports only keys its whole reconciliation left unfiled, each once', async () => {
      azulSweepTiming.hardCapMs = 100;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const FAIL = { ok: false, status: 503, text: 'x' };
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // No sweep: a symptom-latched call whose -ah post failed is still pending at the cap.
      const pendingAtCap = async (callbackId: number) => {
        const d = newCall();
        recordCallerSpeech(d.callId, SYMPTOM);
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId } } }];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routine question' });
        await sleep(50);
        d.end();
        await sleep(300);
        releaseCallerSpeech(d.callId);
        const ahPosts = exp.mock.calls.map(keyOf).filter((k) => String(k ?? '').includes(d.callId) && k.endsWith('-ah'));
        return { d, ahPosts };
      };
      try {
        // The obligation's last attempt fails; the After Hours check's replay of the same key files.
        exp.mockResolvedValueOnce(FAIL as never).mockResolvedValueOnce(FAIL as never).mockResolvedValue(OK as never);
        const recovered = await pendingAtCap(920);
        expect(recovered.ahPosts).toHaveLength(3);
        expect(new Set(recovered.ahPosts).size).toBe(1);
        expect(unfiledKeys(errors, recovered.d.callId)).toEqual([]);
        expect(azulSweepInternals.lifetimeHeld(recovered.d.callId)).toBe(false);
        // Every attempt fails: the key is reported once, after both last attempts.
        exp.mockResolvedValue(FAIL as never);
        const lost = await pendingAtCap(921);
        expect(lost.ahPosts).toHaveLength(3);
        expect(unfiledKeys(errors, lost.d.callId)).toEqual([lost.ahPosts[0].replace(/-ah$/, '')]);
        expect(azulSweepInternals.lifetimeHeld(lost.d.callId)).toBe(false);
      } finally {
        exp.mockResolvedValue(OK as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a sweep that reports an unfiled ticket while the hard cap\'s end is replaying another keeps it for a later end', async () => {
      azulSweepTiming.idleMemoryMs = 60_000;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const FAIL = { ok: false, status: 503, text: 'x' };
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const d = newCall();
      const aKey = (k: string) => k.startsWith('azul-handoff-' + d.callId + '-') && k.includes('cb930');
      const bKey = 'azul-sweep-' + d.callId;
      const count = { a: 0, b: 0 };
      let releaseA: (() => void) | undefined;
      loc.mockImplementation((async (arg: unknown) => {
        const k = String((arg as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
        if (aKey(k)) {
          // A's three attempts fail; the end's replay of A stalls until released.
          if (++count.a <= 3) return FAIL;
          return new Promise((r) => { releaseA = () => r(OK); });
        }
        if (k === bKey && ++count.b <= 3) return FAIL;
        return OK;
      }) as never);
      try {
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...callbackRecorded, callbackId: 930 } } }];
        // An unanswered scheduling search: the sweep owes its own ticket (B).
        await d.run('sage_availability', { eventName: 'Routine Eye Exam', locationName: 'Encinitas' });
        d.end();
        // Answered after hangup: A files at once, fails all three attempts and is held for a replay.
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late routine question' });
        while (count.a < 3) await new Promise((r) => setImmediate(r));
        await sleep(20);
        // The sweep stalls on a filing; the hard cap from its start ends the call meanwhile.
        azulSweepTiming.hardCapMs = 150;
        let releaseChain: (() => void) | undefined;
        void azulSweepInternals.enqueueTicket(d.callId, () => new Promise<void>((r) => { releaseChain = r; }));
        const sweep = sweepAzulUnresolvedCall(d.callId);
        // The cap's end has taken its replays and is replaying A.
        for (let i = 0; i < 200 && !releaseA; i++) await sleep(10);
        expect(releaseA).toBeDefined();
        // The sweep resumes, exhausts B's attempts and reports it, all while A's replay runs.
        releaseChain!();
        await sweep;
        const bPosts = () => loc.mock.calls.map(keyOf).filter((k) => k === bKey).length;
        expect(bPosts()).toBe(3);
        expect(unfiledKeys(errors, d.callId).filter((k) => k === bKey)).toEqual([bKey]);
        releaseA!();
        await sleep(200);
        // B gets its one last attempt at a later end, under its own key; it filed, so no second report.
        expect(bPosts()).toBe(4);
        expect(unfiledKeys(errors, d.callId).filter((k) => k === bKey)).toEqual([bKey]);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        loc.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('work that finishes after the hard cap leaves no rebook payload or lifetime record for another idle window', async () => {
      azulSweepTiming.hardCapMs = 300;
      azulSweepTiming.idleMemoryMs = 60_000;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      loc.mockImplementation((async (arg: unknown) => {
        const k = String((arg as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
        return k.startsWith('azul-rebook-') ? { ok: false, status: 503, text: 'x' } : OK;
      }) as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        const waitRelease = rescheduleInFlight();
        await d.run('get_patient_appointments', {});
        const running = d.run('sage_reschedule', RESCHEDULE_ARGS);
        const release = await waitRelease();
        d.end();
        // No sweep: the hard cap passes while the reschedule is still in flight.
        await sleep(330);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        // It returns partial; every rebook attempt fails, so the payload is still reserved.
        release('cancelled_not_rebooked');
        await running;
        await sleep(50);
        // Past the deadline its end runs at once: one last attempt, then nothing is kept.
        const rebook = (await ticketCalls(d.callId)).filter((f) => keyOf(f) === 'azul-rebook-' + d.callId);
        expect(rebook).toHaveLength(4);
        expect(azulSweepInternals.rebookHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        loc.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a sweep stalled past the hard cap does not renew its lifetime: it ends as soon as the sweep is released', async () => {
      azulSweepTiming.hardCapMs = 300;
      azulSweepTiming.idleMemoryMs = 60_000;
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        let releaseChain: (() => void) | undefined;
        void azulSweepInternals.enqueueTicket(d.callId, () => new Promise<void>((r) => { releaseChain = r; }));
        d.end();
        const sweep = sweepAzulUnresolvedCall(d.callId);
        await sleep(400);
        // The sweep still runs past the deadline: only it keeps the record.
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        releaseChain!();
        await sweep;
        await sleep(50);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        warns.mockRestore();
      }
    });

    it('a transfer answered after the hard cap of a sweep stalled before it marks the call swept files at once, never only registers', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 60_000;
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let releaseChain: (() => void) | undefined;
      try {
        const d = newCall();
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 950 } } }];
        // A filing that never settles stalls the sweep's drain: the call is never marked swept.
        void azulSweepInternals.enqueueTicket(d.callId, () => new Promise<void>((r) => { releaseChain = r; }));
        d.end();
        const sweep = sweepAzulUnresolvedCall(d.callId);
        // The hard cap from the sweep's start passes; its end runs while the sweep still waits.
        await sleep(250);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late transfer question' });
        // Posted at once under its own key: nothing is left for a cap that will not come again.
        expect((await ticketCalls(d.callId)).map(keyOf).filter((k) => k.includes('-cb950'))).not.toEqual([]);
        expect(azulSweepInternals.obligationsHeld(d.callId)).toBe(false);
        releaseChain!();
        releaseChain = undefined;
        await sweep;
        await sleep(100);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        releaseChain?.();
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a symptom-latched call whose reschedule is still in flight at the hard cap files the partial\'s rebook After Hours', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 60_000;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      exp.mockResolvedValue(OK as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        recordCallerSpeech(d.callId, SYMPTOM);
        const waitRelease = rescheduleInFlight();
        await d.run('get_patient_appointments', {});
        const running = d.run('sage_reschedule', RESCHEDULE_ARGS);
        const release = await waitRelease();
        d.end();
        // Teardown releases the caller's speech: only the latch remembers the symptom.
        releaseCallerSpeech(d.callId);
        // No sweep: the hard cap ends the call while the reschedule is in flight.
        await sleep(250);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        release('cancelled_not_rebooked');
        await running;
        await sleep(50);
        const ah = exp.mock.calls.map(keyOf).filter((k) => k === 'azul-rebook-' + d.callId + '-ah');
        expect(ah.length).toBeGreaterThan(0);
        await sleep(50);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a partial reschedule answered while the hard cap\'s end awaits another filing still gets its last rebook attempt', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 60_000;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        const rebookKey = 'azul-rebook-' + d.callId;
        // A recorded transfer never dialed: its obligation is filed by the cap's end.
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 960 } } }];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        const waitRelease = rescheduleInFlight();
        await d.run('get_patient_appointments', {});
        const running = d.run('sage_reschedule', RESCHEDULE_ARGS);
        const release = await waitRelease();
        // The end's obligation post stalls until released; the rebook's three attempts
        // fail, and ticketing has recovered by its last one.
        let releaseOther: (() => void) | undefined;
        let rebookPosts = 0;
        loc.mockImplementation((async (arg: unknown) => {
          const k = String((arg as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
          if (k === rebookKey) return ++rebookPosts <= 3 ? { ok: false, status: 503, text: 'x' } : OK;
          if (k.includes(d.callId) && !releaseOther) return new Promise((r) => { releaseOther = () => r(OK); });
          return OK;
        }) as never);
        d.end();
        // No sweep: the hard cap's end is awaiting the obligation's post.
        for (let i = 0; i < 100 && !releaseOther; i++) await sleep(10);
        expect(releaseOther).toBeDefined();
        release('cancelled_not_rebooked');
        await running;
        const posts = async () => (await ticketCalls(d.callId)).filter((f) => keyOf(f) === rebookKey).length;
        expect(await posts()).toBe(3);
        releaseOther!();
        await sleep(150);
        // Exactly one more, under the same key.
        expect(await posts()).toBe(4);
        await sleep(150);
        expect(await posts()).toBe(4);
        expect(unfiledKeys(errors, d.callId)).not.toContain(rebookKey);
        expect(azulSweepInternals.rebookHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        loc.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a queued urgent filing that fails while the hard cap\'s end awaits a late rebook gets a later attempt, never dropped', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 60_000;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const FAIL = { ok: false, status: 503, text: 'x' };
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        const rebookKey = 'azul-rebook-' + d.callId;
        const isUrgent = (k: string) => k.startsWith('azul-handoff-' + d.callId + '-') && k.includes('cb981');
        let releaseUrgent: (() => void) | undefined;
        let releaseObligation: (() => void) | undefined;
        let releaseRebook: (() => void) | undefined;
        let urgentPosts = 0;
        let rebookPosts = 0;
        const post = (async (arg: unknown) => {
          const k = String((arg as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
          // The urgent hand-off's queued post fails, but only once released; later posts file.
          if (isUrgent(k)) return ++urgentPosts === 1 ? new Promise((r) => { releaseUrgent = () => r(FAIL); }) : OK;
          // The cap's end stalls on the transfer obligation's post.
          if (k.includes('cb980') && !releaseObligation) return new Promise((r) => { releaseObligation = () => r(OK); });
          // The rebook's three attempts fail; the end's last attempt stalls.
          if (k === rebookKey) return ++rebookPosts <= 3 ? FAIL : new Promise((r) => { releaseRebook = () => r(OK); });
          return OK;
        }) as never;
        loc.mockImplementation(post);
        exp.mockImplementation(post);
        replies.sage_handoff = [
          { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 980 } } },
          { body: { tool: 'sage_handoff', result: { ok: true, method: 'urgent_escalation', callbackId: 981, next_action: 'urgent_escalation', say: 'Connecting you now.' } } },
        ];
        // A recorded transfer never dialed, then an urgent hand-off whose filing is queued and in flight.
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'routed urgent by the service' });
        while (!releaseUrgent) await new Promise((r) => setImmediate(r));
        const waitRelease = rescheduleInFlight();
        await d.run('get_patient_appointments', {});
        const running = d.run('sage_reschedule', RESCHEDULE_ARGS);
        const release = await waitRelease();
        d.end();
        // No sweep: the hard cap's end is awaiting the obligation's post.
        for (let i = 0; i < 100 && !releaseObligation; i++) await sleep(10);
        expect(releaseObligation).toBeDefined();
        // A partial answered meanwhile: the end's late rebook attempt, after its last obligation pass.
        release('cancelled_not_rebooked');
        await running;
        releaseObligation!();
        for (let i = 0; i < 100 && !releaseRebook; i++) await sleep(10);
        expect(releaseRebook).toBeDefined();
        // While the end awaits that rebook, the queued urgent filing fails: a pending filing.
        releaseUrgent!();
        await sleep(20);
        releaseRebook!();
        await sleep(200);
        // A later end gives it its attempt under the same key, and it files.
        const urgent = (await ticketCalls(d.callId)).map(keyOf).filter(isUrgent);
        expect(urgent).toHaveLength(2);
        expect(new Set(urgent).size).toBe(1);
        expect(unfiledKeys(errors, d.callId).filter(isUrgent)).toEqual([]);
        expect(azulSweepInternals.obligationsHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        loc.mockImplementation((async () => OK) as never);
        exp.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('an idle end before the hard cap keeps a connected transfer accepted for a hand-off started during its final filing', async () => {
      azulSweepTiming.idleMemoryMs = 50;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { hasAzulTransferAccepted, markAzulTransferAccepted } = await import('./azulSchedulingAgent');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const d = newCall();
        const rebookKey = 'azul-rebook-' + d.callId;
        // The rebook fails through the sweep; the idle end's last attempt stalls until released.
        let stall = false;
        let releaseRebook: (() => void) | undefined;
        loc.mockImplementation((async (arg: unknown) => {
          const k = String((arg as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
          if (k !== rebookKey) return OK;
          if (!stall) return { ok: false, status: 503, text: 'x' };
          return new Promise((r) => { releaseRebook = () => r(OK); });
        }) as never);
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 990 } } }];
        replies.get_patient_appointments = [APPOINTMENTS];
        replies.sage_reschedule = [PARTIAL];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        expect((await d.run('transfer_to_office', {})).transferred).toBe(true);
        markAzulTransferAccepted(d.callId);
        await d.run('get_patient_appointments', {});
        await d.run('sage_reschedule', RESCHEDULE_ARGS);
        d.end();
        await sweepAzulUnresolvedCall(d.callId);
        stall = true;
        // The idle end (its hard cap still thirty minutes off) is awaiting the rebook's last attempt.
        for (let i = 0; i < 100 && !releaseRebook; i++) await sleep(10);
        expect(releaseRebook).toBeDefined();
        // A routine hand-off starts meanwhile; its answer waits until released.
        const fetchNow = globalThis.fetch;
        let answer: (() => void) | undefined;
        vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
          const tool = decodeURIComponent(String(url).split('/api/tools/')[1] ?? '');
          if (tool !== 'sage_handoff') return fetchNow(url, init as never);
          await new Promise<void>((r) => { answer = r; });
          return new Response(JSON.stringify({ tool, result: { ...callbackRecorded, callbackId: 991 } }));
        }));
        const late = d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'late routine question' });
        while (!answer) await new Promise((r) => setImmediate(r));
        releaseRebook!();
        await sleep(20);
        // The end is over; the hand-off still runs: the call is still connected.
        expect(hasAzulTransferAccepted(d.callId)).toBe(true);
        answer();
        await late;
        await sleep(10);
        expect(hasAzulTransferAccepted(d.callId)).toBe(true);
        // Its routine answer files no call-back for the connected call.
        expect((await ticketCalls(d.callId)).map(keyOf).filter((k) => k.includes('cb991'))).toEqual([]);
        // The work is done: the record goes one idle window later.
        await sleep(200);
        expect(hasAzulTransferAccepted(d.callId)).toBe(false);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        loc.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('a sweep stalled past the hard cap holds no patient data once the tracked work in flight at the cap is done', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 60_000;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      let rebookFails = true;
      loc.mockImplementation((async (arg: unknown) => {
        const k = String((arg as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
        return k.startsWith('azul-rebook-') && rebookFails ? { ok: false, status: 503, text: 'x' } : OK;
      }) as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let releaseChain: (() => void) | undefined;
      try {
        const d = newCall();
        const rebookKey = 'azul-rebook-' + d.callId;
        const waitRelease = rescheduleInFlight();
        await d.run('get_patient_appointments', {});
        const running = d.run('sage_reschedule', RESCHEDULE_ARGS);
        const release = await waitRelease();
        // An untracked filing that never settles: once the reschedule is answered
        // the sweep stalls on the drain, with no tracked work in flight.
        void azulSweepInternals.enqueueTicket(d.callId, () => new Promise<void>((r) => { releaseChain = r; }));
        d.end();
        const sweep = sweepAzulUnresolvedCall(d.callId);
        // The hard cap passes while the reschedule (tracked) is in flight: its end keeps everything.
        await sleep(200);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        // It answers partial: the rebook files at once and all three attempts fail.
        release('cancelled_not_rebooked');
        await running;
        const posts = async () => (await ticketCalls(d.callId)).filter((f) => keyOf(f) === rebookKey).length;
        expect(await posts()).toBeGreaterThanOrEqual(3);
        // The work is done, the sweep is still stalled: the next end runs at once and drops the patient data.
        await sleep(100);
        expect(releaseChain).toBeDefined();
        expect(await posts()).toBe(4);
        expect(azulSweepInternals.rebookHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.afterHoursPayloadsHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.obligationsHeld(d.callId)).toBe(false);
        // Only the record and the id-only markers wait for the sweep, and no end loops meanwhile.
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        await sleep(100);
        expect(await posts()).toBe(4);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(true);
        rebookFails = false;
        releaseChain!();
        releaseChain = undefined;
        await sweep;
        await sleep(100);
        expect(azulSweepInternals.rebookHeld(d.callId)).toBe(false);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
      } finally {
        releaseChain?.();
        loc.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });

    it('an end while a sweep filing awaits its response leaves the report to the sweep\'s reconciliation, once', async () => {
      azulSweepTiming.hardCapMs = 100;
      azulSweepTiming.idleMemoryMs = 60_000;
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      const FAIL = { ok: false, status: 503, text: 'x' };
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const raceTheCap = async (callbackId: number, heldAnswer: typeof OK | typeof FAIL) => {
        const d = newCall();
        const isK = (k: string) => k.includes(d.callId) && k.includes('cb' + callbackId);
        // A recorded transfer never dialed: the sweep owes its ticket (K).
        replies.sage_handoff = [{ body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId } } }];
        await d.run('sage_handoff', { ...HANDOFF_ARGS, reasonForCall: 'transfer question' });
        // The sweep's first POST for K awaits its response; every other attempt at K fails.
        let releaseHeld: (() => void) | undefined;
        let posts = 0;
        const post = (async (arg: unknown) => {
          const k = String((arg as { body?: { idempotencyKey?: string } })?.body?.idempotencyKey ?? '');
          if (!isK(k)) return OK;
          if (++posts === 1) return new Promise((r) => { releaseHeld = () => r(heldAnswer); });
          return FAIL;
        }) as never;
        loc.mockImplementation(post);
        exp.mockImplementation(post);
        d.end();
        const sweep = sweepAzulUnresolvedCall(d.callId);
        for (let i = 0; i < 100 && !releaseHeld; i++) await sleep(10);
        expect(releaseHeld).toBeDefined();
        // The hard cap's end gives K its concurrent last attempt, and it fails.
        for (let i = 0; i < 100 && posts < 2; i++) await sleep(10);
        expect(posts).toBe(2);
        await sleep(50);
        // The sweep has not reconciled yet: nothing is reported.
        expect(unfiledKeys(errors, d.callId).filter(isK)).toEqual([]);
        releaseHeld!();
        await sweep;
        const atSweepEnd = posts;
        await sleep(150);
        // K already had its last attempt: the call's later end does not replay it.
        expect(posts).toBe(atSweepEnd);
        expect(azulSweepInternals.lifetimeHeld(d.callId)).toBe(false);
        return unfiledKeys(errors, d.callId).filter(isK);
      };
      try {
        // The held POST files: K is never reported.
        expect(await raceTheCap(1000, OK)).toEqual([]);
        // The held POST fails too: K is reported exactly once.
        expect(await raceTheCap(1001, FAIL)).toHaveLength(1);
      } finally {
        loc.mockImplementation((async () => OK) as never);
        exp.mockImplementation((async () => OK) as never);
        errors.mockRestore();
        warns.mockRestore();
      }
    });
  });

  describe('round 18b: a call-back dropped for a connected transfer still registers its office for After Hours', () => {
    it('a queued routine call-back for another office, dropped once a transfer connects, is paged After Hours when a symptom follows', async () => {
      const { ticketingApiClient } = await import('../../server/services/ticketingApiClient');
      const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
      const { markAzulTransferAccepted } = await import('./azulSchedulingAgent');
      const OK = { ok: true, status: 200, text: '{}' };
      const loc = vi.mocked(ticketingApiClient.createLocationQueueTicket);
      const exp = vi.mocked(ticketingApiClient.createTicketExplicit);
      exp.mockResolvedValue(OK as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const c = newCall();
        replies.sage_handoff = [
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, queueTeam: 'Encinitas OCS', callbackId: 1100 } } },
          { body: { tool: 'sage_handoff', result: { ...callbackRecorded, queueTeam: 'Oceanside OCS', callbackId: 1101 } } },
          { body: { tool: 'sage_handoff', result: { ...recordedTransfer, callbackId: 1102 } } },
        ];
        // Office A's call-back post stalls: office B's filing queues behind it.
        let release: (() => void) | undefined;
        loc.mockImplementationOnce(() => new Promise((r) => { release = () => r(OK); }) as never);
        await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'encinitas question' });
        while (!release) await new Promise((r) => setTimeout(r, 5));
        await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Oceanside', reasonForCall: 'oceanside question' });
        // A live transfer to office A connects while office B's filing waits.
        await c.run('sage_handoff', { ...HANDOFF_ARGS, locationName: 'Encinitas', reasonForCall: 'transfer question' });
        expect((await c.run('transfer_to_office', {})).transferred).toBe(true);
        markAzulTransferAccepted(c.callId);
        release();
        await new Promise((r) => setTimeout(r, 200));
        // Office B's routine ticket is no longer owed, and was not filed.
        const posts = () => [...loc.mock.calls, ...exp.mock.calls]
          .map((a) => a[0] as { body?: { idempotencyKey?: string } })
          .filter((b) => String(b?.body?.idempotencyKey ?? '').includes(c.callId));
        expect(posts().filter((b) => JSON.stringify(b).includes('oceanside question'))).toEqual([]);
        // The caller then reports an urgent symptom.
        recordCallerSpeech(c.callId, 'I have sudden vision loss in my right eye');
        c.end();
        await sweepAzulUnresolvedCall(c.callId);
        releaseCallerSpeech(c.callId);
        const oceansideAh = exp.mock.calls
          .map((a) => a[0] as { body?: { idempotencyKey?: string } })
          .filter((b) => String(b?.body?.idempotencyKey ?? '').includes(c.callId) && String(b?.body?.idempotencyKey).endsWith('-ah'))
          .filter((b) => JSON.stringify(b).includes('oceanside question'));
        expect(oceansideAh.length).toBeGreaterThan(0);
      } finally {
        errors.mockRestore();
        warns.mockRestore();
      }
    });
  });
});
