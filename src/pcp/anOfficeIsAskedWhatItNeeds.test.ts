/**
 * v346 — AN OFFICE THAT NAMED ONLY A TOPIC IS ASKED WHAT IT NEEDS, ONCE.
 *
 * Corpus: the Fleet Daybook of Fri 2026-12-18, bucket "PCP line: the request
 * never asked or probed". Each call below reached the professional
 * "nothing more to ask" reply of record_pcp_intake and then filed a ticket
 * that says only a topic ("pre-op", "surgery", "status", "billing", "a
 * biopsy"). The purposes are the ones the model recorded on the real call.
 * Names, organisations, numbers and dates here are synthetic; transcripts
 * stay in call_logs, never in git.
 *
 * Red on main: the professional branch never named the question. The patient
 * branch has asked "what they need" since #427 and is unchanged.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

const NOT_LUNCH = new Date('2026-12-18T18:00:00Z'); // Fri 10:00 PST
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
  createPcpTicket: vi.fn(async (_payload: any) => ({ success: true, ticketNumber: 'PCP-80001' })),
  createTicket: vi.fn(async () => ({ success: true, ticketNumber: 'VA-1' })),
  withdrawPcpTickets: vi.fn(async () => ({ success: true, withdrawn: [], kept: [] })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({ ticketingApiClient: ticketing }));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { WHAT_THEY_NEED_STEP, FILING_LINE } = await import('./intakeNextStep');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

const CALLER_PHONE = '+19515550123';
/** Synthetic answers for whatever the director asks next. */
const ANSWERS: Record<string, unknown> = {
  callerName: 'Sam Example',
  callerOrganization: 'Example Medical Group',
  callerFacilityType: 'medical_group',
  patientFirstName: 'Pat',
  patientLastName: 'Sample',
  patientDob: '1950-01-01',
};

function agentFor(callId: string) {
  return createPcpAgent((async () => ({ ok: true })) as never, { callId, callerPhone: CALLER_PHONE } as never);
}

/** Answer the director's questions until it has none left; return that reply. */
async function intakeToTheEnd(sid: string, purpose: string, aboutAPatient: boolean) {
  const agent = agentFor(sid);
  let reply = await call(agent, 'record_pcp_intake', { callPurpose: purpose });
  let sentRead = false;
  for (let i = 0; i < 10; i++) {
    const field = reply.nextQuestion?.field as string | undefined;
    if (field) {
      expect(ANSWERS, `${sid}: no synthetic answer for ${field}`).toHaveProperty(field);
      reply = await call(agent, 'record_pcp_intake', { [field]: ANSWERS[field] });
      continue;
    }
    if (!sentRead && /needs one more thing/.test(reply.guidance ?? '')) {
      sentRead = true;
      reply = await call(agent, 'record_pcp_intake', { requestIsAboutAPatient: aboutAPatient });
      continue;
    }
    return reply;
  }
  throw new Error(`${sid}: the intake never ran out of questions`);
}

/** Fri 2026-12-18, Daybook bucket "request never asked or probed", PCP line. */
const TOPIC_ONLY_FILINGS: Array<{ sid: string; ticket: string; purpose: string; aboutAPatient: boolean }> = [
  { sid: 'CAe7548d9ded836cd3eccafe7b385f50bb', ticket: 'PCP-99931', purpose: 'service_inquiry', aboutAPatient: true }, // "pre-op clarification"
  { sid: 'CA4465decc3de35edc38c850f1b189797a', ticket: 'PCP-100087', purpose: 'schedule_appointment', aboutAPatient: true }, // a patient "for a doctor"
  { sid: 'CAb5fd2be91e20c8b274cc02b9a391d8c2', ticket: 'PCP-100091', purpose: 'service_inquiry', aboutAPatient: true }, // "pre-op"
  { sid: 'CA3f6d9837c02a1a94a1c577dc7714f0a9', ticket: 'PCP-100135', purpose: 'service_inquiry', aboutAPatient: true }, // "surgery"
  { sid: 'CA5fbc1a8239366c0982ff79e40c5a452d', ticket: 'PCP-100160', purpose: 'outside_referral_status', aboutAPatient: true }, // "status"
  { sid: 'CA405bf4724d666d1782138ca5d02e50f3', ticket: 'PCP-99856', purpose: 'plan_participation', aboutAPatient: true }, // "billing"
  { sid: 'CA7b7e8f5220814fac4fa83be843a0f23c', ticket: 'PCP-99862', purpose: 'service_inquiry', aboutAPatient: true }, // "a biopsy"
  { sid: 'CA897ef7a31e754b1eb15abd8721576a56', ticket: 'PCP-99898', purpose: 'service_inquiry', aboutAPatient: false }, // asked for a coordinator
];

describe('the 8 topic-only office filings of 2026-12-18', () => {
  it.each(TOPIC_ONLY_FILINGS)('$ticket ($sid, $purpose): the done intake names the "what do you need" question', async ({ sid, purpose, aboutAPatient }) => {
    const done = await intakeToTheEnd(sid, purpose, aboutAPatient);
    expect(done.nextQuestion).toBeUndefined();
    expect(done.nextStep).toBe('connect_answer_or_file');
    expect(done.guidance).toContain(WHAT_THEY_NEED_STEP);
    expect(done.guidance).toContain(FILING_LINE);
    // Asked before filing, never after: the question sits ahead of the filing step.
    expect(done.guidance.indexOf(WHAT_THEY_NEED_STEP)).toBeLessThan(done.guidance.indexOf(FILING_LINE));
  });
});

describe('guards', () => {
  it('the question is asked once and is not a refusal to file', () => {
    expect(WHAT_THEY_NEED_STEP).toMatch(/ask once/);
    expect(WHAT_THEY_NEED_STEP).toMatch(/Never ask it twice/);
    expect(WHAT_THEY_NEED_STEP).not.toMatch(/do not (file|call create_pcp_task)/i);
  });

  it('a caller who asked for a person is still put through first', async () => {
    const done = await intakeToTheEnd('CAg100000000000000000000000000001', 'service_inquiry', true);
    const g: string = done.guidance;
    expect(g).toContain('If the caller asked to speak to a person, call handoff_to_pcp now');
    expect(g).toContain(WHAT_THEY_NEED_STEP);
    expect(g.indexOf('If the caller asked to speak to a person, call handoff_to_pcp now')).toBeLessThan(g.indexOf(WHAT_THEY_NEED_STEP));
  });

  it('the patient branch keeps its own line and does not get the office one', async () => {
    const agent = agentFor('CAg200000000000000000000000000001');
    await call(agent, 'record_pcp_intake', { callPurpose: 'patient_caller' });
    await call(agent, 'record_pcp_intake', { callerName: 'Sam Example' });
    const done = await call(agent, 'record_pcp_intake', { patientDob: '1950-02-03' });
    expect(done.nextStep).toBe('file');
    expect(done.guidance).toContain('If you do not yet know what they need, ask that first.');
    expect(done.guidance).not.toContain(WHAT_THEY_NEED_STEP);
  });
});
