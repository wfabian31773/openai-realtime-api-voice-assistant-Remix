/**
 * THE OPERATOR'S TWO AFTER-HOURS ROUTES, ON THE REAL AGENT (v89).
 *
 * Operator, 2026-10-02:
 *   - "1, no, it should record an urgent ticket in after hours" — a post-op
 *     patient whose medication did not reach the pharmacy is not a ring; it is
 *     an URGENT ticket in After Hours. Corpus: CAa2e451aba415a1deb97a72374e3e1784
 *     and CAb475175ff010615e82b9f6799c0fb114 (2026-10-02 00:41/00:46 UTC), two
 *     medium tickets, one in Technicians Support, both unassigned.
 *   - "same day tickets are worked in the after hours department." Corpus: 7 of
 *     the 8 tickets filed 6–8 AM Pacific on 2026-10-01 were same-day and went to
 *     the HVA Hub or Surgery Coordination; first touched at 8:17–8:26.
 *
 * Driven through the tool the way the SDK invokes it, because the routing
 * module proven alone proves the module and not that this lane sends what it
 * decides (failure mode 10). Synthetic caller throughout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const NOT_FOUND = { patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 };

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({
    success: true,
    ticketNumber: 'VA-TEST',
    message: 'VA-TEST',
  })),
  byNameAndDob: vi.fn(async (): Promise<any> => ({
    patientFound: false,
    upcomingAppointments: [],
    pastAppointments: [],
    totalAppointmentsFound: 0,
  })),
}));

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: { updateCallLog: async () => undefined } }));
vi.mock('../services/syncAgentService', () => ({
  SyncAgentService: {
    submitSimplifiedTicket: (p: Record<string, unknown>) => h.submitSimplifiedTicket(p),
    checkOpenTickets: async () => [],
    // The production default is false for confirmations. A blanket true
    // hid requests being discarded before their same-day route could run.
    requiresCallback: (category: string) => category !== 'confirm_appointment',
  },
}));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: {
    lookupByPhone: async () => NOT_FOUND,
    lookupByNameAndDOB: () => h.byNameAndDob(),
    formatContextForAgent: () => '',
  },
}));
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));

const { createNoIvrAgent } = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');

async function call(agent: any, name: string, args: Record<string, unknown>) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

let n = 0;
const freshSid = () => `CA${(++n).toString(16).padStart(32, '0')}`;
async function agentFor() {
  const callSid = freshSid();
  const agent = await createNoIvrAgent(vi.fn(async () => {}), {
    callId: `call-${callSid}`,
    callSid,
    callerPhone: '5551234567',
  } as any);
  return { agent, callSid };
}

const TICKET = {
  first_name: 'Testa',
  last_name: 'Patient',
  date_of_birth: 'January 15, 1980',
  location: 'Synthetic Clinic', // Complete live intake before testing this lane.
  callback_number: '5551234567',
  preferred_contact: 'phone',
};

/** 2026-10-02 06:30 Pacific — the morning window. */
const MORNING = new Date('2026-10-02T13:30:00Z');
/** 2026-10-01 20:00 Pacific — after the office day. */
const EVENING = new Date('2026-10-02T03:00:00Z');

const lastSubmit = () => {
  const calls = h.submitSimplifiedTicket.mock.calls;
  return calls[calls.length - 1][0] as Record<string, any>;
};

beforeEach(() => {
  resetGateAttempts();
  h.submitSimplifiedTicket.mockClear();
  h.byNameAndDob.mockReset();
  h.byNameAndDob.mockResolvedValue(NOT_FOUND);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(MORNING);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a post-op medication problem files URGENT to After Hours', () => {
  it('on the model flag', async () => {
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'prescription_question',
      request_summary: 'Drops from today are not at the pharmacy',
      post_op_prescription: true,
    });
    expect(r.success).toBe(true);
    const p = lastSubmit();
    expect(p.departmentId).toBe(8);
    expect(p.priority).toBe('urgent');
    expect(p.suggestedRequestTypeId).toBe(35);
    expect(p.suggestedRequestReasonId).toBe(171);
    expect(p.additionalDetails).toMatch(/POST-OP MEDICATION — URGENT/);
    expect(p.reasonForCalling, 'the note never displaces the head of the description').not.toMatch(/POST-OP MEDICATION/);
  });

  it('files without a drug name — the corpus caller did not know it', async () => {
    // The pre-execution gate blocks any create_ticket naming "refill" or
    // "medication" until a drug is named. A post-op prescription problem is
    // exempt: "we don't know the name" was the corpus caller's own answer.
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'medication_refill',
      request_summary: 'Post-op medication from today never reached the pharmacy; caller does not know the name',
      post_op_prescription: true,
    });
    expect(r.success).toBe(true);
    expect(lastSubmit().priority).toBe('urgent');
  });

  it('on the words, when the model sent no flag — and in the evening too', async () => {
    vi.setSystemTime(EVENING);
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'prescription_question',
      request_summary: 'Had a surgical procedure today; steroid drop prescription is not at the pharmacy',
    });
    const p = lastSubmit();
    expect(p.departmentId).toBe(8);
    expect(p.priority).toBe('urgent');
  });

  it('a refused escalation for it files the SAME urgent After Hours ticket and rings nobody', async () => {
    const callSid = freshSid();
    const handoff = vi.fn(async () => {});
    const agent = await createNoIvrAgent(handoff, { callId: `call-${callSid}`, callSid, callerPhone: '5551234567' } as any);
    const r = await call(agent, 'escalate_to_human', {
      reason: 'Post-op patient: the steroid drop prescription never reached the pharmacy',
      caller_type: 'patient_urgent_medical',
    });
    expect(handoff).not.toHaveBeenCalled();
    expect(r.refused).toBe('post_op_medication');
    expect(r.ticket_filed).toBe(true);
    const p = lastSubmit();
    expect(p.departmentId).toBe(8);
    expect(p.priority).toBe('urgent');
    expect(p.suggestedRequestReasonId).toBe(171);
    expect(p.additionalDetails).toMatch(/POST-OP MEDICATION — URGENT/);
    expect(p.additionalDetails).toMatch(/NOT SANCTIONED \(post_op_medication\)/);
    expect(r.message, 'a later symptom may still reach the on-call provider').toMatch(/NEW SYMPTOM/);
  });
});

describe('a post-op medication ticket needs a recent surgery (the 2026-12-05 refills)', () => {
  // Five refills that night, synthetic stand-ins; two named a surgery long
  // past and filed "POST-OP MEDICATION — URGENT" on the model's flag.
  it.each([
    ['had cataract surgery two years ago, needs a drops refill', true, false],
    ['seen after the procedure last year, needs a refill of the drops at the pharmacy', true, false],
    ['had surgery yesterday, the steroid drops are not at the pharmacy', true, true],
    ['Post-op drops from today never reached the pharmacy', true, true],
    ['refill of latanoprost to the usual pharmacy', false, false],
  ])('%s', async (summary, flag, urgent) => {
    vi.setSystemTime(EVENING);
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'medication_refill',
      request_summary: summary,
      ...(flag ? { post_op_prescription: true } : {}),
    });
    expect(r.success).toBe(true);
    const p = lastSubmit();
    if (urgent) {
      expect(p.departmentId).toBe(8);
      expect(p.priority).toBe('urgent');
      expect(p.additionalDetails).toMatch(/POST-OP MEDICATION — URGENT/);
    } else {
      expect(p.departmentId).not.toBe(8);
      expect(p.priority).toBeUndefined();
      expect(String(p.additionalDetails ?? '')).not.toMatch(/POST-OP MEDICATION/);
      // The taxonomy's own keyword hint may still read "after the procedure"
      // as a General Inquiry; it is never urgent.
      expect(p.suggestedUrgent).not.toBe(true);
    }
  });
});

describe('a same-day request files to After Hours', () => {
  it('on the model flag, in the morning, with no priority of its own', async () => {
    // v298: a cancel, confirm or reschedule is the HVA Hub's now (routing
    // table R-030 / R-005); the same-day flag still routes the rest.
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'general_question',
      request_summary: 'At the office for the 8 o clock and the doors are locked',
      appointment_today: true,
    });
    const p = lastSubmit();
    expect(p.departmentId).toBe(8);
    expect(p.priority).toBeUndefined();
    expect(p.additionalDetails).toMatch(/SAME-DAY/);
  });

  it('on the words: running late never says "today"', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'general_question',
      request_summary: 'Running about ten minutes late for the 8 o clock appointment',
    });
    expect(lastSubmit().departmentId).toBe(8);
  });

  it('on the CONFIRMED record: an appointment later today', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: true, candidateCount: 1, candidates: [] },
      upcomingAppointments: [{ isoDate: '2026-10-02', startTime: '9:20 AM' }],
    });
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'appointment_request',
      request_summary: 'Asking where to park for her appointment',
    });
    expect(lastSubmit().departmentId).toBe(8);
  });

  it('v298: a reschedule backed by a later-today record files to the HVA Hub, not same-day (R-005 / R-037)', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: true, candidateCount: 1, candidates: [] },
      upcomingAppointments: [{ isoDate: '2026-10-02', startTime: '9:20 AM' }],
    });
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'reschedule_appointment',
      request_summary: 'Wants to move her appointment',
    });
    expect(lastSubmit().departmentId).toBe(9);
    expect(lastSubmit().suggestedRequestReasonId).toBe(147);
  });

  it('the record backs up an appointment CATEGORY even with no appointment word in the summary', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: true, candidateCount: 1, candidates: [] },
      upcomingAppointments: [{ isoDate: '2026-10-02', startTime: '9:20 AM' }],
    });
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'cancel_appointment',
      request_summary: 'Wants to cancel, feeling unwell',
    });
    // v298: a cancel is the HVA Hub's, today too (R-030), type 32 / 148.
    expect(lastSubmit().departmentId).toBe(9);
    expect(lastSubmit().suggestedRequestReasonId).toBe(148);
  });

  it('but never routes a request that is not about the appointment (Codex P2, #345)', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: true, candidateCount: 1, candidates: [] },
      upcomingAppointments: [{ isoDate: '2026-10-02', startTime: '9:20 AM' }],
    });
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'billing_question',
      request_summary: 'Question about a charge on the last statement',
    });
    // The record's later-today appointment never makes this same-day. Since
    // v281 a charge that already happened files in Billing (4), not After
    // Hours (8).
    expect(lastSubmit().departmentId).not.toBe(8);
    expect(lastSubmit().departmentId).toBe(4);
  });

  it('a record that matched several people is not the caller\'s, so it routes nothing', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: false, candidateCount: 2, candidates: [] },
      upcomingAppointments: [{ isoDate: '2026-10-02', startTime: '9:20 AM' }],
    });
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'reschedule_appointment',
      request_summary: 'Wants to move her appointment',
    });
    // Not same-day, so not After Hours. Since v202 an appointment request that
    // is not about today goes to the HVA Hub (standing instruction 10).
    expect(lastSubmit().departmentId).toBe(9);
  });

  it('not after the office day has ended', async () => {
    vi.setSystemTime(EVENING);
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'confirm_appointment',
      request_summary: 'About the appointment today',
      appointment_today: true,
    });
    // After 5 PM "today" is over, so not After Hours; since v202 the
    // appointment request goes to the HVA Hub.
    expect(lastSubmit().departmentId).toBe(9);
  });
});

describe('a scheduling route sends its type-32 pair with department 9', () => {
  // With department 9 and no hint the app fell to its catch-all 69, and the
  // HVA rule that reads only type 32 missed office-cancelled reschedules.
  it.each([
    ['cancel_appointment', 'Wants to cancel the visit next month', 148],
    ['reschedule_appointment', 'The office cancelled the visit; wants a new date', 147],
    ['confirm_appointment', 'Wants to confirm the visit next month', 149],
    ['new_appointment', 'Wants an eye exam next month', 146],
    ['appointment_request', 'The office cancelled my appointment, please rebook', 147],
  ])('%s', async (category, summary, reasonId) => {
    vi.setSystemTime(EVENING);
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', { ...TICKET, request_category: category, request_summary: summary });
    const p = lastSubmit();
    expect(p.departmentId).toBe(9);
    expect(p.suggestedRequestTypeId).toBe(32);
    expect(p.suggestedRequestReasonId).toBe(reasonId);
    expect(p.priority).toBeUndefined();
  });

  it('a generic appointment_request no cue names sends no hint', async () => {
    vi.setSystemTime(EVENING);
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'appointment_request',
      request_summary: 'Question about the visit with the doctor',
    });
    const p = lastSubmit();
    expect(p.departmentId).toBe(9);
    expect(p.suggestedRequestTypeId).toBeUndefined();
    expect(p.suggestedRequestReasonId).toBeUndefined();
  });
});

describe('an optical request the model named files to Optical with the office', () => {
  it('on request_category optical_request, with the caller-named office', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      location: 'Eastvale',
      request_category: 'optical_request',
      request_summary: 'Wants to know if the order is ready to pick up',
    });
    const p = lastSubmit();
    expect(p.departmentId).toBe(1);
    expect(p.suggestedRequestTypeId).toBe(66);
    expect(p.suggestedRequestReasonId).toBe(536);
    expect(p.locationOfLastVisit).toBe('Eastvale');
    expect(p.locationSource).toBe('caller');
    expect(p.reasonForCalling).toMatch(/^Request Type: Optical Request/);
    expect(p.additionalDetails).toMatch(/OPTICAL/);
    expect(p.priority).toBeUndefined();
  });

  it('uses the confirmed record\'s office when the caller named none', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: true, candidateCount: 1, candidates: [] },
      lastLocationSeen: 'Fontana',
    });
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      location: '',
      request_category: 'optical_request',
      request_summary: 'Frames need a repair at the hinge',
    });
    const p = lastSubmit();
    expect(p.departmentId).toBe(1);
    expect(p.locationOfLastVisit).toBe('Fontana');
    expect(p.locationSource).toBe('history');
  });

  it('a glasses summary the model left as general_question is still the app\'s to route', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'general_question',
      request_summary: 'When will my glasses be ready for pickup?',
    });
    const p = lastSubmit();
    expect(p.departmentId).toBeUndefined();
    expect(p.suggestedRequestTypeId).not.toBe(66);
  });
});

describe('every other call is the app\'s to route, exactly as before', () => {
  it('sends no department and no priority', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'medication_refill',
      request_summary: 'Refill of latanoprost to the usual pharmacy',
    });
    const p = lastSubmit();
    expect(p.departmentId).toBeUndefined();
    expect(p.priority).toBeUndefined();
    expect(p.additionalDetails ?? '').not.toMatch(/SAME-DAY|POST-OP/);
  });
});

describe('caller-requested callback handling — VA-76095 / 74600 / VA-71404', () => {
  it('records an answered-only call without collecting identifying details or filing', async () => {
    const { agent, callSid } = await agentFor();
    const result = await call(agent, 'record_answered_question', {});
    expect(result).toMatchObject({ success: true, ticketCreated: false, callbackRequired: false });
    expect(h.submitSimplifiedTicket).not.toHaveBeenCalled();
    const { getAzulTimeline, classifyFleetCall } = await import('../services/toolTimeline');
    const events = getAzulTimeline(`call-${callSid}`)!;
    expect(events[events.length - 1]?.outcome).toMatchObject({ success: true, ticketCreated: false, callbackRequired: false });
    expect(classifyFleetCall(events).result).toBe('Answered, no ticket needed');
  });

  it('does not create a callback ticket when the question was answered and no callback is needed', async () => {
    const { agent } = await agentFor();
    const result = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'general_question',
      request_summary: 'Asked for the West Hills office hours; the agent answered from clinic facts.',
      requires_callback: false,
      question_fully_answered: true,
    });

    expect(result).toMatchObject({ success: true, ticketCreated: false, callbackRequired: false });
    expect(String(result.message)).toContain('No ticket was created');
    expect(h.submitSimplifiedTicket).not.toHaveBeenCalled();
  });

  // v166 (ticket 70202): a caller who asked how to be contacted wants a
  // follow-up. This used to assert `[NO CALLBACK NEEDED]` on a caller who
  // asked for a text — the tag told staff not to contact somebody who asked
  // to be. v269: the ask is the caller's words, not the routine
  // `preferred_contact` field, so the caller's line is in the ledger here.
  it('keeps a staff action and follows up on the channel the caller chose', async () => {
    const { noteCallerTranscript, releaseCallerSpeech } = await import('../services/symptomCorroboration');
    const { agent, callSid } = await agentFor();
    noteCallerTranscript(`call-${callSid}`, [
      'AGENT: Would you prefer we call, text, or email you back?',
      'CALLER: Could you text me instead?',
    ]);
    const result = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'cancel_appointment',
      request_summary: 'Please cancel my visit; send a text instead of calling.',
      preferred_contact: 'text',
      requires_callback: false,
    });

    releaseCallerSpeech(`call-${callSid}`);
    expect(result).toMatchObject({ success: true, ticketCreated: true, callbackRequired: true });
    expect(lastSubmit().reasonForCalling).not.toContain('[NO CALLBACK NEEDED]');
    expect(lastSubmit().preferredContactMethod).toBe('sms');
    expect(String(result.message)).toMatch(/follow up by text/i);
    expect(String(result.message)).not.toMatch(/receive a callback|call you back/i);
  });

  it('a same-day time that disagrees with the confirmed record files high with the conflict line', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: true, candidateCount: 1, candidates: [] },
      upcomingAppointments: [{ isoDate: '2026-10-02', startTime: '9:20 AM' }],
    });
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'confirm_appointment',
      request_summary: 'Confirming the appointment today',
      appointment_today: true,
      appointment_time: '8:00 AM',
    });
    const p = lastSubmit();
    expect(p.priority).toBe('high');
    expect(p.additionalDetails).toContain('APPOINTMENT TIME CONFLICT');
    expect(p.additionalDetails).toContain('9:20 AM');
  });

  it('the same time as the record is no conflict', async () => {
    h.byNameAndDob.mockResolvedValue({
      ...NOT_FOUND,
      patientFound: true,
      matchedBy: 'name_and_dob',
      identity: { unique: true, candidateCount: 1, candidates: [] },
      upcomingAppointments: [{ isoDate: '2026-10-02', startTime: '9:20 AM' }],
    });
    const { agent } = await agentFor();
    const result = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'confirm_appointment',
      request_summary: 'Confirming the appointment today',
      appointment_today: true,
      appointment_time: '9:20 AM',
    });
    // v298: no conflict, and the confirmed record holds the appointment, so
    // the confirm is answered on the call (R-030 / DF-05): nothing filed.
    expect(result).toMatchObject({ success: true, ticketCreated: false, callbackRequired: false });
    expect(h.submitSimplifiedTicket).not.toHaveBeenCalled();
  });

  // v166, the 70202 shape on the pipeline the lane runs on: the runtime hands
  // the agent NO getTranscript, only the caller-speech ledger.
  it('a spoken callback ask outranks the model\'s FALSE with no getTranscript on the metadata', async () => {
    const { noteCallerTranscript, releaseCallerSpeech } = await import('../services/symptomCorroboration');
    const { agent, callSid } = await agentFor();
    noteCallerTranscript(`call-${callSid}`, [
      'AGENT: Is there anything else?',
      'CALLER: Could they call me when they get into the office?',
    ]);
    const { preferred_contact: _unset, ...noPreference } = TICKET;
    const result = await call(agent, 'create_ticket', {
      ...noPreference,
      request_category: 'cancel_appointment',
      request_summary: 'Wants to cancel a visit.',
      requires_callback: false,
    });
    releaseCallerSpeech(`call-${callSid}`);
    expect(result).toMatchObject({ success: true, ticketCreated: true, callbackRequired: true });
    expect(lastSubmit().reasonForCalling).not.toContain('[NO CALLBACK NEEDED]');
  });

  it('a caller who asked for nothing keeps the tag', async () => {
    const { agent } = await agentFor();
    const { preferred_contact: _unset, ...noPreference } = TICKET;
    const result = await call(agent, 'create_ticket', {
      ...noPreference,
      request_category: 'cancel_appointment',
      request_summary: 'Wants to cancel a visit.',
      requires_callback: false,
    });
    expect(result).toMatchObject({ success: true, ticketCreated: true, callbackRequired: false });
    expect(lastSubmit().reasonForCalling).toContain('[NO CALLBACK NEEDED]');
  });

  it('a fully answered medication question does not enter the refill intake gate', async () => {
    const { agent } = await agentFor();
    const result = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'general_question',
      request_summary: 'Asked which fax number the pharmacy should use for medication requests; answered from clinic facts.',
      requires_callback: false,
      question_fully_answered: true,
    });

    expect(result).toMatchObject({ success: true, ticketCreated: false, callbackRequired: false });
    expect(h.submitSimplifiedTicket).not.toHaveBeenCalled();
  });

  it('flags a different callback on the ticket filed by a refused escalation too', async () => {
    const { agent } = await agentFor();
    const result = await call(agent, 'escalate_to_human', {
      reason: 'Post-op patient: the steroid drop prescription never reached the pharmacy',
      caller_type: 'patient_urgent_medical',
      callback_number: '555-765-4321',
    });

    expect(result.ticket_filed).toBe(true);
    expect(lastSubmit()).toMatchObject({ patientPhone: '5557654321', callerPhone: '5551234567' });
    expect(String(lastSubmit().additionalDetails)).toContain('CALLBACK NUMBER MISMATCH');
  });

  it('keeps caller ID and a different callback number on the ticket, with a staff flag', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      callback_number: '555-765-4321',
      request_category: 'general_question',
      request_summary: 'Asked a question that needs a staff follow-up.',
      requires_callback: true,
    });

    expect(lastSubmit()).toMatchObject({
      patientPhone: '5557654321',
      callerPhone: '5551234567',
    });
    expect(String(lastSubmit().additionalDetails)).toContain('CALLBACK NUMBER MISMATCH');
    expect(String(lastSubmit().additionalDetails)).toContain('+15557654321');
    expect(String(lastSubmit().additionalDetails)).toContain('+15551234567');
  });

  it('keeps internal instructions private in both the SIP and runtime prompts', async () => {
    const legacyAgent = await createNoIvrAgent(async () => {}, { callId: 'synthetic-legacy' } as any);
    const runtimeAgent = await createNoIvrAgent(async () => {}, {
      callId: 'synthetic-runtime',
      pipeline: 'runtime',
    } as any);
    for (const agent of [legacyAgent, runtimeAgent]) {
      expect(String((agent as any).instructions)).toMatch(
        /Never (?:speak|say|quote)\b.{0,45}(?:system|developer) instructions?.{0,100}(?:bracketed notes|tool directives)/i,
      );
      expect((agent as any).outputGuardrails).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'No Internal Prompt Disclosure', alwaysEnforce: true })]),
      );
    }
  });
});
