/**
 * RECORDS REQUESTS NEVER RING THE ON-CALL — v190.
 *
 * Operator ruling, 2026-11-09: "no, records requests never ring the on-call."
 *
 * The corpus is ticket #73052 (VA-82150), two calls from one provider's office
 * on Saturday 2026-11-07, both asking for a patient's medical records:
 *
 *   CAbccc433f0627622f50d32ff4abd7cec8 (136 s): the office said "Doctor's
 *     office slash clinic", the gate sanctioned it as a provider call and the
 *     on-call phone rang 47 s and was declined. The agent then asked the
 *     CALLER's own last name and date of birth as if they were the patient,
 *     the model wrote "not provided - caller provider's office" for the date,
 *     the refusal that followed was spoken as "I'm having a technical issue",
 *     and the caller rang back.
 *   CAe8f5c1f0daedc324c21dc244dce7832d (81 s): rang the on-call phone again
 *     (24 s, no answer); the caller hung up and the teardown floor filed
 *     VA-82150 to After Hours with no requester. When staff moved it to
 *     Medical Records the case opened on the patient's 15-day clock — the
 *     ticketing app's deliberate rule for an unstated requester.
 *
 * Driven through the REAL registry, factory and floor (the v90 rule: a sweep
 * imported apart from its factory can read another copy of the per-call
 * state). Synthetic names and numbers only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { LiveTool } from '../runtime/agentBinding';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
  process.env.OPENAI_API_KEY ||= 'test-unused';
});

const h = vi.hoisted(() => ({
  getCallLogBySid: vi.fn(),
  submitSimplifiedTicket: vi.fn(),
  checkOpenTickets: vi.fn(),
  lookupByPhone: vi.fn(),
}));
vi.mock('../../server/db', () => ({ db: {} }));
// v276: the after-hours floor files only a request the reader confirms. This
// suite is about what the floor files, so the reader confirms one; the reader
// itself is tested in afterHoursFloorFilesOnlyARequest.test.ts.
vi.mock('../runtime/requestFromTheRecording', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime/requestFromTheRecording')>()),
  askModelForTheRequest: async () => ({ request: 'Wants help with an eye medication refill.' }),
}));
// v276: the floor files under the stand-in name only for a records request,
// so these suites give it the patient's name the recording would yield; the
// name reader itself is tested in theNameFromTheRecording.test.ts.
vi.mock('../runtime/nameFromTheRecording', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime/nameFromTheRecording')>()),
  nameFromTheRecording: async () => ({ firstName: 'Synthetic', lastName: 'Patient' }),
}));
vi.mock('../../server/storage', () => ({ storage: { getCallLogBySid: h.getCallLogBySid } }));
vi.mock('../services/syncAgentService', () => ({
  SyncAgentService: {
    submitSimplifiedTicket: h.submitSimplifiedTicket,
    createTicketFromAgentInput: async () => ({ success: true, ticketNumber: 'VA-SYNTHETIC' }),
    checkOpenTickets: h.checkOpenTickets,
    requiresCallback: () => true,
  },
}));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: {
    lookupByPhone: h.lookupByPhone,
    lookupPatient: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [] }),
    lookupByNameAndDOB: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [] }),
    formatContextForAgent: () => '',
  },
}));
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));

const { defaultLaneSource } = await import('../runtime/laneRegistry');
const { runLaneTeardownFloor } = await import('../runtime/pcpFloor');
const { recordCallerSpeech } = await import('../services/symptomCorroboration');
const { judgeEscalation, RECORDS_REQUEST } = await import('../services/afterHoursEscalationGate');
const { FLOOR_RECORDS_NOTE } = await import('../services/afterHoursTeardownFloor');
const { resetGateAttempts } = await import('../tools/gateAttempts');

let serial = 0;
beforeEach(() => {
  resetGateAttempts();
  h.getCallLogBySid.mockReset().mockResolvedValue(undefined);
  h.submitSimplifiedTicket.mockReset().mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
  h.checkOpenTickets.mockReset().mockResolvedValue([]);
  h.lookupByPhone.mockReset().mockResolvedValue({ patientFound: false, upcomingAppointments: [], pastAppointments: [] });
});

async function call(callerSaid: string[] = []) {
  const source = await defaultLaneSource();
  const config = source.getAgentConfig('no-ivr')!;
  const callSid = `CA${String(++serial).padStart(32, 'b')}`;
  const callId = `synthetic-records-${serial}`;
  const handoff = vi.fn(async () => {});
  const agent = await config.factory(...[handoff, { callId, callSid, callerPhone: '+12025550100' }] as never[]);
  for (const line of callerSaid) recordCallerSpeech(callId, line);
  const transcript = callerSaid.map((l) => `CALLER: ${l}`).join('\n');
  const finish = () => runLaneTeardownFloor(
    { slug: 'no-ivr', callSid: callId, outcome: 'caller_hangup', transcript },
    { source: async () => source },
  );
  return { callSid, callId, handoff, finish, agent: agent as { tools: LiveTool[] } };
}

async function invoke(agent: { tools: LiveTool[] }, name: string, args = {}) {
  const tool = agent.tools.find((t) => t.name === name)!;
  expect(tool, `${name} is not on the agent`).toBeTruthy();
  const result = await tool.invoke!({}, JSON.stringify(args));
  return typeof result === 'string' ? JSON.parse(result) : result;
}

/** The two corpus calls, as the model wrote them and the caller said them. */
const CALL_1_SAID = ['Requesting medical records for a patient.', "Doctor's office slash clinic."];
const CALL_1_ESCALATION = {
  reason: "Caller is requesting medical records for a patient and has now identified as calling from a doctor's office/clinic.",
  caller_type: 'healthcare_provider',
};
const CALL_2_SAID = [
  'Trying to call to talk to an operator.',
  "First name is Sam, calling on behalf of Dr. Lee at the Example Rheumatology Center. I'm trying to request some medical records for a patient.",
];
const CALL_2_ESCALATION = {
  reason: 'Dr. Lee from Example Rheumatology Center is calling to request medical records for a patient. Provider office calling about a patient.',
  caller_type: 'healthcare_provider',
  provider_info: 'Example Rheumatology Center',
};

describe('the gate: a records request never rings, whoever asks', () => {
  it.each([
    ['CAbccc433f0627622f50d32ff4abd7cec8', CALL_1_ESCALATION.reason],
    ['CAe8f5c1f0daedc324c21dc244dce7832d', CALL_2_ESCALATION.reason],
    ['a patient', 'Patient wants a copy of their records tonight'],
    ['a hospital', 'Hospital ER needs the patient\'s chart sent over'],
  ])('%s is refused as records_request', (_label, reason) => {
    const v = judgeEscalation({
      callerType: 'healthcare_provider',
      reason,
      corroboration: { haveSpeech: true, providerStated: true, symptomStated: false, acuteStated: false, supported: [], unsupported: [] } as never,
    });
    expect(v).toMatchObject({ allowed: false, code: 'records_request' });
  });

  const PROVIDER_SAID = { haveSpeech: true, providerStated: true, symptomStated: false, acuteStated: false, supported: [], unsupported: [] } as never;
  const ACUTE_SAID = { haveSpeech: true, providerStated: true, symptomStated: true, acuteStated: true, supported: ['vision loss'], unsupported: [] } as never;

  it.each([
    "We need the medical records for our mutual patient's retinal detachment repair",
    'Co-managing office asking for her post-op notes and medical records',
    "Law office requesting records for our client's eye injury",
    'Patient wants my medical records from when I had the flashes and floaters checked',
  ])('records that name an eye condition are still a records request: %s', (reason) => {
    // The acute word is the subject of the records, not an emergency now.
    const v = judgeEscalation({ callerType: 'healthcare_provider', reason, corroboration: ACUTE_SAID });
    expect(v).toMatchObject({ allowed: false, code: 'records_request' });
  });

  it.each([
    "Dr. Lee's office calling with a request for records on a mutual patient",
    'Provider office asking for records',
    'Clinic needs records faxed',
    'Hospital calling to obtain records',
    'Office wants to get records sent over',
    'Office requesting copies of records',
    'Caller from clinic requesting the patient\u2019s records',
    'Surgery center requesting the operative report',
    'Office needs the exam notes',
  ])('a records request in other words is still refused: %s', (reason) => {
    const v = judgeEscalation({ callerType: 'healthcare_provider', reason, corroboration: PROVIDER_SAID });
    expect(v).toMatchObject({ allowed: false, code: 'records_request' });
  });

  it.each([
    'Dr. Kim in the emergency room at Example Hospital, acute angle closure, pressure is 58, I have her chart from your office. I need the on-call ophthalmologist.',
    'ER physician needs the on-call ophthalmologist and has her chart',
    'ER doctor needs on-call and has her chart',
    'Provider calling, the records show prior glaucoma surgery, patient now has a corneal ulcer',
    'Provider needs her medical record number to verify the patient before an urgent consult',
  ])('a document merely mentioned is not a records request, and a clinician still rings: %s', (reason) => {
    const v = judgeEscalation({ callerType: 'healthcare_provider', reason, corroboration: PROVIDER_SAID });
    expect(v.allowed).toBe(true);
  });

  it('records plus an emergency: refused, told to escalate the emergency alone, and that rings', () => {
    const both = judgeEscalation({
      callerType: 'patient_urgent_medical',
      reason: 'Sudden loss of vision in the left eye; also wants a copy of their records',
      corroboration: ACUTE_SAID,
    });
    expect(both).toMatchObject({ allowed: false, code: 'records_request' });
    expect(both.allowed === false && both.directive).toMatch(/call escalate_to_human again at once with a reason that describes only that emergency/);
    const alone = judgeEscalation({
      callerType: 'patient_urgent_medical',
      reason: 'Sudden loss of vision in the left eye',
      corroboration: ACUTE_SAID,
    });
    expect(alone.allowed).toBe(true);
  });

  it('a lab calling on a recorded line is not a records request', () => {
    expect(RECORDS_REQUEST.test(' example lab calling on a recorded line with stat results for dr. lee ')).toBe(false);
    const v = judgeEscalation({
      callerType: 'healthcare_provider',
      reason: 'Example Lab calling on a recorded line with stat results for a patient of Dr. Lee',
      corroboration: { haveSpeech: true, providerStated: true, symptomStated: false, acuteStated: false, supported: [], unsupported: [] } as never,
    });
    expect(v).toMatchObject({ allowed: true, basis: 'provider_or_facility' });
  });
});

describe('the agent: nothing rings, the patient is asked for, and the request reaches Medical Records', () => {
  it('call 2: the escalation is refused, nothing is dialled and nothing is filed yet', async () => {
    const c = await call(CALL_2_SAID);
    const r = await invoke(c.agent, 'escalate_to_human', CALL_2_ESCALATION);
    expect(r).toMatchObject({ success: false, refused: 'records_request', ticket_filed: false });
    expect(r.message).toMatch(/PATIENT's first and\s+last name/);
    expect(r.message).toMatch(/never the caller's own/);
    expect(r.message).not.toMatch(/ALREADY been filed/);
    expect(r.message).toMatch(/do NOT say there is a technical issue/);
    expect(c.handoff).not.toHaveBeenCalled();
    expect(h.submitSimplifiedTicket).not.toHaveBeenCalled();
  });

  it('then create_ticket files to Medical Records with the office as the requester, off the patient clock', async () => {
    const c = await call(CALL_2_SAID);
    await invoke(c.agent, 'escalate_to_human', CALL_2_ESCALATION);
    const r = await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960',
      callback_number: '2025550100',
      request_category: 'medical_records_request',
      records_requester: 'provider_office',
      requester_name: 'Sam, Example Rheumatology Center',
      request_summary: 'Provider office requesting the patient\'s medical records, to be faxed to the office',
    });
    expect(r.success).toBe(true);
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.recordsRequester).toEqual({
      requestorType: 'provider',
      requestPathway: 'third_party_treatment',
      capClockApplies: false,
      requestorName: 'Sam, Example Rheumatology Center',
    });
    expect(sent.patientFullName).toMatch(/Pat Example/);
    expect(sent.suggestedRequestTypeId).toBeUndefined();
    expect(String(sent.additionalDetails)).toMatch(/MEDICAL RECORDS: an after-hours records request/);
    expect(c.handoff).not.toHaveBeenCalled();
  });

  it('a refused records request routes create_ticket to Medical Records even when the model picks another category', async () => {
    const c = await call(CALL_2_SAID);
    await invoke(c.agent, 'escalate_to_human', CALL_2_ESCALATION);
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'general_question',
      request_summary: 'Office asking for a patient chart',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    // The provider was noted at the refusal: the caller said who they were.
    expect(sent.recordsRequester).toMatchObject({ requestorType: 'provider', capClockApplies: false });
  });

  it('a records ticket carries no After Hours request-type hint, even when its summary would classify', async () => {
    const c = await call(CALL_2_SAID);
    await invoke(c.agent, 'escalate_to_human', CALL_2_ESCALATION);
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'provider_office',
      // This summary classifies as an After Hours type (test results), not the catch-all.
      request_summary: "Office requesting the patient's records and test results",
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.suggestedRequestTypeId).toBeUndefined();
    expect(sent.suggestedRequestReasonId).toBeUndefined();
  });

  it('a patient asking for their own records stays on the clock', async () => {
    const c = await call(['I need a copy of my medical records.']);
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'patient',
      request_summary: 'Patient requesting a copy of their own medical records',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.recordsRequester).toMatchObject({ requestorType: 'patient', requestPathway: 'roa_patient', capClockApplies: true });
  });

  it('nobody said who is asking: Medical Records, and no requester is guessed', async () => {
    const c = await call(['I need some records.']);
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'medical_records_request',
      request_summary: 'Records request',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.recordsRequester).toBeUndefined();
  });
});

describe('call 1: a date of birth the caller cannot give is not a technical issue', () => {
  it('"not provided - caller provider\'s office" files without a date of birth', async () => {
    const c = await call(CALL_1_SAID);
    const r = await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example',
      date_of_birth: "not provided - caller provider's office",
      callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'provider_office',
      request_summary: 'Provider office requesting records for a patient',
    });
    expect(r.success).toBe(true);
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.patientDOB).toBe('Unknown');
  });

  it('an unreadable date is asked once, and the refusal says how to file without it', async () => {
    const c = await call(CALL_1_SAID);
    const r = await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: 'the third',
      callback_number: '2025550100', request_category: 'general_question',
      request_summary: 'Question for the team',
    });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/call create_ticket again straight away with date_of_birth "unknown"/);
    expect(r.message).toMatch(/never tell the caller there is a technical issue/);
  });
});

describe('who asked survives an ask, a post-op word and a patient naming their doctor', () => {
  it('a records filing refused for the date of birth, then a hang-up, is filed to Medical Records with the requester', async () => {
    const c = await call(['This is the front desk at a clinic, we need records for a patient.']);
    const r = await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: 'the third', callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'provider_office',
      requester_name: 'Front desk, Example Clinic', request_summary: 'Clinic requesting a patient\'s records',
    });
    expect(r.success).toBe(false);
    expect(h.submitSimplifiedTicket).not.toHaveBeenCalled();
    await c.finish();
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.recordsRequester).toMatchObject({
      requestorType: 'provider', capClockApplies: false, requestorName: 'Front desk, Example Clinic',
    });
  });

  it('a records request that mentions post-op drops still goes to Medical Records with the requester', async () => {
    const c = await call(['We are the co-managing office and need her surgery records.']);
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'provider_office',
      request_summary: 'Co-managing optometry office requesting records from cataract surgery last week, including the post-op drops instructions',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.priority).not.toBe('urgent');
    expect(sent.recordsRequester).toMatchObject({ requestorType: 'provider' });
  });

  it('a patient who names the doctor the records go to is not filed with that doctor as the requester', async () => {
    const c = await call(["I need a copy of my medical records sent to my new doctor, Dr. Patel's office."]);
    const e = await invoke(c.agent, 'escalate_to_human', {
      reason: "Patient requesting a copy of their medical records sent to Dr. Patel's office",
      caller_type: 'patient_urgent_medical', provider_info: "Dr. Patel's office",
    });
    expect(e).toMatchObject({ refused: 'records_request' });
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'patient',
      request_summary: "Patient requesting a copy of their records, to be sent to their new doctor",
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.recordsRequester).toMatchObject({ requestorType: 'patient', capClockApplies: true });
    expect((sent.recordsRequester as Record<string, unknown>).requestorName).toBeUndefined();
  });
});

describe('a requester name is the requester, never the destination', () => {
  it('a patient filing that names a doctor as requester_name sends no requester name', async () => {
    const c = await call(['I need a copy of my records sent to my new doctor.']);
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'patient',
      requester_name: "Dr. Patel's office", request_summary: 'Patient requesting a copy of their records',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect((sent.recordsRequester as Record<string, unknown>).requestorName).toBeUndefined();
  });

  it('a family member whose escalation named the destination doctor is not filed with that doctor as requester', async () => {
    const c = await call(["I'm calling for my mother's records, they need to go to Dr. Patel's office."]);
    await invoke(c.agent, 'escalate_to_human', {
      reason: "Family member requesting the patient's records for Dr. Patel's office",
      caller_type: 'patient_urgent_medical', provider_info: "Dr. Patel's office",
    });
    await invoke(c.agent, 'create_ticket', {
      first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100',
      request_category: 'medical_records_request', records_requester: 'family_or_representative',
      request_summary: "Family member requesting the patient's records",
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.recordsRequester).toMatchObject({ requestorType: 'personal_representative' });
    expect((sent.recordsRequester as Record<string, unknown>).requestorName).toBeUndefined();
  });
});

describe('the floor: a records caller who hangs up is filed to Medical Records', () => {
  it('call 2 shape: refused, hung up, filed to department 16 with the office as requester', async () => {
    const c = await call(CALL_2_SAID);
    await invoke(c.agent, 'escalate_to_human', CALL_2_ESCALATION);
    await c.finish();
    expect(h.submitSimplifiedTicket).toHaveBeenCalledTimes(1);
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.recordsRequester).toMatchObject({ requestorType: 'provider', requestPathway: 'third_party_treatment', capClockApplies: false });
    expect(sent.suggestedRequestTypeId).toBeUndefined();
    expect(String(sent.additionalDetails)).toContain(FLOOR_RECORDS_NOTE);
  });

  it('a call with no records request is filed to After Hours exactly as before', async () => {
    const c = await call(['My glasses broke and I need to come in.']);
    await c.finish();
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(8);
    expect(sent.recordsRequester).toBeUndefined();
    expect(String(sent.additionalDetails)).not.toContain(FLOOR_RECORDS_NOTE);
  });
});

describe('both prompt bodies carry the ruling', () => {
  const agentSource = readFileSync(new URL('./noIvrAgent.ts', import.meta.url), 'utf8');
  const grokSource = readFileSync(new URL('./noIvrPromptForGrok.ts', import.meta.url), 'utf8');
  it('the old core body', () => {
    expect(agentSource).toMatch(/EXCEPT RECORDS — never a transfer: get the PATIENT's name and DOB/);
  });
  it('the runtime body', () => {
    expect(grokSource).toMatch(/Records never transfer: take their name and office, then one at a time the PATIENT's name/);
  });
});

describe('v313 (VA-95120): a records ask in the summary files to Medical Records under any category', () => {
  const PAT = { first_name: 'Pat', last_name: 'Example', date_of_birth: '03/04/1960', callback_number: '2025550100' };

  it.each([
    'Health plan calling to verify whether a member was seen at one of the offices.',
    "Doctor's office needs the patient's last consult notes faxed over.",
    'Patient wants the dates of both of her past laser surgeries.',
  ])('general_question: %s', async (summary) => {
    const c = await call(['I have a question.']);
    await invoke(c.agent, 'create_ticket', { ...PAT, request_category: 'general_question', request_summary: summary });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(c.handoff).not.toHaveBeenCalled();
  });

  it('an appointment request is not a records ask', async () => {
    const c = await call(['I need to move my appointment.']);
    await invoke(c.agent, 'create_ticket', {
      ...PAT, request_category: 'appointment_request', request_summary: 'Patient needs to reschedule her eye exam to another week.',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).not.toBe(16);
  });

  it.each([
    ['the records category', { request_category: 'medical_records_request', records_requester: 'patient' }],
    ['the caller\'s own words only', { request_category: 'general_question' }],
  ] as const)('an urgent symptom beside a records ask wins, by %s (Codex P1 on #580, 9a7e8b6)', async (_how, extra) => {
    const c = await call(['I need a copy of my records because I suddenly have a curtain over my vision.']);
    await invoke(c.agent, 'create_ticket', {
      ...PAT, ...extra,
      request_summary: 'Patient wants a copy of her medical records because she suddenly has a curtain over her vision.',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(sent, 'the urgent request still files').toBeDefined();
    expect(sent?.departmentId).not.toBe(16);
    expect(sent?.priority).toBe('urgent');
  });

  it('a condition the records only name keeps the records category in Medical Records', async () => {
    const c = await call(['I need my records for my retinal detachment repair sent to my new doctor.']);
    await invoke(c.agent, 'create_ticket', {
      ...PAT, request_category: 'medical_records_request', records_requester: 'patient',
      request_summary: 'Patient needs records for a past retinal detachment repair sent to a new doctor.',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.departmentId).toBe(16);
    expect(sent.priority).not.toBe('urgent');
  });

  it('an urgent request that also asks for records keeps the urgent path, not Medical Records', async () => {
    const c = await call(['I have a curtain over my vision.']);
    await invoke(c.agent, 'create_ticket', {
      ...PAT, request_category: 'general_question',
      request_summary: 'Sudden curtain over the vision in the left eye since this morning; also wants a copy of her records.',
    });
    const sent = h.submitSimplifiedTicket.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(sent, 'the urgent request still files').toBeDefined();
    expect(sent?.departmentId).not.toBe(16);
  });
});
