/**
 * v308 — THE PCP LOOKUP, WHEN THE CALLER IS THE PATIENT (VA-95838, VA-95820).
 *
 * 1. The caller's own number goes to the lookup only when they said they are
 *    the patient, and always with `requireDobOnPhone`. A professional asking
 *    about somebody else never keys the lookup with their own number.
 * 2. A phone match the stated date of birth and first name confirmed is read
 *    like a name-and-date-of-birth match, and is the ONE case in which the
 *    agent may say the number is on their record (`matched_on`).
 * 3. An identified patient whose chart holds nothing at all is not told "no
 *    appointments": the record is called empty and the request is taken.
 * 4. The prompt forbids "matches what we have on file" without that field.
 *
 * Every fixture is invented. No production caller appears here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const lookupPatient = vi.fn();

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../shared/schema', () => ({ callLogs: {} }));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: { lookupPatient, lookupByNameAndDOB: vi.fn() },
}));

const { createPcpAgent, buildPcpPrompt, PHONE_ON_FILE_RULE } = await import('../agents/pcpAgent');
const { pcpDirector } = await import('./director');

let n = 0;
const CALLER_PHONE = '+17605550308';
const PATIENT = { patientFirstName: 'Testa', patientLastName: 'Kintero', patientDob: '1950-04-05' };
const APPT = { date: 'Thursday, December 10', isoDate: '2026-12-10', startTime: '0900', location: 'Example Office', provider: 'Example Surgeon, MD', type: 'Consult', status: 'Active' };

const call = async (agent: any, name: string, args: unknown) => {
  const t = agent.tools.find((tool: any) => tool.name === name);
  const raw = await t.invoke({} as any, JSON.stringify(args));
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return parsed?.result ?? parsed;
};

async function lookupAs(ctx: unknown, callerIsThePatient: boolean | undefined) {
  const callId = `pcp-own-number-${++n}`;
  const agent = createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }), {
    callId, callSid: `CA${callId}`, callerPhone: CALLER_PHONE,
  } as any);
  pcpDirector.update(callId, {
    callPurpose: 'check_patient_scheduled',
    callerName: 'Testa Kintero',
    callbackNumber: CALLER_PHONE,
    ...(callerIsThePatient === undefined ? {} : { callerIsThePatient }),
  } as any);
  lookupPatient.mockResolvedValue(ctx);
  return call(agent, 'lookup_patient_appointments', PATIENT);
}

const found = (over: Record<string, unknown>) => ({
  patientFound: true, upcomingAppointments: [APPT], pastAppointments: [], totalAppointmentsFound: 1,
  scheduleReadStatus: 'available', identity: { unique: true, candidateCount: 1, candidates: [] }, ...over,
});

beforeEach(() => lookupPatient.mockReset());

describe('the caller\'s own number keys the lookup only when they are the patient', () => {
  it('callerIsThePatient: the number is passed, with the date of birth required to match', async () => {
    await lookupAs(found({ matchedBy: 'name_and_dob' }), true);
    expect(lookupPatient.mock.calls[0][0]).toMatchObject({ phone: CALLER_PHONE, requireDobOnPhone: true });
  });

  it('a professional (or nobody said) — no phone, exactly as before', async () => {
    await lookupAs(found({ matchedBy: 'name_and_dob' }), undefined);
    expect(lookupPatient.mock.calls[0][0].phone).toBeUndefined();
    expect(lookupPatient.mock.calls[0][0].requireDobOnPhone).toBeUndefined();
    await lookupAs(found({ matchedBy: 'name_and_dob' }), false);
    expect(lookupPatient.mock.calls[1][0].phone).toBeUndefined();
  });
});

describe('a phone match the date of birth confirmed', () => {
  it('is read, and says it was matched on the caller\'s number and date of birth', async () => {
    const r = await lookupAs(found({ matchedBy: 'phone', dobConfirmedOnPhoneMatch: true, identityUnconfirmed: false }), true);
    expect(r.suppressed).toBeUndefined();
    expect(r.upcomingAppointments).toHaveLength(1);
    expect(r.matched_on).toBe('caller_number_and_dob');
  });

  it('a phone match WITHOUT the date-of-birth confirmation is still withheld', async () => {
    const r = await lookupAs(found({ matchedBy: 'phone', identityUnconfirmed: true }), true);
    expect(r.suppressed).toBe('not_name_and_dob');
    expect(r.matched_on).toBeUndefined();
  });

  it('a name-and-date-of-birth match never claims the number matched', async () => {
    const r = await lookupAs(found({ matchedBy: 'name_and_dob' }), true);
    expect(r.matched_on).toBeUndefined();
  });

  it('a sibling chart reports how many charts are on file', async () => {
    const r = await lookupAs(found({ matchedBy: 'name_and_dob', chartsOnFile: 2 }), true);
    expect(r.charts_on_file).toBe(2);
  });
});

describe('an empty chart is not "no appointments"', () => {
  it('identified, read fine, nothing at all on the chart: cannot SEE one, take the request', async () => {
    const r = await lookupAs(found({ matchedBy: 'name_and_dob', upcomingAppointments: [], totalAppointmentsFound: 0 }), true);
    expect(r.appointment_access).toBe('empty_chart');
    expect(r.has_upcoming_appointments).toBeNull();
    expect(r.scheduling_action).toBe('request_schedule_review');
    expect(r.appointment_instruction).toMatch(/Do NOT tell the caller they have no appointment/);
    expect(r.appointment_instruction).toMatch(/can't see an appointment under that name/);
  });

  it('control: past visits and nothing upcoming is still a real "nothing booked"', async () => {
    const r = await lookupAs(found({ matchedBy: 'name_and_dob', upcomingAppointments: [], pastAppointments: [APPT], totalAppointmentsFound: 1 }), true);
    expect(r.appointment_access).toBe('available');
    expect(r.has_upcoming_appointments).toBe(false);
  });

  it('control: an unreadable schedule stays "unavailable", not empty', async () => {
    const r = await lookupAs(found({ matchedBy: 'name_and_dob', upcomingAppointments: [], totalAppointmentsFound: 0, scheduleReadStatus: 'unavailable' }), true);
    expect(r.appointment_access).toBe('unavailable');
  });
});

describe('"matches the number I have on file"', () => {
  it('the prompt says the seeded number is caller ID and forbids the claim without the tool field', () => {
    const p = buildPcpPrompt({ callerPhone: CALLER_PHONE } as any);
    expect(p).toContain(PHONE_ON_FILE_RULE);
    expect(PHONE_ON_FILE_RULE).toMatch(/caller ID, not a chart number/);
    expect(PHONE_ON_FILE_RULE).toMatch(/matched_on "caller_number_and_dob"/);
  });
});
