/**
 * Dec 8 2026 Support Desk run on the PCP PATIENT path (/voice/pcp): VA-94954
 * (eye pain after a YAG, called terrible) and VA-94826 (blood in a swollen
 * eye) filed routine through create-ticket and sat overnight. Same check as
 * every other non-transfer line now: urgent files After Hours dept 8, type
 * 34, reason 159, priority urgent, on the same legacy create-ticket payload
 * with already-allowed fields; pcp-ticket (.strict()) is never called and
 * nothing new is added to any payload. Redacted replay fixtures plus
 * synthetic wording; only the ticketing boundary is faked.
 */
import { VA_94826, VA_94954 } from '../services/fixtures/urgentReplayDec8';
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


const AFTER_HOURS_URGENT = { departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' };
const ALLOWED_KEYS = new Set([
  'departmentId', 'requestTypeId', 'requestReasonId', 'patientFirstName', 'patientLastName', 'patientBirthYear',
  'patientBirthMonth', 'patientBirthDay', 'patientDob', 'patientPhone', 'preferredContactMethod', 'description',
  'priority', 'idempotencyKey', 'callData',
]);

describe('urgent on the PCP patient path', () => {
  it.each([
    ['VA-94954 redacted caller words', VA_94954.callerTurns.join(' ')],
    ['English: severe eye pain', 'I have terrible eye pain and I need a call back.'],
    ['English: pain after an injection', 'After the injection yesterday my eye hurts.'],
    ['Spanish: pain after surgery', 'Después de la cirugía me duele el ojo.'],
    ['Spanish: severe pain', 'Tengo un dolor insoportable en el ojo.'],
  ])('%s files After Hours, urgent, on create-ticket only', async (_label, narrative) => {
    const { file } = patientCall();
    const result = await file(narrative);
    expect(result).toMatchObject({ success: true });
    const p = ticketing.createTicket.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(p).toMatchObject(AFTER_HOURS_URGENT);
    expect(p.description).not.toMatch(/911|on-call|emergency/i);
    for (const k of Object.keys(p)) expect(ALLOWED_KEYS.has(k), `unexpected field ${k}`).toBe(true);
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
  });

  it('VA-94826 redacted caller words: one blood question, then urgent on a yes', async () => {
    const { file } = patientCall();
    const narrative = VA_94826.callerTurns.join(' ');
    const first = await file(narrative);
    expect(first).toMatchObject({
      success: false,
      say: 'Was there an injury to the eye, or do you have severe pain or a sudden change in your vision?',
    });
    expect(ticketing.createTicket).not.toHaveBeenCalled();
    await file(`${narrative} Yes, there was an injury.`);
    expect(ticketing.createTicket.mock.calls[0][0]).toMatchObject(AFTER_HOURS_URGENT);
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
  });

  it('plain eye pain: one severity question; "severe" files urgent, Spanish "leve" stays routine', async () => {
    const a = patientCall();
    expect(await a.file('My eye hurts and I want a call back.')).toMatchObject({
      success: false,
      say: 'Would you call the pain mild, moderate or severe?',
    });
    await a.file('My eye hurts and I want a call back. Severe.');
    expect(ticketing.createTicket.mock.calls[0][0]).toMatchObject(AFTER_HOURS_URGENT);

    ticketing.createTicket.mockClear();
    resetGateAttempts();
    const b = patientCall();
    expect(await b.file('Me duele el ojo y quiero que me llamen.')).toMatchObject({ success: false });
    await b.file('Me duele el ojo y quiero que me llamen. Leve.');
    const p = ticketing.createTicket.mock.calls[0][0];
    expect(p.departmentId).not.toBe(8);
    expect(p.priority).not.toBe('urgent');
  });
});

describe('routine stays routine on the PCP patient path', () => {
  it.each([
    ['English: redness alone', 'My eye is red and I would like someone to call me about it.'],
    ['Spanish: redness alone', 'Tengo el ojo rojo y quiero que me llamen.'],
    ['English: gradual worsening', 'My vision has been getting worse over the months and I want an appointment.'],
    ['Spanish: gradual worsening', 'Mi vista ha empeorado poco a poco y quiero una cita.'],
  ])('%s', async (_label, narrative) => {
    const { file } = patientCall();
    const result = await file(narrative);
    expect(result.say ?? '').not.toMatch(/mild, moderate or severe|injury to the eye|suddenly, or gradually/);
    const p = ticketing.createTicket.mock.calls[0][0];
    expect(p.departmentId).not.toBe(8);
    expect(p.priority).not.toBe('urgent');
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
  });
});
