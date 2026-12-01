/**
 * THE GATE'S FUNNEL, ON THE REAL AFTER-HOURS AGENT.
 *
 * Operator ruling 2026-11-30: floaters alone, a broken blood vessel, redness
 * or itching after surgery, and a symptom nobody called severe are not a
 * reason to ring the on-call provider. escalate_to_human is refused, files an
 * URGENT ticket in After Hours for the morning with the route note first, and
 * hands the model ONE funnel question. The next escalate_to_human is judged as
 * the relay of the caller's answer only when the caller has spoken since that
 * refusal, and only once per call; a batched sibling inside the two-second
 * window spends nothing, and a non-canonical CallSid never gets a second pass.
 *
 * Corpus SIDs from the operator's review, synthetic words in each call's
 * shape. No caller's words, name, date of birth or number is here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({
    success: true,
    ticketNumber: 'VA-TEST',
    message: 'VA-TEST',
  })),
}));

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: {} }));
vi.mock('../services/syncAgentService', () => ({
  SyncAgentService: {
    submitSimplifiedTicket: (p: Record<string, unknown>) => h.submitSimplifiedTicket(p),
    checkOpenTickets: async () => [],
    requiresCallback: () => true,
  },
}));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: {
    lookupByPhone: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 }),
    lookupByNameAndDOB: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 }),
  },
}));
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));

const { createNoIvrAgent, FUNNEL_QUESTION, FUNNEL_ROUTE_NOTE } = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');
const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');

/** A controlled clock, so the two-second batch window is exact. */
let now = 1_800_000_000_000;
let clock: ReturnType<typeof vi.spyOn> | undefined;
beforeEach(() => {
  resetGateAttempts();
  h.submitSimplifiedTicket.mockClear();
  clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => clock?.mockRestore());
const advance = (ms: number) => {
  now += ms;
};

const PATIENT = { patient_first_name: 'Testa', patient_last_name: 'Lake', patient_dob: '01/02/1960' };

async function agentFor(callSid: string) {
  const handoff = vi.fn(async () => {});
  const callId = `call-${callSid}`;
  releaseCallerSpeech(callId);
  const agent = await createNoIvrAgent(handoff, { callId, callSid, callerPhone: '5551234567' } as any);
  const escalate = async (args: Record<string, unknown>) => {
    const t = (agent as any).tools.find((x: any) => x.name === 'escalate_to_human');
    const raw = await t.invoke({}, JSON.stringify({ caller_type: 'patient_urgent_medical', ...PATIENT, ...args }));
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const say = (line: string) => recordCallerSpeech(callId, line);
  return { escalate, say, handoff };
}

describe('a funnel refusal files URGENT for the morning and asks ONE question', () => {
  it.each([
    ['floaters_only', 'CAf2350f298388c1a7e984421ed7704e20', 'I am seeing new floaters.', 'New floaters in the right eye'],
    ['blood_only', 'CA97fff76171acbe420b5ad011efcba49b', 'There is a red spot of blood on my eye.', 'Blood on the white of the eye'],
    [
      'post_op_minor_symptom',
      'CAf5f468832dc3400786fe3950b100ed0a',
      'I had surgery yesterday and my eye is red and itchy.',
      'Post-op patient with redness and itching',
    ],
    ['symptom_not_severe', 'CA4fa4856c60efe329ac05cf7f3ef0d461', 'My eye hurts.', 'Eye pain'],
  ] as const)('%s (%s)', async (code, sid, said, reason) => {
    const { escalate, say, handoff } = await agentFor(sid);
    say(said);
    const r = await escalate({ reason });
    expect(r).toMatchObject({ success: false, refused: code, ticket_filed: true });
    expect(r.message).toContain(FUNNEL_QUESTION[code]);
    expect(r.message).toMatch(/never tell the caller to call back/i);
    expect(handoff).not.toHaveBeenCalled();
    expect(h.submitSimplifiedTicket).toHaveBeenCalledTimes(1);
    const filed = h.submitSimplifiedTicket.mock.calls[0][0];
    expect(filed.departmentId).toBe(8);
    expect(filed.priority).toBe('urgent');
    expect(filed.suggestedUrgent).toBe(true);
    expect(String(filed.additionalDetails).split('\n')[0]).toBe(FUNNEL_ROUTE_NOTE[code]);
    expect(String(filed.reasonForCalling)).not.toContain('URGENT FOR THE MORNING');
  });
});

describe('the second pass', () => {
  // The corpus call's shape (CA4fa4856c60efe329ac05cf7f3ef0d461), one fresh
  // SID per test: the agent keeps a sanctioned escalation per call.
  let n = 0;
  let SID = '';
  beforeEach(() => {
    SID = `CA${(0x4fa4 * 0x10000 + ++n).toString(16).padStart(32, '0')}`;
  });

  it('rings once the caller has answered the question, on the relay of their answer', async () => {
    const { escalate, say, handoff } = await agentFor(SID);
    say('My eye hurts.');
    expect(await escalate({ reason: 'Eye pain' })).toMatchObject({ refused: 'symptom_not_severe' });
    advance(8_000);
    say('Yes.');
    const r = await escalate({ reason: 'Severe eye pain' });
    expect(r.success).toBe(true);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('does not ring when the caller has said nothing since the refusal', async () => {
    const { escalate, say, handoff } = await agentFor(SID);
    say('My eye hurts.');
    await escalate({ reason: 'Eye pain' });
    advance(8_000);
    const r = await escalate({ reason: 'Severe eye pain' });
    expect(r).toMatchObject({ success: false, refused: 'symptom_not_severe' });
    expect(handoff).not.toHaveBeenCalled();
  });

  it('is granted once per call: a second answered refusal does not ring', async () => {
    const { escalate, say, handoff } = await agentFor(SID);
    say('My eye hurts.');
    await escalate({ reason: 'Eye pain' });
    advance(8_000);
    // The second escalation still refuses (no severity in the model's text either).
    await escalate({ reason: 'Eye pain' });
    advance(8_000);
    say('Yes.');
    const r = await escalate({ reason: 'Severe eye pain' });
    expect(r).toMatchObject({ success: false, refused: 'symptom_not_severe' });
    expect(handoff).not.toHaveBeenCalled();
  });

  it('a batched sibling inside two seconds spends nothing', async () => {
    const { escalate, say, handoff } = await agentFor(SID);
    say('My eye hurts.');
    await escalate({ reason: 'Eye pain' });
    advance(400);
    expect(await escalate({ reason: 'Eye pain' })).toMatchObject({ refused: 'symptom_not_severe' });
    advance(8_000);
    say('Yes.');
    const r = await escalate({ reason: 'Severe eye pain' });
    expect(r.success).toBe(true);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('a non-canonical CallSid never gets a second pass', async () => {
    const { escalate, say, handoff } = await agentFor('unknown');
    say('My eye hurts.');
    await escalate({ reason: 'Eye pain' });
    advance(8_000);
    say('Yes.');
    const r = await escalate({ reason: 'Severe eye pain' });
    expect(r).toMatchObject({ success: false, refused: 'symptom_not_severe' });
    expect(handoff).not.toHaveBeenCalled();
  });

  it('a second refusal files on the same call key, never as a second ticket', async () => {
    const { escalate, say } = await agentFor(SID);
    say('My eye hurts.');
    await escalate({ reason: 'Eye pain' });
    advance(8_000);
    await escalate({ reason: 'Eye pain' });
    // The sink's per-call claim collapses these onto one ticket; the agent
    // never asks it for a second one.
    for (const [p] of h.submitSimplifiedTicket.mock.calls) {
      expect(p.callSid).toBe(SID);
      expect(p.secondTicketOnThisCall).toBeUndefined();
    }
  });
});

describe('post_op_medication is as before, with the narrowed symptom list', () => {
  it('a missing post-op prescription is refused, files urgent, and names new pain, vision or discharge', async () => {
    const { escalate, say, handoff } = await agentFor('CA0000000000000000000000000000fe11');
    say('I had surgery today and my eye drops were not at the pharmacy.');
    const r = await escalate({ reason: 'Post-op patient, prescription eye drops not at the pharmacy' });
    expect(r).toMatchObject({ success: false, refused: 'post_op_medication', ticket_filed: true });
    expect(r.message).toMatch(/new pain, a change in vision or discharge/);
    expect(r.message).not.toMatch(/redness/i);
    expect(handoff).not.toHaveBeenCalled();
    const filed = h.submitSimplifiedTicket.mock.calls[0][0];
    expect(filed.departmentId).toBe(8);
    expect(filed.priority).toBe('urgent');
  });
});
