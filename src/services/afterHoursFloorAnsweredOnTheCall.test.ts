/**
 * v290 — the after-hours teardown floor files nothing when the request reader
 * says the agent already answered the caller on the call.
 *
 * v276 (operator, 2026-11-26): "We shouldnt be filing tickets unless we can
 * identify the patient and there is a valid request." The A0 exit catches an
 * answered question only when the agent called `record_answered_question`.
 * The Daybook of 2026-12-04 scored two after-hours tickets "should not exist:
 * question answered on the call", both filed by this floor after the agent
 * read an appointment time and an office address out of `lookup_schedule`
 * and the caller hung up:
 *   VA-93517  CA9d1b3fa763c309d24c5b528dc6bf61cd  appointment time
 *   VA-93536  CA09f268b2bed0391ea44a4c55540bc101  office address
 *
 * The SIDs and ticket numbers are real; every word below is synthetic.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
const { recordAzulToolEvent } = await import('./toolTimeline');

const GREETING =
  'AGENT: Thank you for calling Azul Vision. Our offices are currently closed. If this is a medical emergency, please hang up and dial 911. Am I speaking with Mara?';

const CORPUS = [
  {
    ticket: 'VA-93517',
    sid: 'CA9d1b3fa763c309d24c5b528dc6bf61cd',
    lines: ['CALLER: Yes.', 'AGENT: What can I help you with?', 'CALLER: What time is my appointment today?', 'AGENT: You are at eight forty this morning at the Sample office. Anything else?'],
    request: 'Asking what time the appointment is.',
  },
  {
    ticket: 'VA-93536',
    sid: 'CA09f268b2bed0391ea44a4c55540bc101',
    lines: ['CALLER: Yes.', 'AGENT: What can I help you with?', 'CALLER: I need the address of the office for tomorrow.', 'AGENT: It is on Sample Avenue, suite one hundred. Anything else?', 'CALLER: No, thank you.'],
    request: 'Asking for the office address.',
  },
];

let serial = 0;
async function sweep(sid: string, lines: string[], answer: { request: string; answeredOnTheCall?: unknown }, failedFiling = false) {
  const callId = `synthetic-floor-answered-${++serial}`;
  floor.registerAfterHoursFloor({ callId, callSid: sid, callerPhone: '+12025550100', dialedNumber: '+12025550199' }, 'no-ivr');
  if (failedFiling) recordAzulToolEvent(callId, 'create_ticket', {}, JSON.stringify({ success: false, error: 'timeout' }), 5, { callSid: sid });
  h.verifiedIdentityFor.mockReturnValue({ firstName: 'Mara', lastName: 'Quill', dateOfBirth: '01/02/1950', certain: true });
  const askRequest = vi.fn(async () => answer as { request: string; answeredOnTheCall?: boolean });
  await floor.sweepAfterHoursUnfiledCall(callId, { transcript: [GREETING, ...lines].join('\n'), askName: vi.fn(async () => null), askRequest });
  return { payload: h.submitSimplifiedTicket.mock.calls[0]?.[0], askRequest };
}

beforeEach(() => {
  h.getCallLogBySid.mockReset().mockResolvedValue(undefined);
  h.submitSimplifiedTicket.mockReset().mockResolvedValue({ success: true, ticketNumber: 'VA-FLOOR-1' });
  h.lookupPatient.mockReset().mockResolvedValue(null);
  h.confirmedClinicFor.mockReset().mockReturnValue(undefined);
  h.verifiedIdentityFor.mockReset().mockReturnValue(undefined);
  h.unconfirmedCandidateFor.mockReset().mockReturnValue(undefined);
  h.officeTheCallerGave.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('v290: a question answered on the call is not a valid request', () => {
  for (const c of CORPUS) {
    it(`${c.ticket} ${c.sid}: not filed when the reader says it was answered`, async () => {
      const { payload, askRequest } = await sweep(c.sid, c.lines, { request: c.request, answeredOnTheCall: true });
      expect(askRequest).toHaveBeenCalledTimes(1);
      expect(payload).toBeUndefined();
      expect(console.info).toHaveBeenCalledWith(`[AFTER-HOURS FLOOR] ${c.sid}: not filed — the caller's question was answered on the call`);
    });

    it(`${c.ticket}: a filing the agent attempted and lost still falls back to the floor (Codex P2 on #552, round 5)`, async () => {
      const { payload } = await sweep(c.sid, c.lines, { request: c.request, answeredOnTheCall: true }, true);
      expect(payload?.patientFullName).toBe('Mara Quill');
    });

    it(`${c.ticket}: files as main does when the flag is false, missing or not a literal true`, async () => {
      for (const flag of [false, undefined, 'true']) {
        h.submitSimplifiedTicket.mockClear();
        const { payload } = await sweep(c.sid, c.lines, { request: c.request, answeredOnTheCall: flag });
        expect(payload?.patientFullName).toBe('Mara Quill');
      }
    });
  }
});
