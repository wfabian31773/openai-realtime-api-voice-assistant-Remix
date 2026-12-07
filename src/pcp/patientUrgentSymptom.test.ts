/**
 * ai-bridge #124 (VA-94247) on the PCP PATIENT path: it cannot transfer, so an
 * urgent symptom files to After Hours, department 8, type 34, reason 159,
 * priority urgent, through the same legacy create-ticket payload (Wayne
 * 2026-12-06). The pcp-ticket endpoint is never called for a patient. Redness
 * alone and over-time worsening stay routine; unclear timing is asked once.
 * Synthetic failure shapes; only the ticketing boundary is faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RunContext } from '@openai/agents';
import type { CreateTicketParams, CreateTicketResponse } from '../../server/services/ticketingApiClient';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
vi.mock('../../server/db', () => ({ db: {} }));

const ticketing = vi.hoisted(() => ({
  createTicket: vi.fn<(params: CreateTicketParams) => Promise<CreateTicketResponse>>(),
  createPcpTicket: vi.fn(),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { pcpDirector } = await import('./director');
const { resetGateAttempts } = await import('../tools/gateAttempts');

let sequence = 0;
function patientCall() {
  const n = ++sequence;
  const callId = `pcp-patient-urgent-${n}`;
  const callSid = `CA00000000000000000000000000600${String(n).padStart(3, '0')}`;
  const agent = createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' }), { callId, callSid });
  pcpDirector.update(callId, {
    callPurpose: 'patient_caller',
    callerIsThePatient: true,
    callerName: 'Synthetic Patient',
    callbackNumber: '5005550006',
    patientDob: '1950-02-03',
  });
  const file = async (narrative: string) => {
    const tool = agent.tools.find((candidate) => candidate.name === 'create_pcp_task')!;
    if (!('invoke' in tool)) throw new Error('create_pcp_task must be a function tool');
    const raw = await tool.invoke(new RunContext({ history: [] }), JSON.stringify({ narrative, urgency: 'normal' }));
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  return { callId, file };
}

beforeEach(() => {
  ticketing.createTicket.mockReset();
  ticketing.createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST-124' });
  ticketing.createPcpTicket.mockReset();
  resetGateAttempts();
});

describe('an urgent symptom files to After Hours, urgent, on create-ticket', () => {
  it("VA-94247's shape", async () => {
    const { file } = patientCall();
    const result = await file('Two days after my injection my eyes are too irritated to open.');
    expect(result).toMatchObject({ success: true, ticketNumber: 'VA-TEST-124' });
    expect(result.routed_to).toBeUndefined();
    const p = ticketing.createTicket.mock.calls[0][0];
    expect(p).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    // Who and how to reach them, as on any patient filing (Rule Zero carry).
    expect(p).toMatchObject({ patientFirstName: 'Synthetic', patientLastName: 'Patient', patientPhone: '5005550006', patientBirthYear: '1950' });
    expect(p.description).not.toMatch(/911|on-call|emergency/i);
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
  });

  it('a scheduling purpose does not send it to the HVA Hub', async () => {
    const { callId, file } = patientCall();
    pcpDirector.update(callId, { callPurpose: 'reschedule_appointment' });
    await file('My vision suddenly dropped and I need to move my appointment.');
    expect(ticketing.createTicket.mock.calls[0][0]).toMatchObject({ departmentId: 8, requestReasonId: 159, priority: 'urgent' });
  });
});

describe('routine stays routine', () => {
  it.each([
    ['redness only', 'My eye is red and I would like someone to call me about it.'],
    ['gradual', 'My vision has been getting worse over the months and I want an appointment.'],
  ])('%s', async (_label, narrative) => {
    const { file } = patientCall();
    await file(narrative);
    const p = ticketing.createTicket.mock.calls[0][0];
    expect(p.departmentId).not.toBe(8);
    expect(p.priority).not.toBe('urgent');
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
  });
});

describe('unclear timing is asked once', () => {
  it('first attempt asks sudden or gradual; the second files', async () => {
    const { file } = patientCall();
    const first = await file('My vision is worse in my left eye and I would like a call back.');
    expect(first).toMatchObject({ success: false, say: 'Did that come on suddenly, or gradually over time?' });
    expect(ticketing.createTicket).not.toHaveBeenCalled();
    const second = await file('My vision is worse in my left eye and I would like a call back.');
    expect(second).toMatchObject({ success: true });
    expect(ticketing.createTicket.mock.calls[0][0].departmentId).not.toBe(8);
  });
});
