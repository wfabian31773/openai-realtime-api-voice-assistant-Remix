import { describe, it, expect, beforeEach } from 'vitest';
import { refileWithoutSurgeon, NO_SURGEON_FILING } from './noSurgeonConsult';
import { noteCallLanguage, resetCallLanguagesForTests } from './callLanguage';

const SID = 'CAa1b2c3d4e5f60718293a4b5c6d7e8f90';
const params = (over: Record<string, unknown> = {}) => ({
  departmentId: 2,
  requestTypeId: 65,
  requestReasonId: 400,
  providerId: 12,
  routingAskExhausted: true,
  description: 'Consult request',
  callSid: SID,
  ...over,
});

beforeEach(() => resetCallLanguagesForTests());

describe('the no-surgeon destination: one filing; the language rule moves Spanish at the shared filing point', () => {
  it('table pin: HVA 9/32', () => {
    expect(NO_SURGEON_FILING).toMatchObject({ departmentId: 9, requestTypeId: 32 });
  });

  it('English: HVA type 32 with a reason; Surgery-only fields dropped', () => {
    const out = refileWithoutSurgeon(params(), 'new appointment please') as any;
    expect(out).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 146 });
    expect(out.providerId).toBeUndefined();
    expect(out.routingAskExhausted).toBeUndefined();
  });

  it('Spanish-tagged call refiles like English (HVA 9/32/146); spanishSchedulingToOcs moves it to OCS at createTicketDurable', () => {
    noteCallLanguage(SID, 'es');
    const out = refileWithoutSurgeon(params(), 'new appointment please') as any;
    expect(out).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 146 });
    expect(out).not.toHaveProperty('providerId');
    expect(out).not.toHaveProperty('routingAskExhausted');
    expect(out.callData.transcript).toMatch(/NO SURGEON/);
  });
});

/**
 * v313 (Wayne, 2026-12-10): a surgery-line call with no surgeon that is not
 * about scheduling stays a Surgery ticket with the unassigned exit; only a
 * scheduling need refiles as an appointment request. Synthetic wording only;
 * the Dec 9 shapes are VA-95684 (status follow-up, 534) and VA-95640 (arrival
 * time, 532).
 */
describe('v313: only a scheduling need refiles', async () => {
  const { noSurgeonNeedIsScheduling } = await import('./noSurgeonConsult');
  const { guardSurgeonTie } = await import('./surgeonTie');

  it.each([
    ['I have a question about my surgery payment', 535, false],
    ['calling about the balance on my deposit', 533, false],
    ['question about my eye drops after surgery', 535, false],
    ['New patient referred for cataract surgery, wants to find out about options', 535, true],
    ['checking on the status of my paperwork', 534, false],
    ['what time do I arrive and who drives me', 532, false],
    ['quiero saber sobre el pago de la cirugia', 535, false],
    ['I need to schedule a consult for cataract surgery', 535, true],
    ['I want to book an appointment', 535, true],
    ['I need to reschedule my surgery', 531, true],
    ['new cataract consult', 42, true],
    ['necesito una cita', 535, true],
    ['I need to pay my consultation deposit', 535, false],
  ] as const)('%s (reason %s) -> scheduling %s', (text, reason, expected) => {
    expect(noSurgeonNeedIsScheduling(text, reason)).toBe(expected);
  });

  const base = {
    departmentId: 2, requestTypeId: 65, requestReasonId: 535, routingAskExhausted: true,
    callData: { agentUsed: 'surgery', callSid: SID }, callSid: SID,
  } as any;

  it('guard: a payment question with no surgeon stays Surgery with the unassigned exit', async () => {
    const out = await guardSurgeonTie({ ...base, description: 'question about my surgery payment' });
    expect(out.outcome).toBe('kept');
    expect(out.params).toMatchObject({ departmentId: 2, routingAskExhausted: true });
  });

  it('guard: a consult request with no surgeon still refiles as an appointment request', async () => {
    const out = await guardSurgeonTie({ ...base, description: 'I need a cataract consult appointment' });
    expect(out.outcome).toBe('no_surgeon_refiled');
    expect(out.params).toMatchObject({ departmentId: 9, requestTypeId: 32 });
  });
});
