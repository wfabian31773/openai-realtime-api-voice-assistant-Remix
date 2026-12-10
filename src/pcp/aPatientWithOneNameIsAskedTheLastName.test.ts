/**
 * v301 — A PATIENT WHO GIVES ONLY A FIRST NAME IS ASKED THE LAST NAME BEFORE
 * THE REQUEST FILES, AND THE TICKET CARRIES IT.
 *
 * THE CORPUS is the Daybook's close-to-close days 2026-12-07 and 2026-12-08:
 * 13 PCP-line tickets whose patient was never identified or whose name was
 * not captured. Read call by call against the tool payloads:
 *
 *   E  4  a patient calling for themselves answered "who am I speaking with"
 *         with a first name; the path asked the date of birth and filed, and
 *         the ticket read `<first name> Caller` (VA-95025, VA-95191,
 *         VA-94903, VA-94343 — on VA-94343 the last name came only after
 *         the filing).
 *   F  1  a patient whose first and last name were recorded in the patient
 *         fields, with no caller name, filed as `Unknown Caller` (VA-94811).
 *   -  8  not this: an office or relative on the wrong purpose (VA-94448,
 *         VA-95486), an office on a service inquiry with no patient flag
 *         (PCP-95155, PCP-95273), a handoff or a call that never filed
 *         (PCP-94704, PCP-94946, PCP-94775), an automated resolution
 *         (PCP-95490).
 *
 * This rescues 5 of the 13, 2.5 tickets a day. Fixtures are synthetic; the
 * SIDs and ticket numbers are the real calls, and nothing a caller said is in
 * this file.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// Not the lunch hour: transfers are off 12:00-12:59 Pacific.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-08T17:00:00Z'));
});
afterAll(() => {
  vi.useRealTimers();
});

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../server/db', () => ({ db: {} }));

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'PCP-90000' })),
  createTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'VA-90100' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { PcpDirector, patientNameOnTheTicket, OWN_LAST_NAME_PROMPT, pcpDirector, patientCallerNeedsALastName } = await import('./director');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

const noLunch = () => false;

/** E: a one-word name on the patient path, by ticket, call and recorded intake. */
const E_ONE_WORD: Array<[string, string, Record<string, unknown>]> = [
  ['VA-95025', 'CAddb6cb16733914749728b56301622265',
    { callPurpose: 'patient_caller', callerIsThePatient: true, requestIsAboutAPatient: true, callerName: 'Testa' }],
  ['VA-95191', 'CA9272a882b8039d90e659777f4044ca1f',
    { callPurpose: 'patient_caller', callerName: 'Testb', callerIsThePatient: true }],
  ['VA-94903', 'CAe340a6232a6acce71a721aaccae0e381',
    { callerName: 'Testc', callPurpose: 'schedule_appointment', patientFirstName: 'Testc', callerIsThePatient: true, requestIsAboutAPatient: true }],
  ['VA-94343', 'CAde0d8d1b958cf83c70cd13d392f6c558',
    { callPurpose: 'check_patient_scheduled', callerIsThePatient: true, requestIsAboutAPatient: true, callerName: 'Testd' }],
];

describe('E: a patient with a one-word name is asked the last name before the date of birth', () => {
  for (const [ticket, sid, intake] of E_ONE_WORD) {
    it(`${ticket} (${sid})`, () => {
      const d = new PcpDirector({ lunchClosure: noLunch });
      d.update(sid, intake as never);
      const q = d.next(sid).nextQuestion;
      expect(q?.field).toBe('patientLastName');
      expect(q?.prompt).toBe(OWN_LAST_NAME_PROMPT);
      expect(d.next(sid).intakeMissing).toContain('patientLastName');

      d.update(sid, { patientLastName: 'Synthetic' } as never);
      expect(d.next(sid).nextQuestion?.field).toBe('patientDob');
      d.update(sid, { patientDob: '1950-02-03', callbackNumber: '5005550006' } as never);
      expect(d.next(sid).intakeMissing).not.toContain('patientLastName');

      const name = patientNameOnTheTicket(d.get(sid) as never);
      expect(name.lastName).toBe('Synthetic');
      expect(name.firstName).not.toBe('Unknown');
    });
  }
});

describe('E, through the tools: the last name reaches the ticket', () => {
  it('VA-95025 (CAddb6cb16733914749728b56301622265)', async () => {
    const callId = 'CAddb6cb16733914749728b56301622265-agent';
    const agent = createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
      callId,
      callSid: 'CAddb6cb16733914749728b56301622265',
      callerPhone: '+15005550006',
    } as never);
    const afterName = await call(agent, 'record_pcp_intake', {
      callPurpose: 'patient_caller', callerIsThePatient: true, requestIsAboutAPatient: true, callerName: 'Testa',
    });
    expect(afterName.nextQuestion?.field).toBe('patientLastName');
    expect(afterName.nextQuestion?.prompt).toBe(OWN_LAST_NAME_PROMPT);
    const afterLast = await call(agent, 'record_pcp_intake', { patientLastName: 'Synthetic' });
    expect(afterLast.nextQuestion?.field).toBe('patientDob');
    const done = await call(agent, 'record_pcp_intake', { patientDob: '1950-02-03' });
    expect(done.nextQuestion).toBeUndefined();
    await call(agent, 'create_pcp_task', { narrative: 'Patient request.', callerStatedARequest: true });
    expect(ticketing.createTicket).toHaveBeenCalledTimes(1);
    const payload = (ticketing.createTicket.mock.calls as any[])[0][0];
    expect(payload).toMatchObject({ patientFirstName: 'Testa', patientLastName: 'Synthetic' });
    pcpDirector.clear(callId);
  });
});

describe('F: a patient recorded only in the patient fields files under that name', () => {
  it('VA-94811 (CA5648bc3494c7b53df9b5a35767ff67f6)', () => {
    const name = patientNameOnTheTicket({
      callPurpose: 'cancel_appointment',
      callerIsThePatient: true,
      requestIsAboutAPatient: true,
      patientFirstName: 'Teste',
      patientLastName: 'Synthetic',
      patientDob: '1950-02-03',
    } as never);
    expect(name).toMatchObject({ firstName: 'Teste', lastName: 'Synthetic' });
  });
});

describe('the guards', () => {
  it('a whole name is never asked again', () => {
    const d = new PcpDirector({ lunchClosure: noLunch });
    d.update('g1', { callPurpose: 'patient_caller', callerIsThePatient: true, callerName: 'Test Synthetic' } as never);
    expect(d.next('g1').nextQuestion?.field).toBe('patientDob');
    expect(patientNameOnTheTicket(d.get('g1') as never)).toMatchObject({ firstName: 'Test', lastName: 'Synthetic' });
  });

  it('a caller who said they are not the patient is asked the patient\'s name, as before', () => {
    const d = new PcpDirector({ lunchClosure: noLunch });
    d.update('g2', { callPurpose: 'patient_caller', callerIsThePatient: false, callerName: 'Relative' } as never);
    const q = d.next('g2').nextQuestion;
    expect(q?.field).toBe('patientFirstName');
    expect(q?.prompt).not.toBe(OWN_LAST_NAME_PROMPT);
  });

  it('the rule itself: one word on a caller who may be the patient, nothing else', () => {
    expect(patientCallerNeedsALastName({ callerName: 'Testh', callerIsThePatient: true } as never)).toBe(true);
    expect(patientCallerNeedsALastName({ callerName: 'Testh' } as never)).toBe(false);
    expect(patientCallerNeedsALastName({ callerName: 'Testh', callerIsThePatient: false } as never)).toBe(false);
    expect(patientCallerNeedsALastName({ callerName: 'Testh', callerIsThePatient: true, patientLastName: 'Synthetic' } as never)).toBe(false);
    expect(patientCallerNeedsALastName({ callerName: 'Test Synthetic', callerIsThePatient: true } as never)).toBe(false);
    expect(patientCallerNeedsALastName({} as never)).toBe(false);
  });

  it('a professional is not asked for their own last name', () => {
    const d = new PcpDirector({ lunchClosure: noLunch });
    d.update('g3', { callPurpose: 'service_inquiry', callerName: 'Officeperson', callerOrganization: 'Example Clinic' } as never);
    expect(d.next('g3').intakeMissing).not.toContain('patientLastName');
  });

  it('a question about the practice asks no last name', () => {
    const d = new PcpDirector({ lunchClosure: noLunch });
    d.update('g4', { callPurpose: 'service_inquiry', callerIsThePatient: true, callerName: 'Testf', requestIsAboutAPatient: false } as never);
    expect(d.next('g4').intakeMissing).not.toContain('patientLastName');
  });

  it('a caller who has not said they are the patient is not filed under the patient fields\' surname (Codex P1 on #566)', () => {
    const name = patientNameOnTheTicket({
      callPurpose: 'patient_caller',
      callerName: 'Testg',
      patientLastName: 'Person',
    } as never);
    expect(name).toMatchObject({ firstName: 'Testg', lastName: 'Caller' });
    const d = new PcpDirector({ lunchClosure: noLunch });
    d.update('g5', { callPurpose: 'patient_caller', callerName: 'Testg' } as never);
    expect(d.next('g5').intakeMissing, 'and is not asked a surname the ticket would not use').not.toContain('patientLastName');
  });

  it('a patient whose patient fields name them differently is filed under that surname, not asked it again (Codex P2 on #566)', () => {
    const state = {
      callPurpose: 'patient_caller',
      callerIsThePatient: true,
      callerName: 'Testi',
      patientFirstName: 'Testington',
      patientLastName: 'Synthetic',
    };
    expect(patientCallerNeedsALastName(state as never)).toBe(false);
    expect(patientNameOnTheTicket(state as never)).toMatchObject({ firstName: 'Testi', lastName: 'Synthetic' });
  });
});
