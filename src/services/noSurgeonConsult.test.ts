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
