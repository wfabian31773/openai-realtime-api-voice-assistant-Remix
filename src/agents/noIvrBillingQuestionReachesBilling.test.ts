/**
 * AN AFTER-HOURS QUESTION ABOUT A BILL THAT ALREADY HAPPENED FILES IN BILLING,
 * ON THE REAL AGENT (v281).
 *
 * Operator, 2026-11-30: "only true billing questions, billing does not take
 * payments for surgery or any other procedure, they just collect and resolve
 * billing questions after the fact, not a price for surgery or anything like
 * that." Corpus: VA-90396 (CA99e14e5aa6b376d077f60da9659d9f09, a refund) and
 * VA-79802 (CA9ea7eb5aec134c4776e5cfd95574d79a, a balance), both filed outside
 * Billing and moved there by staff.
 *
 * Driven through the tool the way the SDK invokes it, because the routing
 * module proven alone proves the module and not that this lane sends what it
 * decides (failure mode 10). Synthetic caller and synthetic words throughout.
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


describe('a bill that already happened files in Billing', () => {
  it('a refund (VA-90396) files in Billing as a refund request, with the note', async () => {
    const { agent } = await agentFor();
    const r = await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'billing_question',
      request_summary: 'Caller has been waiting months for a refund check she was promised.',
    });
    expect(r.success).toBe(true);
    const p = lastSubmit();
    expect(p.departmentId).toBe(4);
    expect(p.suggestedRequestTypeId).toBe(15);
    expect(p.suggestedRequestReasonId).toBe(69);
    expect(p.additionalDetails).toMatch(/BILLING:/);
    expect(p.reasonForCalling, 'the note never displaces the head of the description').not.toMatch(/^BILLING:/);
  });

  it('a balance (VA-79802) files in Billing as a balance question', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'billing_question',
      request_summary: 'Caller asks what her current account balance is.',
    });
    const p = lastSubmit();
    expect(p.departmentId).toBe(4);
    expect(p.suggestedRequestTypeId).toBe(15);
    expect(p.suggestedRequestReasonId).toBe(68);
  });

  it('a bill filed under another category still files in Billing (the words decide)', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'general_question',
      request_summary: 'Caller received a statement for a visit and her insurance should have covered it.',
    });
    expect(lastSubmit().departmentId).toBe(4);
  });
});

describe('what Billing does not take does not file there', () => {
  it('a price question tagged billing_question does not route to Billing', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'billing_question',
      request_summary: 'Caller wants to know how much an eye exam costs without insurance.',
    });
    const p = lastSubmit();
    expect(p.departmentId).not.toBe(4);
    expect(String(p.additionalDetails ?? '')).not.toMatch(/BILLING:/);
  });

  it('a bill for a surgery does not route to Billing', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'billing_question',
      request_summary: 'Caller got a bill for her cataract surgery and has a question about it.',
    });
    expect(lastSubmit().departmentId).not.toBe(4);
  });

  it('paying a deposit for a procedure does not route to Billing', async () => {
    const { agent } = await agentFor();
    await call(agent, 'create_ticket', {
      ...TICKET,
      request_category: 'billing_question',
      request_summary: 'Caller wants to pay the deposit for LASIK before the consultation.',
    });
    expect(lastSubmit().departmentId).not.toBe(4);
  });
});
