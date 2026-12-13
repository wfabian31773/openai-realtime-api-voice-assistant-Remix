/**
 * AZUL SCHEDULING: AN URGENT SYMPTOM FILES TO AFTER HOURS (ai-bridge #124).
 *
 * Every azul handoff used to file `queue: 'location'`, so the server picked an
 * office team and an urgent symptom could sit in a routine pile. An
 * urgent_symptom handoff, or caller words on the signed-off list, now file the
 * legacy explicit triple (URGENT_NON_TRANSFER_FILING) with no `queue` key; a
 * refused post falls back to the location queue at priority urgent so the
 * ticket is never lost. Gradual worsening and redness alone stay routine.
 *
 * Synthetic phrases only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

vi.mock('../../server/db', () => ({ db: {} }));

const createTicketExplicit = vi.fn();
const createLocationQueueTicket = vi.fn();
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: {
    createTicketExplicit: (...a: unknown[]) => createTicketExplicit(...a),
    createLocationQueueTicket: (...a: unknown[]) => createLocationQueueTicket(...a),
  },
}));

const { fileLocationQueueTicket } = await import('./azulSchedulingAgent');
const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
const { URGENT_NON_TRANSFER_FILING } = await import('../config/urgentSymptomList');

const ok = (status = 200) => ({ ok: true, status, text: '{"ticketNumber":"VA-90001"}', ticketNumber: 'VA-90001' });
const fail = (status: number) => ({ ok: false, status, text: 'refused' });

const handoff = (handoffReason: string, reasonForCall?: string, patientResponse?: string) => ({
  handoffReason,
  patient: { name: 'Test Patient', dob: '1970-01-02', phone: '+15550000000' },
  callContext: { reasonForCall, patientResponse, requestedLocation: 'Encinitas' },
});

const PACKET = JSON.stringify({ result: { locationName: 'Redlands', queueTeam: 'Redlands OCS' } });

let n = 0;
const nextSid = () => `CAazulurgent${++n}`;

beforeEach(() => {
  vi.clearAllMocks();
  createTicketExplicit.mockResolvedValue(ok());
  createLocationQueueTicket.mockResolvedValue(ok());
});

describe('urgent: the explicit After Hours triple, no queue', () => {
  it('an urgent_symptom handoff posts dept 8 / type 34 / reason 159 / urgent with no queue or locationName', async () => {
    const sid = nextSid();
    await fileLocationQueueTicket(handoff('urgent_symptom', 'caller has eye pain'), PACKET, { callId: 'c1', callSid: sid });
    expect(createTicketExplicit).toHaveBeenCalledTimes(1);
    expect(createLocationQueueTicket).not.toHaveBeenCalled();
    const { body, callSid } = createTicketExplicit.mock.calls[0][0];
    expect(callSid).toBe(sid);
    expect(body).toMatchObject({
      departmentId: 8,
      requestTypeId: 34,
      requestReasonId: 159,
      priority: 'urgent',
      // The After Hours route is in the key (see afterHoursTicketKey).
      idempotencyKey: 'azul-handoff-c1-ah',
      patientFirstName: 'Test',
      patientLastName: 'Patient',
      patientPhone: '+15550000000',
    });
    expect(body).toMatchObject(URGENT_NON_TRANSFER_FILING);
    expect(body).not.toHaveProperty('queue');
    expect(body).not.toHaveProperty('locationName');
    expect(body.callData).toMatchObject({ callSid: sid, agentUsed: 'azul-scheduling' });
    // Legacy fields only: no structured routing-table field rides along.
    for (const k of ['entry_line', 'caller_language', 'request_type', 'assigneeId', 'assignedTo']) {
      expect(body).not.toHaveProperty(k);
    }
  });

  it('a routine handoff reason whose packet text names a listed symptom also files the triple', async () => {
    await fileLocationQueueTicket(
      handoff('patient_requested_human', 'wants an appointment', 'my vision suddenly dropped in one eye this morning'),
      PACKET,
      { callId: 'c2', callSid: nextSid() },
    );
    expect(createTicketExplicit).toHaveBeenCalledTimes(1);
    expect(createTicketExplicit.mock.calls[0][0].body).toMatchObject({ departmentId: 8, requestReasonId: 159 });
    expect(createLocationQueueTicket).not.toHaveBeenCalled();
  });

  it("reads the caller's own lines when the ledger holds them", async () => {
    const sid = nextSid();
    recordCallerSpeech(sid, 'my eyes are too irritated to open since the injection');
    await fileLocationQueueTicket(handoff('patient_requested_human', 'wants to talk to someone'), PACKET, {
      callId: 'c3',
      callSid: sid,
    });
    releaseCallerSpeech(sid);
    expect(createTicketExplicit).toHaveBeenCalledTimes(1);
    expect(createLocationQueueTicket).not.toHaveBeenCalled();
  });

  it('reads them when the SIP core keyed them by the OpenAI call id, not the SID', async () => {
    // voiceAgentRoutes recordCallerSpeech(callId, ...) on the SIP pipeline.
    const callId = 'rtc_0000aaaa1111bbbb2222cccc3333dddd';
    recordCallerSpeech(callId, 'my eyes are too irritated to open since the injection');
    await fileLocationQueueTicket(handoff('patient_requested_human', 'wants to talk to someone'), PACKET, {
      callId,
      callSid: nextSid(),
    });
    releaseCallerSpeech(callId);
    expect(createTicketExplicit).toHaveBeenCalledTimes(1);
    expect(createLocationQueueTicket).not.toHaveBeenCalled();
  });
});

describe('a refused explicit post still files, on the location queue, urgent', () => {
  for (const status of [422, 404]) {
    it(`falls back to queue:'location' at priority urgent on ${status}`, async () => {
      createTicketExplicit.mockResolvedValue(fail(status));
      await fileLocationQueueTicket(handoff('urgent_symptom', 'sudden vision loss'), PACKET, {
        callId: `c-${status}`,
        callSid: nextSid(),
      });
      expect(createTicketExplicit).toHaveBeenCalledTimes(1);
      expect(createLocationQueueTicket).toHaveBeenCalledTimes(1);
      const { body, locationName } = createLocationQueueTicket.mock.calls[0][0];
      expect(locationName).toBe('Redlands');
      expect(body).toMatchObject({ queue: 'location', locationName: 'Redlands', priority: 'urgent' });
      expect(body).not.toHaveProperty('departmentId');
      expect(body).not.toHaveProperty('requestReasonId');
    });
  }

  // A timeout, a thrown error or a 5xx may have saved the After Hours ticket:
  // no fallback under another key; the caller retries under the -ah key.
  for (const [label, arrange] of [
    ['a thrown error', () => createTicketExplicit.mockRejectedValue(new Error('socket hang up'))],
    ['a timeout', () => createTicketExplicit.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))],
    ['a 500', () => createTicketExplicit.mockResolvedValue(fail(500))],
    ['a 409 (still processing)', () => createTicketExplicit.mockResolvedValue(fail(409))],
    ['a 429', () => createTicketExplicit.mockResolvedValue(fail(429))],
  ] as const) {
    it(`${label} from the explicit post files no location fallback: not filed, retried under its own -ah key`, async () => {
      arrange();
      const filed = await fileLocationQueueTicket(handoff('urgent_symptom', 'caller has eye pain'), PACKET, {
        callId: 'c-throw',
        callSid: nextSid(),
      });
      expect(filed).toBe(false);
      expect(createTicketExplicit).toHaveBeenCalledTimes(1);
      expect(createLocationQueueTicket).not.toHaveBeenCalled();
      expect(createTicketExplicit.mock.calls[0][0].body.idempotencyKey).toBe('azul-handoff-c-throw-ah');
    });
  }

  it('a listed symptom under a routine handoff reason is still urgent on the fallback', async () => {
    createTicketExplicit.mockResolvedValue(fail(422));
    await fileLocationQueueTicket(
      handoff('patient_requested_human', 'chemical splash in the eye at work'),
      PACKET,
      { callId: 'c-list', callSid: nextSid() },
    );
    expect(createLocationQueueTicket.mock.calls[0][0].body).toMatchObject({ queue: 'location', priority: 'urgent' });
  });
});

describe('non-urgent handoffs are unchanged: queue:location', () => {
  const routine: Array<[string, string, string?]> = [
    ['no_acceptable_availability', 'wants an earlier appointment'],
    ['patient_requested_human', 'my vision has been getting worse over the last few months, I want an appointment'],
    ['patient_requested_human', 'my eye is a little red, that is all, want to be seen'],
    ['patient_requested_human', 'post-op redness, no vision loss, checking on my follow-up'],
    ['patient_requested_human', "I can't see well without my glasses, when will they be ready"],
  ];
  for (const [reason, text] of routine) {
    it(`${reason}: "${text}"`, async () => {
      await fileLocationQueueTicket(handoff(reason, text), PACKET, { callId: 'r', callSid: nextSid() });
      expect(createTicketExplicit).not.toHaveBeenCalled();
      expect(createLocationQueueTicket).toHaveBeenCalledTimes(1);
      const { body } = createLocationQueueTicket.mock.calls[0][0];
      expect(body.queue).toBe('location');
      expect(body.priority).toBe('medium');
      expect(body).not.toHaveProperty('departmentId');
    });
  }
});

describe('a route the caller decided is final (round 12)', () => {
  it('afterHours: false files on the location queue under the base key, even with symptom words; no reassessment', async () => {
    await fileLocationQueueTicket(handoff('no_acceptable_availability', 'sudden vision loss in the right eye'), PACKET, {
      callId: 'c-final-lq',
      callSid: nextSid(),
      afterHours: false,
    });
    expect(createTicketExplicit).not.toHaveBeenCalled();
    expect(createLocationQueueTicket.mock.calls[0][0].body.idempotencyKey).toBe('azul-handoff-c-final-lq');
  });
  it('afterHours: true files After Hours under the -ah key', async () => {
    await fileLocationQueueTicket(handoff('no_acceptable_availability', 'wants an earlier appointment'), PACKET, {
      callId: 'c-final-ah',
      callSid: nextSid(),
      afterHours: true,
    });
    expect(createTicketExplicit.mock.calls[0][0].body.idempotencyKey).toBe('azul-handoff-c-final-ah-ah');
  });
});

describe('a confirmed After Hours rejection is visible (round 13)', () => {
  it('logs AFTER_HOURS_REJECTED (status, call id, routed key; no PHI) and files the fallback urgent, marked for on-call follow-up', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    createTicketExplicit.mockResolvedValue(fail(422));
    const filed = await fileLocationQueueTicket(handoff('urgent_symptom', 'sudden vision loss'), PACKET, { callId: 'c-rej', callSid: nextSid() });
    expect(filed).toBe(true);
    const lines = errors.mock.calls.map((a) => a.map(String).join(' ')).filter((l) => l.includes('[AZUL-SCHED] AFTER_HOURS_REJECTED'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0].slice(lines[0].indexOf('{')))).toEqual({ status: 422, callId: 'c-rej', routedKey: 'azul-handoff-c-rej-ah' });
    expect(lines[0]).not.toMatch(/Test Patient|5550000000|1970|sudden vision loss/);
    const { body } = createLocationQueueTicket.mock.calls[0][0];
    expect(body.priority).toBe('urgent');
    expect(body.idempotencyKey).toBe('azul-handoff-c-rej-fb');
    expect(String(body.description).startsWith('After Hours rejected; needs on-call follow-up')).toBe(true);
    errors.mockRestore();
  });
});

describe('a rejected After Hours route sticks to its fallback (round 14)', () => {
  it('after a definitive rejection, a retry under the same key posts only the -fb fallback with the same payload, never After Hours again', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    createTicketExplicit.mockResolvedValueOnce(fail(422));
    createLocationQueueTicket.mockResolvedValueOnce(fail(0));
    const h = handoff('urgent_symptom', 'sudden vision loss');
    const sid = nextSid();
    expect(await fileLocationQueueTicket(h, PACKET, { callId: 'c-stick', callSid: sid })).toBe(false);
    // After Hours would accept now; the retry must not go there.
    createTicketExplicit.mockResolvedValue(ok());
    createLocationQueueTicket.mockResolvedValue(ok());
    const route: { filedKey?: string; afterHoursRejected?: boolean } = {};
    expect(await fileLocationQueueTicket(h, PACKET, { callId: 'c-stick', callSid: sid, route })).toBe(true);
    expect(createTicketExplicit).toHaveBeenCalledTimes(1);
    expect(createLocationQueueTicket).toHaveBeenCalledTimes(2);
    const [first, retry] = createLocationQueueTicket.mock.calls.map((a) => a[0].body);
    expect(retry.idempotencyKey).toBe('azul-handoff-c-stick-fb');
    expect(retry).toEqual(first);
    expect(route).toEqual({ filedKey: 'azul-handoff-c-stick-fb', attemptedKey: 'azul-handoff-c-stick-fb', afterHoursRejected: true, afterHoursRouted: true });
    errors.mockRestore();
  });
});

describe('a rejected After Hours route sticks whatever the retry decides (round 14b)', () => {
  it('a location-routed filing under the rejected key keeps its own key and payload (never the rejected filing\'s -fb ticket)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    createTicketExplicit.mockResolvedValueOnce(fail(422));
    createLocationQueueTicket.mockResolvedValueOnce(fail(0));
    const sid = nextSid();
    expect(await fileLocationQueueTicket(handoff('urgent_symptom', 'sudden vision loss'), PACKET, { callId: 'c-stick2', callSid: sid })).toBe(false);
    createTicketExplicit.mockResolvedValue(ok());
    createLocationQueueTicket.mockResolvedValue(ok());
    expect(await fileLocationQueueTicket(handoff('no_acceptable_availability', 'wants an earlier appointment'), PACKET, { callId: 'c-stick2', callSid: sid, afterHours: false })).toBe(true);
    expect(createTicketExplicit).toHaveBeenCalledTimes(1);
    expect(createLocationQueueTicket.mock.calls.map((a) => a[0].body.idempotencyKey)).toEqual(['azul-handoff-c-stick2-fb', 'azul-handoff-c-stick2']);
    expect(String(createLocationQueueTicket.mock.calls[1][0].body.description)).toMatch(/earlier appointment/);
    errors.mockRestore();
  });

  it('a rejection recorded on the pending filing is honoured without the per-call latch', async () => {
    createTicketExplicit.mockResolvedValue(ok());
    createLocationQueueTicket.mockResolvedValue(ok());
    const route: { filedKey?: string; afterHoursRejected?: boolean } = {};
    expect(await fileLocationQueueTicket(handoff('urgent_symptom', 'sudden vision loss'), PACKET, { callId: 'c-flag', callSid: nextSid(), afterHours: true, afterHoursRejected: true, route })).toBe(true);
    expect(createTicketExplicit).not.toHaveBeenCalled();
    const { body } = createLocationQueueTicket.mock.calls[0][0];
    expect(body.idempotencyKey).toBe('azul-handoff-c-flag-fb');
    expect(body.priority).toBe('urgent');
    expect(route.filedKey).toBe('azul-handoff-c-flag-fb');
  });
});

describe('a connected transfer never suppresses an After Hours page (round 16)', () => {
  it('a failed-transfer payload pinned to After Hours still posts after the call connected', async () => {
    const { markAzulTransferAccepted } = await import('./azulSchedulingAgent');
    createTicketExplicit.mockResolvedValue(ok());
    createLocationQueueTicket.mockResolvedValue(ok());
    markAzulTransferAccepted('c-connected-ah');
    const filed = await fileLocationQueueTicket(handoff('no_acceptable_availability', 'wants an earlier appointment'), PACKET, {
      callId: 'c-connected-ah', callSid: nextSid(), ticketKey: 'azul-transfer-fail-c-connected-ah-r1', afterHours: true,
    }, true);
    expect(filed).toBe(true);
    expect(createTicketExplicit).toHaveBeenCalledTimes(1);
  });
});
