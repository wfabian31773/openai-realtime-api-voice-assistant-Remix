/**
 * TRIAGE BEFORE THE ON-CALL PHONE RINGS, ON THE REAL AGENT (Wayne, 2026-12-12).
 *
 * A vision emergency only the model described gets the triage questions and
 * NOTHING is filed: a caller who then states an emergency rings with no extra
 * ticket beside the transfer record; one who does not is filed once, URGENT
 * for the After Hours team, on the second pass. Synthetic callers only; the
 * gate's corpus is src/services/onCallTriageBeforeTheRing.test.ts.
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

const { createNoIvrAgent, resetFunnelStateForTests } = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');
const { recordCallerSpeech } = await import('../services/symptomCorroboration');

let n = 0;
const freshSid = () => `CA${(0xe7000 + ++n).toString(16).padStart(32, '0')}`;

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
  h.submitSimplifiedTicket.mockClear();
});

const REASON = 'Patient waiting on a technician callback about vision. Possible sudden vision loss.';

describe('triage first, on the agent', () => {
  it('the first escalation asks the triage questions, files nothing and rings nothing', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('The tech was supposed to call me back about a lack of vision.');
    caller('Since today, I called twice.');
    const r = await escalate({ ...WHO, reason: REASON });
    expect(r.success).toBe(false);
    expect(r.triage_first).toBe(true);
    expect(r.message).toMatch(/When did this start/);
    expect(handoff).not.toHaveBeenCalled();
    expect(h.submitSimplifiedTicket).not.toHaveBeenCalled();
  });

  it('the caller then says it went suddenly: rings, and only the transfer record is filed', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('The tech was supposed to call me back about a lack of vision.');
    await escalate({ ...WHO, reason: REASON });
    caller('It went dark all of a sudden this afternoon.');
    const r = await escalate({ ...WHO, reason: 'Vision went dark suddenly this afternoon.' });
    expect(r.success).toBe(true);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('the caller describes no emergency: filed once, URGENT to After Hours, never rings, and a third try stays refused', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('The tech was supposed to call me back about a lack of vision.');
    await escalate({ ...WHO, reason: REASON });
    caller('It has been slowly getting worse for two weeks. They saw me yesterday.');
    const second = await escalate({ ...WHO, reason: REASON });
    expect(second.refused).toBe('triage_no_emergency');
    expect(second.ticket_filed).toBe(true);
    expect(h.submitSimplifiedTicket).toHaveBeenCalledTimes(1);
    const p = h.submitSimplifiedTicket.mock.calls[0][0];
    expect(p.departmentId).toBe(8);
    expect(p.priority).toBe('urgent');
    expect(p.additionalDetails).toMatch(/NOT SANCTIONED \(triage_no_emergency\)/);
    caller('Please, I want the doctor.');
    const third = await escalate({ ...WHO, reason: REASON });
    expect(third.success).toBe(false);
    expect(third.triage_first).toBeUndefined();
    expect(handoff).not.toHaveBeenCalled();
  });
});
