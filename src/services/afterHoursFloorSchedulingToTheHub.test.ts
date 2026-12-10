/**
 * v300 — THE TEARDOWN FLOOR SENDS A SCHEDULING REQUEST TO THE HVA HUB, NOT
 * AFTER HOURS.
 *
 * VA-95009 (2026-12-08, 07:52 PT): a caller asked for a new appointment and
 * hung up before create_ticket; the end-of-call floor filed it to After Hours
 * (dept 8) with no request type, and staff moved it by hand. The floor pinned
 * dept 8 for every non-records request. Master routing table (ticketing-app
 * #478): R-005 new/reschedule -> HVA Hub, type 32 / 146-147; R-030 cancel and
 * confirm not done live -> HVA Hub, type 32 / 148-149; R-037 after hours
 * changes nothing. Only urgent goes to After Hours (R-035, #556/#557).
 *
 * The floor now reads the request the way the live create_ticket does
 * (`routeAfterHoursTicket`): a cancel, confirm or reschedule, or a booking
 * that is not for today, goes to dept 9 with its type-32 pair; a same-day
 * booking, anything urgent or on the urgent list, a named operation and a
 * records request keep their old routing.
 *
 * Every word below is a synthetic stand-in. No transcript, name or number
 * from a call is in this file.
 */
import { recordAzulToolEvent } from './toolTimeline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
});

const h = vi.hoisted(() => ({
  getCallLogBySid: vi.fn(),
  submitSimplifiedTicket: vi.fn(),
  lookupPatient: vi.fn(),
  confirmedClinicFor: vi.fn(),
  verifiedIdentityFor: vi.fn(),
  unconfirmedCandidateFor: vi.fn(),
  officeTheCallerGave: vi.fn(),
}));

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: { getCallLogBySid: h.getCallLogBySid } }));
vi.mock('./syncAgentService', () => ({ SyncAgentService: { submitSimplifiedTicket: h.submitSimplifiedTicket } }));
vi.mock('./scheduleLookupService', () => ({ scheduleLookupService: { lookupPatient: h.lookupPatient } }));
vi.mock('../tools/verifiedIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/verifiedIdentity')>()),
  confirmedClinicFor: h.confirmedClinicFor,
  verifiedIdentityFor: h.verifiedIdentityFor,
  unconfirmedCandidateFor: h.unconfirmedCandidateFor,
}));
vi.mock('./afterHoursCallFacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./afterHoursCallFacts')>()),
  officeTheCallerGave: h.officeTheCallerGave,
}));

const floor = await import('./afterHoursTeardownFloor');
const { noteAfterHoursRecordsRequest, MEDICAL_RECORDS_DEPARTMENT_ID } = await import('./afterHoursRecordsRequest');
const { STAND_IN_FULL_NAME } = await import('./standInName');
const { recordLiveAction } = await import('./afterHoursAppointmentActions');

const GREETING =
  "AGENT: Thank you for calling Azul Vision. Our offices are currently closed. All calls are being recorded for quality assurance purposes. If this is a medical emergency, please hang up and dial 911. Otherwise, I'm happy to help — how may I assist you?";

const AFTER_HOURS_DEPARTMENT_ID = 8;

type RequestAnswer = { request?: string | null } | null;
type Asker = (transcript: string, retry?: unknown) => Promise<RequestAnswer>;
type HeardName = { firstName?: string | null; lastName?: string | null } | null;

let serial = 0;
async function sweep(
  transcript: string,
  opts: {
    /** What the request reader answers; a function for a sequence or a throw. */
    request?: RequestAnswer | Asker;
    /** The patient's name as the model read it from the recording (v239). */
    heard?: HeardName;
    /** A certain identity the call held. */
    identity?: { firstName: string; lastName: string; dateOfBirth?: string; personId?: string };
    /** A records request the escalation noted on the call (v190). */
    records?: boolean;
    /** Tool events on the call's timeline, before the hang-up. */
    timeline?: Array<{ tool: string; result: Record<string, unknown> }>;
    /** v300: what the agent did on the call with the on-call tools. */
    live?: { action: 'cancel' | 'confirm'; outcome: 'done' | 'not_done'; ids?: string[]; detail?: { handled?: Array<{ isoDate: string; begin: string | null }>; otherLive?: Array<{ id: string; isoDate: string; begin: string | null }> } } | Array<{ action: 'cancel' | 'confirm'; outcome: 'done' | 'not_done'; ids?: string[]; detail?: { handled?: Array<{ isoDate: string; begin: string | null }>; otherLive?: Array<{ id: string; isoDate: string; begin: string | null }> } }>;
  } = {},
) {
  const n = ++serial;
  const callSid = `CA${String(n).padStart(32, '0')}`;
  const callId = `synthetic-floor-hub-${n}`;
  floor.registerAfterHoursFloor({ callId, callSid, callerPhone: '+12025550100', dialedNumber: '+12025550199' }, 'no-ivr');
  if (opts.records) noteAfterHoursRecordsRequest(callSid);
  for (const e of opts.timeline ?? []) recordAzulToolEvent(callId, e.tool, {}, JSON.stringify(e.result), 1, { callSid });
  for (const l of opts.live ? [opts.live].flat() : []) recordLiveAction(callSid, l.action, l.outcome, l.ids, l.outcome === 'done' ? { ...l.detail, personId: 'p1' } : l.detail);
  if (opts.identity) h.verifiedIdentityFor.mockReturnValue({ ...opts.identity, certain: true });
  const askName = vi.fn(async () => opts.heard ?? null);
  const given = opts.request;
  const answer: Asker =
    typeof given === 'function'
      ? given
      : async () => (given === undefined ? { request: 'Wants to move an eye appointment.' } : given);
  const askRequest = vi.fn(answer);
  await floor.sweepAfterHoursUnfiledCall(callId, { transcript, askName, askRequest });
  expect(h.submitSimplifiedTicket.mock.calls.length).toBeLessThanOrEqual(1);
  return { payload: h.submitSimplifiedTicket.mock.calls[0]?.[0], askName, askRequest };
}

beforeEach(() => {
  h.getCallLogBySid.mockReset().mockResolvedValue(undefined);
  h.submitSimplifiedTicket.mockReset().mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
  h.lookupPatient.mockReset().mockResolvedValue({ patientFound: false, upcomingAppointments: [], pastAppointments: [] });
  h.confirmedClinicFor.mockReset().mockReturnValue(undefined);
  h.verifiedIdentityFor.mockReset().mockReturnValue(undefined);
  h.unconfirmedCandidateFor.mockReset().mockReturnValue(undefined);
  h.officeTheCallerGave.mockReset().mockResolvedValue(undefined);
});


const HUB = 9;
// 2026-10-06 (a Tuesday) 07:52 Pacific, VA-95009's clock time: before the
// office day ends, so the same-day branch is live.
const MORNING = new Date('2026-10-06T14:52:00Z');
const EVENING = new Date('2026-10-07T03:30:00Z'); // 20:30 Pacific

const ID = { firstName: 'Synthetic', lastName: 'Caller', dateOfBirth: '01/01/1950', personId: 'p1' };
const say = (...lines: string[]) => [GREETING, ...lines.flatMap((l) => [`CALLER: ${l}`, 'AGENT: Okay.'])].join('\n');
const at = (now: Date) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); };

describe('v300: the teardown floor files scheduling to the HVA Hub', () => {
  afterEach(() => vi.useRealTimers());

  it('VA-95009 shape: a Spanish new appointment, hung up before filing -> dept 9, 32/146', async () => {
    at(MORNING);
    const { payload } = await sweep(say('Hola, necesito una cita nueva para mi esposo.', 'Gracias.'), {
      identity: ID, request: { request: 'Quiere una cita nueva.' },
    });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestTypeId: 32, suggestedRequestReasonId: 146 });
    expect(payload.suggestedUrgent).toBeUndefined();
  });

  it.each([
    ['cancel', 'I need to cancel my appointment next week.', 'Wants to cancel an appointment next week.', 148],
    ['reschedule', 'I want to reschedule my appointment to another day.', 'Wants to reschedule an appointment.', 147],
    ['confirm', 'I am calling to confirm my appointment for Thursday.', 'Wants to confirm an appointment on Thursday.', 149],
  ])('%s, after hours -> dept 9, type 32', async (_k, line, sentence, reason) => {
    at(EVENING);
    const { payload } = await sweep(say(line), { identity: ID, request: { request: sentence } });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestTypeId: 32, suggestedRequestReasonId: reason });
  });

  it('a cancel of today\'s visit, in the morning, still goes to the Hub (R-030, not same-day)', async () => {
    at(MORNING);
    const { payload } = await sweep(say('I need to cancel my appointment today.'), { identity: ID, request: { request: 'Wants to cancel an appointment today.' } });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestTypeId: 32, suggestedRequestReasonId: 148 });
  });

  it('a same-day booking in the morning keeps After Hours (the 2026-10-02 ruling)', async () => {
    at(MORNING);
    const { payload } = await sweep(say('Can I get in today? I need to be seen today if possible.'), { identity: ID, request: { request: 'Wants to get in today if possible.' } });
    expect(payload.departmentId).toBe(AFTER_HOURS_DEPARTMENT_ID);
  });

  it('a same-day booking the reader reduced to a generic booking keeps After Hours (Codex P2 round 11 on #564)', async () => {
    at(MORNING);
    const { payload } = await sweep(say('Can I get in today? I need to be seen today if possible.'), { identity: ID, request: { request: 'Wants to make an appointment.' } });
    expect(payload.departmentId).toBe(AFTER_HOURS_DEPARTMENT_ID);
  });

  it('a cancel with an urgent-list symptom never goes to the Hub', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment next week, I suddenly lost vision in my right eye.'), { identity: ID, request: { request: 'Wants to cancel an appointment next week.' } });
    expect(payload.departmentId).toBe(AFTER_HOURS_DEPARTMENT_ID);
    expect(payload.suggestedRequestTypeId).not.toBe(32);
  });

  it('a NEW booking with an urgent-list symptom stays in After Hours (Codex P1 round 8 on #564)', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I want to make an appointment next week, I have severe eye pain.'), { identity: ID, request: { request: 'Wants a new appointment next week.' } });
    expect(payload.departmentId).toBe(AFTER_HOURS_DEPARTMENT_ID);
    expect(payload.suggestedRequestTypeId).not.toBe(32);
  });

  it('a surgery date keeps its exception', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to reschedule my cataract surgery.'), { identity: ID, request: { request: 'Wants to reschedule an appointment.' } });
    expect(payload.departmentId).not.toBe(HUB);
  });

  it('with no reader sentence, what the caller said is read', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment next week.'), { identity: ID, request: null });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestTypeId: 32, suggestedRequestReasonId: 148 });
  });

  it('a non-scheduling request is unchanged (dept 8)', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I ran out of my eye drops and need a refill.'), { identity: ID, request: { request: 'Needs a refill.' } });
    expect(payload.departmentId).toBe(AFTER_HOURS_DEPARTMENT_ID);
    expect(payload.suggestedRequestTypeId).not.toBe(32);
  });

  it('a records request still files to Medical Records', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need a copy of my records, and to reschedule my appointment.'), { identity: ID, records: true, request: { request: 'Wants records and to reschedule.' } });
    expect(payload.departmentId).toBe(MEDICAL_RECORDS_DEPARTMENT_ID);
  });
});

describe('v300: a cancel or confirm done on the call is not filed by the floor (R-030)', () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ['cancel', 'I need to cancel my appointment today.', 'Wants to cancel an appointment today.'],
    ['confirm', 'I am calling to confirm my appointment today.', 'Wants to confirm an appointment today.'],
  ] as const)('%s done live -> nothing filed', async (action, line, sentence) => {
    at(EVENING);
    const { payload } = await sweep(say(line), { identity: ID, request: { request: sentence }, live: { action, outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } } });
    expect(payload).toBeUndefined();
  });

  it('a cancel the tool could not do still files to the Hub, 32 / 148', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment next week.'), {
      identity: ID, request: { request: 'Wants to cancel an appointment next week.' }, live: { action: 'cancel', outcome: 'not_done' },
    });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestTypeId: 32, suggestedRequestReasonId: 148 });
  });

  it.each([
    ['cancel', 'I need to cancel my appointment next week.', 'Wants to cancel an appointment next week.'],
    ['confirm', 'I am calling to confirm my appointment for Thursday.', 'Wants to confirm an appointment on Thursday.'],
  ] as const)('%s: the first done live, the second not done -> the floor still files it (Hub 32 / 148-149)', async (action, line, sentence) => {
    at(EVENING);
    const { payload } = await sweep(say(line), {
      identity: ID, request: { request: sentence },
      live: [{ action, outcome: 'done', ids: ['appt-1'], detail: { handled: [], otherLive: [{ id: 'appt-9', isoDate: '2026-10-20', begin: '1500' }] } }, { action, outcome: 'not_done', ids: ['appt-2'] }],
    });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestTypeId: 32, suggestedRequestReasonId: action === 'cancel' ? 148 : 149 });
  });

  it('a done cancel whose own ticket was suppressed does not hide a later request the caller hung up on (Codex P1 #564)', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment today.', 'Also I need a refill of my drops.'), {
      identity: ID, request: { request: 'Wants to cancel an appointment today and needs a refill.' },
      timeline: [{ tool: 'create_ticket', result: { success: true, ticketCreated: false, callbackRequired: false, disposition: 'DF-04' } }],
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } },
    });
    expect(payload).toBeDefined();
  });
  it('a done cancel, then a separate question recorded as answered: the transcript is still read, so a refill after it is not lost (Codex P1 #564)', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment today.', 'What time do you open tomorrow?', 'And I need a refill of my drops.'), {
      identity: ID, request: { request: 'Wants to cancel an appointment today and asked the office hours.' },
      timeline: [
        { tool: 'create_ticket', result: { success: true, ticketCreated: false, callbackRequired: false, disposition: 'DF-04' } },
        { tool: 'record_answered_question', result: { success: true, ticketCreated: false, callbackRequired: false } },
      ],
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } },
    });
    expect(payload).toBeDefined();
  });
  it('a repeat failure about the appointment that already worked changes nothing: still nothing filed', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment today.'), {
      identity: ID, request: { request: 'Wants to cancel an appointment today.' },
      live: [{ action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } }, { action: 'cancel', outcome: 'not_done', ids: ['appt-1'] }],
    });
    expect(payload).toBeUndefined();
  });

  it('a cancel done live, then a request to cancel ANOTHER visit nobody tried: the floor files it', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment next week.'), {
      identity: ID, request: { request: 'Wants to cancel an appointment next week.' },
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [{ id: 'appt-9', isoDate: '2026-10-20', begin: '1500' }] } },
    });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestTypeId: 32, suggestedRequestReasonId: 148 });
  });

  it('the reader\'s sentence repeats the done cancel but the caller also named a second visit: the floor files it', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my 9:00 AM appointment today and my 2:00 PM appointment today.'), {
      identity: ID, request: { request: 'Wants to cancel the 9:00 AM appointment today.' },
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } },
    });
    expect(payload).toBeDefined(); // filed (a same-day request keeps its After Hours route); not swallowed by the done 9 AM cancel
  });

  it('a cancel done for one family member, then the same request for another patient: the floor files it', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment today at 9:00 AM.'), {
      identity: { ...ID, personId: 'p2' }, request: { request: 'Wants to cancel the 9:00 AM appointment today.' },
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } },
    });
    expect(payload).toBeDefined();
    // ... and its note never names the other patient's visit.
    expect(String((payload as any).additionalDetails)).not.toMatch(/DONE ON THE CALL/);
  });

  it('a cancel done live for the 9 AM visit today, then a request about yesterday\'s 9 AM visit: the floor files it', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment on October 5 at 9:00 AM.'), {
      identity: ID, request: { request: 'Wants to cancel the 9:00 AM appointment on October 5.' },
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } },
    });
    expect(payload).toBeDefined();
  });

  it('a cancel done live, then a refill asked for: the floor files it', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment today at 9:00 AM. Also I need a medication refill.'), {
      identity: ID, request: { request: 'Wants to cancel the 9:00 AM appointment today.' },
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [] } },
    });
    expect(payload).toBeDefined();
  });

  it('a cancel done live, and the request names that visit\'s own time: nothing filed', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I need to cancel my appointment at 9:00 AM.'), {
      identity: ID, request: { request: 'Wants to cancel the 9:00 AM appointment.' },
      live: { action: 'cancel', outcome: 'done', ids: ['appt-1'], detail: { handled: [{ isoDate: '2026-10-06', begin: '0900' }], otherLive: [{ id: 'appt-9', isoDate: '2026-10-20', begin: '1500' }] } },
    });
    expect(payload).toBeUndefined();
  });

  it('a confirm done live does not swallow a reschedule on the same call', async () => {
    at(EVENING);
    const { payload } = await sweep(say('I want to reschedule my appointment to another day.'), {
      identity: ID, request: { request: 'Wants to reschedule an appointment.' }, live: { action: 'confirm', outcome: 'done' },
    });
    expect(payload).toMatchObject({ departmentId: HUB, suggestedRequestReasonId: 147 });
  });
});
