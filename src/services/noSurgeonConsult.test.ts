import { describe, it, expect, beforeEach } from 'vitest';
import {
  refileWithoutSurgeon,
  isSpanishCall,
  noSurgeonDestination,
  NO_SURGEON_FILING,
  NO_SURGEON_FILING_SPANISH,
} from './noSurgeonConsult';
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

describe('the no-surgeon destination defers to the language rule', () => {
  it('table pins: English HVA 9/32, Spanish OCS 15/57', () => {
    expect(noSurgeonDestination('en')).toBe(NO_SURGEON_FILING);
    expect(noSurgeonDestination('es')).toBe(NO_SURGEON_FILING_SPANISH);
    expect(NO_SURGEON_FILING).toMatchObject({ departmentId: 9, requestTypeId: 32 });
    expect(NO_SURGEON_FILING_SPANISH).toMatchObject({ departmentId: 15, requestTypeId: 57 });
  });

  it('isSpanishCall: a tag decides; with no tag, plainly Spanish words do', () => {
    expect(isSpanishCall('es', 'I need an appointment')).toBe(true);
    expect(isSpanishCall('es-MX', '')).toBe(true);
    expect(isSpanishCall('en', 'necesito una cita para la cirugia')).toBe(false);
    expect(isSpanishCall(undefined, 'Necesito una cita para la cirugia de cataratas con el doctor')).toBe(true);
    expect(isSpanishCall(undefined, 'Wants the next available appointment for cataract surgery')).toBe(false);
    expect(isSpanishCall(undefined, '')).toBe(false);
  });

  it('English: HVA type 32 with a reason; Surgery-only fields dropped', () => {
    const out = refileWithoutSurgeon(params(), 'new appointment please') as any;
    expect(out).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 146 });
    expect(out.providerId).toBeUndefined();
    expect(out.routingAskExhausted).toBeUndefined();
  });

  it('Spanish by the call-language tag (the teardown and outbox paths carry only callSid): OCS 15 / 57, no reason', () => {
    noteCallLanguage(SID, 'es');
    const out = refileWithoutSurgeon(params(), 'new appointment please') as any;
    expect(out).toMatchObject({ departmentId: 15, requestTypeId: 57 });
    expect(out).not.toHaveProperty('requestReasonId');
    expect(out).not.toHaveProperty('providerId');
    expect(out).not.toHaveProperty('routingAskExhausted');
    expect(out.callData.transcript).toMatch(/NO SURGEON/);
  });

  it('Spanish by the caller words when no tag exists (a swept call)', () => {
    const out = refileWithoutSurgeon(params(), 'Necesito una cita para la cirugia de cataratas con el doctor') as any;
    expect(out).toMatchObject({ departmentId: 15, requestTypeId: 57 });
  });
});
