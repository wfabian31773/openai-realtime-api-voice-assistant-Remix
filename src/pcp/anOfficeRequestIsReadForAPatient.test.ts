/**
 * v310 — AN OFFICE'S REQUEST IS READ FOR "ABOUT ONE PATIENT?" BEFORE IT FILES.
 *
 * THE CORPUS, the Daybooks of Tue 2026-12-08 and Wed 2026-12-09: PCP tickets
 * from an office or business, purpose `service_inquiry`, with no patient on
 * them and the patient never asked. On every call the intake ran purpose, then
 * the caller's name, then answered "The intake has nothing more to ask", and
 * the model filed. `requestIsAboutAPatient` was never sent. Named failures:
 *
 *   PCP-95155  a referring office wants "a report"; no patient, no report named
 *   PCP-95273  an office wants someone about a pre-op order; no patient asked
 *   PCP-95770  a health center wants a medication clarification
 *   PCP-95878  a caller wants a patient to see a specialist; no patient asked
 *   PCP-95922  a business caller wants a prescription; no patient asked
 *   PCP-95937  an office about a pre-op clearance; the model's own narrative
 *              said "about a specific patient", and still no name was asked
 *
 * (VA-95486, also on the Daybook's list, went down the patient path and is a
 * different shape; not this.)
 *
 * The SIDs and ticket numbers are real; every word below is synthetic.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

// Not the lunch hour: transfers are off 12:00-12:59 Pacific.
const NOT_LUNCH = new Date('2026-12-09T18:00:00Z');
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

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'PCP-90000' })),
  createTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'VA-90100' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { pcpDirector } = await import('./director');
const { aboutAPatientUnread } = await import('./whoIsTheRequestAbout');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

let n = 0;
function agentFor(sid: string) {
  const callId = `${sid}-${++n}`;
  return {
    callId,
    agent: createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
      callId,
      callSid: sid,
      callerPhone: '+15005550006',
    } as never),
  };
}

const OFFICE = { callerName: 'Test Assistant', callerOrganization: 'Example Family Practice' };

const CORPUS: Array<[ticket: string, sid: string, facility?: string]> = [
  ['PCP-95155', 'CA6671c860c17ceaea1dc431e90a447fab', 'referring_provider'],
  ['PCP-95273', 'CA42ea34081e1c00f5598b26dab41aac0d'],
  ['PCP-95770', 'CA5061f059e8c2e403dfab5b7a18004a38'],
  ['PCP-95878', 'CA7292399aea9b4c2a44b29ec2b6a25d52'],
  ['PCP-95922', 'CAa59b48a7a6ff09fbcfb0a260c1c4287c'],
  ['PCP-95937', 'CA614d8aadbd06d4e12ffb506d7b138ea2'],
];

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  ticketing.createPcpTicket.mockClear();
});

describe('the corpus: the done-intake reply asks for the read before it says file', () => {
  it.each(CORPUS)('%s (%s)', async (_ticket, sid, facility) => {
    const { agent, callId } = agentFor(sid);
    await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
    const done = await call(agent, 'record_pcp_intake', {
      ...OFFICE,
      ...(facility ? { callerFacilityType: facility } : {}),
    });
    // The dead end the model filed from, now asking for the read first.
    expect(done.nextStep).toBe('connect_answer_or_file');
    expect(done.guidance).not.toMatch(/nothing more to ask/);
    expect(done.guidance).toMatch(/first call record_pcp_intake with requestIsAboutAPatient: true if it concerns one specific patient/);
    expect(done.guidance.indexOf('requestIsAboutAPatient')).toBeLessThan(done.guidance.indexOf('do one of these'));
    // A returned question is asked and waited on, not filed past (Codex P2 on #575, round 3).
    expect(done.guidance).toMatch(/ask it and wait for the answer: do nothing else on this turn\./);
    expect(done.guidance).not.toMatch(/Do one of these on this turn/);
    // A true read runs v235: the patient's name, then the date of birth.
    const read = await call(agent, 'record_pcp_intake', { requestIsAboutAPatient: true });
    expect(read.nextQuestion?.field).toBe('patientFirstName');
    const named = await call(agent, 'record_pcp_intake', { patientFirstName: 'Test', patientLastName: 'Patient' });
    expect(named.nextQuestion?.field).toBe('patientDob');
    pcpDirector.clear(callId);
  });
});

describe('a caller who has asked only for a person (Codex P2 on #575)', () => {
  it('the step itself says so, wherever it is used', async () => {
    const { ABOUT_A_PATIENT_STEP, ABOUT_A_PATIENT_STEP_NO_TRANSFER } = await import('./refusals');
    expect(ABOUT_A_PATIENT_STEP_NO_TRANSFER).toMatch(/^If they have said what they need, first call/);
    expect(ABOUT_A_PATIENT_STEP_NO_TRANSFER).toMatch(/do not send it until they say what they need; go straight to the steps below\./);
    // A transfer is open: an ask for a person skips the read, need or no need.
    expect(ABOUT_A_PATIENT_STEP).toMatch(/^If the caller has asked to speak to a person, skip this read entirely, even if they also said what they need/);
    expect(ABOUT_A_PATIENT_STEP).toMatch(/call handoff_to_pcp\. Otherwise, if they have said what they need, first call record_pcp_intake/);
  });
});

describe('the person-only path is never gated on the read (Codex P2 on #575)', () => {
  it('the steps follow the read unconditionally', async () => {
    const { agent, callId } = agentFor('CAv310steps00000000000000000000000');
    await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
    const done = await call(agent, 'record_pcp_intake', OFFICE);
    expect(done.guidance).not.toMatch(/If it returns no question/);
    expect(done.guidance).toMatch(/do nothing else on this turn\. When no question is waiting for an answer, do one of these\./);
    pcpDirector.clear(callId);
  });
});

/**
 * REVIEW OF #575: AN OFFICE THAT ASKS FOR A PERSON AND STATES ITS NEED IN THE
 * SAME TURN GOES TO THE TRANSFER, NOT TO THE PATIENT QUESTIONS.
 *
 * `callerRequestedHuman` only latches inside `handoff_to_pcp`. A read sent
 * first would have asked the patient's name, then date of birth, before the
 * dial (v200/v235: a caller headed for a person is never held on a date of
 * birth). 251 of the 465 calls the first draft put under the read ended in a
 * live transfer over 2026-11-16..12-09.
 */
describe('an office that asks for a person and states its need in one turn', () => {
  it('with a transfer open, the reply skips the read and the call goes to the transfer with no name or DOB asked', async () => {
    const { agent, callId } = agentFor('CAv310person0000000000000000000000');
    await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
    const done = await call(agent, 'record_pcp_intake', OFFICE);
    expect(done.transferOnAsk).toBe(true);
    expect(done.nextQuestion).toBeUndefined();
    const skip = done.guidance.indexOf('If the caller has asked to speak to a person, skip this read entirely');
    expect(skip).toBeGreaterThanOrEqual(0);
    expect(skip).toBeLessThan(done.guidance.indexOf('first call record_pcp_intake with requestIsAboutAPatient'));
    expect(done.guidance).toMatch(/If the caller asked to speak to a person, call handoff_to_pcp now/);

    // The model follows the skip: straight to the transfer, no read sent.
    const ask = await call(agent, 'handoff_to_pcp', {
      narrative: 'Caller asked to speak to someone in the office about a synthetic request.',
      urgency: 'normal',
      callerStatedARequest: true,
    });
    // The transfer path (its queue warning), not a refusal and not a filed ticket.
    expect(ask.error).toBe('queue_choice');
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
    const after = pcpDirector.next(callId);
    expect(after.handoffEligible).toBe(true);
    // No patient name or date of birth is waiting in front of the dial.
    expect(after.nextQuestion?.field).not.toBe('patientFirstName');
    expect(after.nextQuestion?.field).not.toBe('patientLastName');
    expect(after.nextQuestion?.field).not.toBe('patientDob');
    expect(pcpDirector.get(callId).requestIsAboutAPatient).toBeUndefined();
    pcpDirector.clear(callId);
  });

  it('an office that then declines the queue is read before it files (Codex P2 on #575)', async () => {
    const { agent, callId } = agentFor('CAv310decline00000000000000000000');
    await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
    await call(agent, 'record_pcp_intake', OFFICE);
    const args = { narrative: 'Caller asked to speak to someone in the office about a synthetic request.', urgency: 'normal', callerStatedARequest: true };
    expect((await call(agent, 'handoff_to_pcp', args)).error).toBe('queue_choice');
    const declined = await call(agent, 'handoff_to_pcp', { ...args, callerAcceptedQueue: false });
    expect(declined.error).toBe('queue_choice_declined');
    expect(declined.guidance).toMatch(/Before you collect anything else: if they have said what they need, first call record_pcp_intake with requestIsAboutAPatient/);
    const read = await call(agent, 'record_pcp_intake', { requestIsAboutAPatient: true });
    expect(read.nextQuestion?.field).toBe('patientFirstName');
    pcpDirector.clear(callId);
  });

  it('a declined queue after the read was already given carries no second read', async () => {
    const { agent, callId } = agentFor('CAv310declread000000000000000000');
    await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
    await call(agent, 'record_pcp_intake', { ...OFFICE, requestIsAboutAPatient: false });
    const args = { narrative: 'Caller asked to speak to someone in the office about a synthetic request.', urgency: 'normal', callerStatedARequest: true };
    await call(agent, 'handoff_to_pcp', args);
    const declined = await call(agent, 'handoff_to_pcp', { ...args, callerAcceptedQueue: false });
    expect(declined.error).toBe('queue_choice_declined');
    expect(declined.guidance).not.toMatch(/requestIsAboutAPatient/);
    pcpDirector.clear(callId);
  });

  it('with no transfer open (lunch), nothing is dialled, so a stated need is still read', async () => {
    vi.setSystemTime(new Date('2026-12-09T20:30:00Z')); // 12:30 Pacific
    try {
      const { agent, callId } = agentFor('CAv310lunch00000000000000000000000');
      await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
      const done = await call(agent, 'record_pcp_intake', OFFICE);
      expect(done.transferOnAsk).not.toBe(true);
      expect(done.guidance).not.toMatch(/skip this read entirely/);
      expect(done.guidance).toMatch(/If they have said what they need, first call record_pcp_intake with requestIsAboutAPatient/);
      pcpDirector.clear(callId);
    } finally {
      vi.setSystemTime(NOT_LUNCH);
    }
  });
});

/**
 * REVIEW OF #575: ONLY `service_inquiry` IS READ. The other no-patient purposes
 * are about the practice (a provider, a plan, a rep, a survey) and file as on
 * main, without the read.
 */
describe('purposes about the practice file without the read', () => {
  it.each([
    'provider_information',
    'plan_participation',
    'pharmaceutical_representative',
    'new_patient_survey',
    'accessibility_survey',
  ])('%s: no read in the reply, and it files', async (purpose) => {
    const { agent, callId } = agentFor(`CAv310${purpose}`.padEnd(34, '0').slice(0, 34));
    await call(agent, 'record_pcp_intake', { callPurpose: purpose });
    const done = await call(agent, 'record_pcp_intake', OFFICE);
    expect(aboutAPatientUnread(pcpDirector.get(callId))).toBe(false);
    if (done.guidance) {
      expect(done.guidance).not.toMatch(/requestIsAboutAPatient/);
      expect(done.guidance).toMatch(/^The intake has nothing more to ask/);
    }
    expect(done.nextQuestion?.field).not.toBe('patientFirstName');
    const filed = await call(agent, 'create_pcp_task', { narrative: 'Synthetic practice question.', callerStatedARequest: true });
    expect(filed.success).toBe(true);
    expect(ticketing.createPcpTicket).toHaveBeenCalledTimes(1);
    pcpDirector.clear(callId);
  });
});

describe('what does not change', () => {
  it('a false read gets the done-intake reply as on main, with nothing asked', async () => {
    const { agent, callId } = agentFor('CAv310false00000000000000000000000');
    await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
    const done = await call(agent, 'record_pcp_intake', { ...OFFICE, requestIsAboutAPatient: false });
    expect(done.guidance).toMatch(/^The intake has nothing more to ask/);
    expect(done.guidance).not.toMatch(/requestIsAboutAPatient/);
    pcpDirector.clear(callId);
  });

  it('a filing without the read still files (nothing is refused)', async () => {
    const { agent, callId } = agentFor('CAv310files00000000000000000000000');
    await call(agent, 'record_pcp_intake', { callPurpose: 'service_inquiry' });
    await call(agent, 'record_pcp_intake', OFFICE);
    const filed = await call(agent, 'create_pcp_task', { narrative: 'Synthetic office request.', callerStatedARequest: true });
    expect(filed.success).toBe(true);
    expect(ticketing.createPcpTicket).toHaveBeenCalledTimes(1);
    pcpDirector.clear(callId);
  });

  it.each([
    ['a patient on the phone', { callPurpose: 'patient_caller' }],
    ['a caller who is the patient', { callPurpose: 'service_inquiry', callerIsThePatient: true }],
    ['a purpose that already asks for the patient', { callPurpose: 'patient_medical_records_request' }],
    ['a pharmacy (v291)', { callPurpose: 'service_inquiry', callerFacilityType: 'pharmacy' }],
    ['a patient already named', { callPurpose: 'service_inquiry', patientFirstName: 'Test' }],
    ['an explicit false', { callPurpose: 'service_inquiry', requestIsAboutAPatient: false }],
    ['an explicit true', { callPurpose: 'service_inquiry', requestIsAboutAPatient: true }],
    ['no purpose yet', {}],
    ['a caller who named no organisation or facility (Codex P2 on #575)', { callPurpose: 'service_inquiry', callerName: 'Test Caller' }],
    ['provider_information (review of #575)', { callPurpose: 'provider_information' }],
    ['plan_participation (review of #575)', { callPurpose: 'plan_participation' }],
    ['a pharmaceutical representative (review of #575)', { callPurpose: 'pharmaceutical_representative' }],
    ['a survey (review of #575)', { callPurpose: 'new_patient_survey' }],
  ] as const)('%s is not asked for the read', (label, state) => {
    const org = label.startsWith('a caller who named no') ? {} : { callerOrganization: 'Example Family Practice' };
    expect(aboutAPatientUnread({ toolFailures: {}, ...org, ...state } as never)).toBe(false);
  });

  it('an office on service_inquiry with no read is', () => {
    expect(aboutAPatientUnread({ toolFailures: {}, callPurpose: 'service_inquiry', ...OFFICE } as never)).toBe(true);
  });
});
