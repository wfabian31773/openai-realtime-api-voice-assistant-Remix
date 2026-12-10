/**
 * v313: ONE OPEN QUESTION BEFORE THE ON-CALL IS REFUSED, AND "SÍ, MUCHO" IS
 * NOT SEVERITY (Wayne, 2026-12-10).
 *
 * 1. After hours, when the caller has not described the symptom, the agent
 *    asks ONE simple open question before the on-call is refused
 *    (symptoms_not_stated_by_caller, the Spanish refusals; VA-95541 shape).
 * 2. "Sí, mucho" to the pain question gets the severity question, not the
 *    on-call (VA-95557 shape). A "fuerte" after it rings.
 *
 * The tool is invoked the way the SDK invokes it. Synthetic callers only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({
    success: true,
    ticketNumber: 'VA-FUNNEL',
    message: 'VA-FUNNEL',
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

const {
  createNoIvrAgent,
  erAdvisoryFor,
  ER_ADVICE_AFTER_A_FAILED_HANDOFF,
  isFunnelRefusal,
  REFUSED_ESCALATION_WHY,
  refusedEscalationNote,
  refusedEscalationResult,
  takeFunnelSecondPass,
  noteFunnelRefusal,
  resetFunnelStateForTests,
} = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');
const { recordCallerSpeech, releaseCallerSpeech, corroborate } = await import('../services/symptomCorroboration');

let n = 0;
const freshSid = () => `CA${(0xf0000 + ++n).toString(16).padStart(32, '0')}`;

async function agentFor(callSid: string, handoffImpl?: () => Promise<void>) {
  const handoff = vi.fn(handoffImpl ?? (async () => {}));
  const callId = `call-${callSid}`;
  const agent = await createNoIvrAgent(handoff, { callId, callSid, callerPhone: '5551230000' } as any);
  const tool = agent.tools.find((x: any) => x.name === 'escalate_to_human') as any;
  const escalate = async (args: Record<string, unknown>) => {
    const raw = await tool.invoke({}, JSON.stringify(args));
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const caller = (line: string) => recordCallerSpeech(callId, line);
  return { handoff, escalate, caller, callId };
}

/** Name and date of birth given, so the VA-76222 identity ask stands aside. */
const WHO = {
  caller_type: 'patient_urgent_medical',
  patient_first_name: 'Testa',
  patient_last_name: 'Example',
  patient_dob: '01/02/1960',
};

beforeEach(() => {
  resetGateAttempts();
  resetFunnelStateForTests();
});

describe('ruling 1: one open question before refusing', () => {
  it('English: refused once with the open question, then rings on what the caller describes', async () => {
    const a = await agentFor(freshSid());
    a.caller('hi I need to speak with the doctor on call about my eye');
    const first = await a.escalate({ ...WHO, reason: 'eye pain and sudden vision loss', symptoms_summary: 'eye pain and sudden vision loss' });
    expect(first.refused).toBe('symptoms_not_stated_by_caller');
    expect(first.message).toMatch(/What is happening with your eye right now\?/);
    expect(a.handoff).not.toHaveBeenCalled();
    a.caller('I suddenly lost the vision in my right eye about an hour ago');
    await a.escalate({ ...WHO, reason: 'sudden loss of vision in the right eye', symptoms_summary: 'sudden loss of vision in the right eye' });
    expect(a.handoff).toHaveBeenCalledTimes(1);
  });

  it('Spanish compound "Sí" (VA-95541 shape): the open question is given in Spanish', async () => {
    const a = await agentFor(freshSid());
    a.caller('Hola, necesito hablar con el doctor');
    a.caller('Sí');
    const first = await a.escalate({ ...WHO, reason: 'eye pain and vision change', symptoms_summary: 'eye pain and vision change' });
    expect(first.refused).toBe('symptoms_not_stated_by_caller');
    expect(first.message).toMatch(/¿Qué le está pasando con el ojo ahora mismo\?/);
    expect(a.handoff).not.toHaveBeenCalled();
  });

  it('a caller who still describes nothing is not rung on the second pass', async () => {
    const a = await agentFor(freshSid());
    a.caller('I need to talk to the doctor');
    await a.escalate({ ...WHO, reason: 'eye pain and vision change', symptoms_summary: 'eye pain and vision change' });
    a.caller('I just want to talk to him');
    await a.escalate({ ...WHO, reason: 'eye pain and vision change', symptoms_summary: 'eye pain and vision change' });
    expect(a.handoff).not.toHaveBeenCalled();
  });
});

describe('ruling 2: "Sí, mucho" gets the severity question', () => {
  it('VA-95557 shape: "Sí, mucho" is not severity; "fuerte" then rings', async () => {
    const a = await agentFor(freshSid());
    a.caller('Tengo el ojo rojo');
    const first = await a.escalate({ ...WHO, reason: 'red eye with severe pain', symptoms_summary: 'red eye with severe pain' });
    expect(first.refused).toBe('symptoms_not_stated_by_caller');
    a.caller('Sí, mucho');
    const second = await a.escalate({ ...WHO, reason: 'severe eye pain', symptoms_summary: 'severe eye pain' });
    expect(a.handoff).not.toHaveBeenCalled();
    expect(second.message).toMatch(/leve, moderado o fuerte/);
    a.caller('Fuerte, muy fuerte');
    await a.escalate({ ...WHO, reason: 'severe eye pain, caller says fuerte', symptoms_summary: 'severe eye pain' });
    expect(a.handoff).toHaveBeenCalledTimes(1);
  });
});
