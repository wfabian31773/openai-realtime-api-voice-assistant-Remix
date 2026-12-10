/**
 * v297: A SPANISH-SPEAKING CALLER'S APPOINTMENT OR CONSULT FILES TO THE OCS HUB.
 *
 * Support Desk audit of 117 voice-filed tickets, 2026-12-08: 11 Spanish
 * appointment and consult callers were filed to the HVA Hub, Optical, Surgery
 * or After Hours instead of OCS Hub (VA-95039, VA-95268, VA-95347, VA-95177,
 * VA-95009, VA-95279, VA-95253, VA-95141). The ticketing app's master routing
 * table (ticketing-app #478, merged 5a346b6, lib/routing/crosswalk.ts):
 *   R-028  appointment_new / reschedule, caller_language 'es'  -> ocs_hub (15), type 57
 *   R-038  consult, by_language: spanish -> ocs_hub (15), type 57; else hva_hub (9), type 32
 *   R-030  cancel / confirm -> by language too when it files (v315; the live gate is untouched).
 *   R-008  records -> Medical Records whoever calls: untouched.
 *   R-035  an urgent follow-up -> After Hours (8), type 34: urgent wins over language.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  OCS_HUB_DEPARTMENT_ID,
  SPANISH_OUTREACH_REQUEST_TYPE_ID,
  SPANISH_OUTREACH_SCHEDULING_REASON_ID,
  isSpanishLanguage,
  routeSpanishSchedulingToOcs,
  spanishSchedulingRule,
  spanishSubmitRoute,
  type SchedulingFiling,
} from './spanishSchedulingToOcs';
import { noteCallLanguage, resetCallLanguagesForTests } from './callLanguage';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';

const SID = 'CA' + '0'.repeat(31) + '7';

afterEach(() => resetCallLanguagesForTests());

describe('the ids come from the routing table, not a guess', () => {
  it('OCS Hub is department 15 and the Spanish outreach type is 57 (crosswalk.ts:42, :209, :246)', () => {
    expect(OCS_HUB_DEPARTMENT_ID).toBe(15);
    expect(SPANISH_OUTREACH_REQUEST_TYPE_ID).toBe(57);
    // Type 57 "Spanish Outreach Request", reason 299 "Appointment/Scheduling
    // Related": the ticketing app's live department-15 taxonomy, 2026-12-08.
    expect(SPANISH_OUTREACH_SCHEDULING_REASON_ID).toBe(299);
  });
});

describe('isSpanishLanguage', () => {
  it.each(['es', 'ES', 'es-MX', 'es-US', 'spanish', 'Spanish'])('%s is Spanish', (t) => {
    expect(isSpanishLanguage(t)).toBe(true);
  });
  it.each([undefined, '', 'en', 'en-US', 'pt', 'other:es', 'esp'])('%s is not', (t) => {
    expect(isSpanishLanguage(t as string | undefined)).toBe(false);
  });
});

describe('spanishSchedulingRule: which filings move (R-028, R-038)', () => {
  const hva = (reason?: number) => ({ departmentId: 9, requestTypeId: 32, requestReasonId: reason });

  it.each([
    [146, 'R-028'], // new appointment
    [147, 'R-028'], // reschedule
    [150, 'R-028'], // availability inquiry: asking for an appointment
    [151, 'R-028'], // same-day appointment
    [152, 'R-038'], // specialist referral appointment: a consult
  ])('HVA type 32 reason %s from a Spanish call -> %s', (reason, rule) => {
    expect(spanishSchedulingRule(hva(reason), 'es')).toBe(rule);
  });

  it('HVA scheduling with no type or reason yet (the after-hours scheduling route) -> R-028', () => {
    expect(spanishSchedulingRule({ departmentId: 9 }, 'es')).toBe('R-028');
    expect(spanishSchedulingRule({ departmentId: 9, requestTypeId: 32 }, 'es')).toBe('R-028');
  });

  it('v315: cancel (148) and confirm (149) that file move under R-030 (VA-96114, VA-95702, VA-95898)', () => {
    expect(spanishSchedulingRule(hva(148), 'es')).toBe('R-030');
    expect(spanishSchedulingRule(hva(149), 'es')).toBe('R-030');
    expect(spanishSchedulingRule(hva(149), 'en')).toBeNull();
    expect(spanishSchedulingRule({ ...hva(148), priority: 'urgent' }, 'es')).toBeNull();
  });

  it('other HVA work (interpreter, eligibility) stays; the catch-all moves under decision 1 (v315)', () => {
    expect(spanishSchedulingRule({ departmentId: 9, requestTypeId: 54, requestReasonId: 293 }, 'es')).toBeNull();
    expect(spanishSchedulingRule({ departmentId: 9, requestTypeId: 37, requestReasonId: 178 }, 'es')).toBeNull();
    expect(spanishSchedulingRule({ departmentId: 9, requestTypeId: 69, requestReasonId: 539 }, 'es')).toBe('OTHER');
  });

  it('a surgery request with no surgeon after the one ask is a consult (G6 -> R-038) and moves', () => {
    expect(spanishSchedulingRule({ departmentId: 2, requestTypeId: 10, requestReasonId: 42, routingAskExhausted: true }, 'es'))
      .toBe('R-038');
  });

  it('a surgery request with a surgeon stays in Surgery (R-004); so does the first, unasked attempt', () => {
    expect(spanishSchedulingRule({ departmentId: 2, requestTypeId: 10, requestReasonId: 42, providerId: 31, routingAskExhausted: true }, 'es')).toBeNull();
    expect(spanishSchedulingRule({ departmentId: 2, requestTypeId: 10, requestReasonId: 42 }, 'es')).toBeNull();
  });

  it('pre-surgery drops (type 65, R-023) stay in Surgery even with no surgeon', () => {
    expect(spanishSchedulingRule({ departmentId: 2, requestTypeId: 65, routingAskExhausted: true }, 'es')).toBeNull();
  });

  it('records, optical, tech, billing and after-hours work never move', () => {
    for (const departmentId of [1, 3, 4, 8, 16, 18]) {
      expect(spanishSchedulingRule({ departmentId, requestTypeId: 32, requestReasonId: 146 }, 'es')).toBeNull();
    }
  });

  it('URGENT WINS OVER LANGUAGE: an urgent filing never moves (#556, #557)', () => {
    expect(spanishSchedulingRule({ ...hva(146), priority: 'urgent' }, 'es')).toBeNull();
    expect(spanishSchedulingRule({ ...URGENT_NON_TRANSFER_FILING }, 'es')).toBeNull();
    expect(spanishSchedulingRule({ departmentId: 2, routingAskExhausted: true, priority: 'urgent' }, 'es')).toBeNull();
  });

  it('ENGLISH NEVER MOVES: no language, English, or another language', () => {
    for (const lang of [undefined, 'en', 'pt']) {
      expect(spanishSchedulingRule(hva(146), lang)).toBeNull();
      expect(spanishSchedulingRule(hva(152), lang)).toBeNull();
      expect(spanishSchedulingRule({ departmentId: 2, routingAskExhausted: true }, lang)).toBeNull();
    }
  });
});

describe('routeSpanishSchedulingToOcs: the create-ticket triple', () => {
  const base = {
    departmentId: 9, requestTypeId: 32, requestReasonId: 147, patientPhone: '5555550100',
    description: 'Wants to move an appointment.', priority: 'medium' as const,
    callData: { callSid: SID }, idempotencyKey: `call-${SID}`,
  };

  it('reads the call language the bridge wrote and files OCS 15 / 57 / 299', () => {
    noteCallLanguage(SID, 'es');
    const { params, rule } = routeSpanishSchedulingToOcs(base);
    expect(rule).toBe('R-028');
    expect(params).toMatchObject({ departmentId: 15, requestTypeId: 57, requestReasonId: 299 });
    // Nothing else changes: the description is the caller's SMS body.
    expect(params.description).toBe(base.description);
    expect(params.priority).toBe('medium');
    expect(params.idempotencyKey).toBe(base.idempotencyKey);
  });

  it('a call that never switched to Spanish files exactly as before (same object)', () => {
    const { params, rule } = routeSpanishSchedulingToOcs(base);
    expect(rule).toBeNull();
    expect(params).toBe(base);
  });

  it('an explicit language wins over the store (the replay harness passes one)', () => {
    noteCallLanguage(SID, 'es');
    expect(routeSpanishSchedulingToOcs(base, 'en').rule).toBeNull();
    expect(routeSpanishSchedulingToOcs({ ...base, callData: undefined }, 'es').rule).toBe('R-028');
  });

  it('a no-surgeon surgery consult drops the surgery-only exit flag and any surgeon field', () => {
    noteCallLanguage(SID, 'es');
    const { params } = routeSpanishSchedulingToOcs({
      ...base, departmentId: 2, requestTypeId: 10, requestReasonId: 42, routingAskExhausted: true,
      lastProviderSeen: 'unknown',
    });
    expect(params).toMatchObject({ departmentId: 15, requestTypeId: 57, requestReasonId: 299 });
    expect(params.routingAskExhausted).toBeUndefined();
    expect(params.lastProviderSeen).toBeUndefined();
  });
});

describe('spanishSubmitRoute: the /submit-ticket shape (after-hours line)', () => {
  it('an after-hours Other moves to OCS Other, unless its text names a symptom, a result, a drop or optical work (Codex P2 on #579)', () => {
    noteCallLanguage(SID, 'es');
    const other = { callSid: SID, departmentId: 1, suggestedRequestTypeId: 66, suggestedRequestReasonId: 536 };
    const moved = spanishSubmitRoute({ ...other, reasonForCalling: 'Question', additionalDetails: 'Wants a call back' });
    expect(moved.rule).toBe('OTHER');
    expect(moved.params).toMatchObject({ departmentId: 15, suggestedRequestTypeId: 75, suggestedRequestReasonId: 545 });
    for (const text of ['her eye is red and painful', 'asking about test results', 'needs her eye drops refilled', 'glasses are ready for pickup']) {
      expect(spanishSubmitRoute({ ...other, reasonForCalling: 'Question', additionalDetails: text }).rule).toBeNull();
    }
    resetCallLanguagesForTests();
  });

  it('generic order / pick-up words guard only the Optical queue (Codex P2 on #579)', () => {
    const f = { requestTypeId: 69, requestReasonId: 539, description: 'wants to pick up a form' };
    expect(routeSpanishSchedulingToOcs({ departmentId: 9, ...f }, 'Spanish').rule).toBe('OTHER');
    expect(routeSpanishSchedulingToOcs({ departmentId: 1, requestTypeId: 66, requestReasonId: 536, description: 'wants to pick up an order' }, 'Spanish').rule).toBeNull();
    expect(routeSpanishSchedulingToOcs({ departmentId: 9, ...f, description: 'her glasses are ready' }, 'Spanish').rule).toBeNull();
  });

  it('a Surgery Other whose text fails the guard stays in Surgery even with the surgeon ask spent', () => {
    expect(
      routeSpanishSchedulingToOcs({ departmentId: 2, requestTypeId: 65, requestReasonId: 535, routingAskExhausted: true, description: 'asks about his post-op drops' }, 'Spanish').rule,
    ).toBeNull();
    expect(
      routeSpanishSchedulingToOcs({ departmentId: 2, requestReasonId: 535, routingAskExhausted: true, description: 'asks about his post-op drops' }, 'Spanish').rule,
    ).toBeNull();
    expect(
      routeSpanishSchedulingToOcs({ departmentId: 2, requestTypeId: 65, requestReasonId: 535, routingAskExhausted: true, description: 'wants a call back' }, 'Spanish').rule,
    ).toBe('OTHER');
  });

  it('the HVA scheduling route with a type-32 hint becomes OCS with the type-57 hint', () => {
    noteCallLanguage(SID, 'es');
    const out = spanishSubmitRoute({
      callSid: SID, departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 146,
      suggestedRequestReason: 'New Appointment Request',
    });
    expect(out.rule).toBe('R-028');
    expect(out.params).toMatchObject({
      departmentId: 15, suggestedRequestTypeId: 57, suggestedRequestReasonId: 299,
      suggestedRequestReason: 'Appointment/Scheduling Related',
    });
  });

  it('the HVA scheduling route with no hint also moves (it is an appointment request)', () => {
    noteCallLanguage(SID, 'es');
    expect(spanishSubmitRoute({ callSid: SID, departmentId: 9 }).params.departmentId).toBe(15);
  });

  it('urgent, no department (the app decides) and English all stay; a cancel hint moves (R-030, v315)', () => {
    noteCallLanguage(SID, 'es');
    expect(spanishSubmitRoute({ callSid: SID, departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 148 }).rule).toBe('R-030');
    expect(spanishSubmitRoute({ callSid: SID, departmentId: 9, priority: 'urgent' }).rule).toBeNull();
    expect(spanishSubmitRoute({ callSid: SID }).rule).toBeNull();
    expect(spanishSubmitRoute({ callSid: SID, departmentId: 8, suggestedRequestTypeId: 34, suggestedUrgent: true }).rule).toBeNull();
    resetCallLanguagesForTests();
    expect(spanishSubmitRoute({ callSid: SID, departmentId: 9, suggestedRequestTypeId: 32, suggestedRequestReasonId: 146 }).rule).toBeNull();
  });
});

describe('one OCS triple, whoever chose the Hub', () => {
  it('fills reason 299 on a 15/57 filing that arrives without a reason (PR #562 landing first)', () => {
    const out = routeSpanishSchedulingToOcs({ departmentId: 15, requestTypeId: 57, priority: 'medium' }, 'en');
    expect(out.params).toMatchObject({ departmentId: 15, requestTypeId: 57, requestReasonId: 299 });
    expect(out.rule).toBeNull();
  });
  it('leaves a 15/57 filing that already has a reason alone', () => {
    const p = { departmentId: 15, requestTypeId: 57, requestReasonId: 298, priority: 'medium' };
    expect(routeSpanishSchedulingToOcs(p, 'es').params).toBe(p);
  });
});

describe('v315 decision 1 (Wayne, 2026-12-10): a Spanish caller\'s unclassified Other goes to OCS 15/75/545', () => {
  const OTHERS: Array<[string, SchedulingFiling]> = [
    ['Optical Other', { departmentId: 1, requestTypeId: 66, requestReasonId: 536 }],
    ['Tech Other', { departmentId: 3, requestTypeId: 72, requestReasonId: 542 }],
    ['HVA Other', { departmentId: 9, requestTypeId: 69, requestReasonId: 539 }],
    ['Surgery Other, ask spent, no surgeon', { departmentId: 2, requestTypeId: 65, requestReasonId: 535, routingAskExhausted: true }],
  ];
  it.each(OTHERS)('%s -> OCS Other 15/75/545', (_n, filing) => {
    expect(spanishSchedulingRule(filing, 'es')).toBe('OTHER');
    const out = routeSpanishSchedulingToOcs({ ...filing, description: 'Callback request' }, 'es');
    expect([out.params.departmentId, out.params.requestTypeId, out.params.requestReasonId]).toEqual([15, 75, 545]);
    expect(out.rule).toBe('OTHER');
  });
  it('English, urgent and a surgeon-coordination Other stay', () => {
    expect(spanishSchedulingRule(OTHERS[0]![1], 'en')).toBeNull();
    expect(spanishSchedulingRule({ ...OTHERS[0]![1], priority: 'urgent' }, 'es')).toBeNull();
    expect(spanishSchedulingRule({ departmentId: 2, requestTypeId: 65, requestReasonId: 535, routingAskExhausted: true, providerId: 7 }, 'es')).toBeNull();
  });
  it('the first surgery attempt is the surgeon ask (R-020), so it does not move', () => {
    expect(spanishSchedulingRule({ departmentId: 2, requestTypeId: 65, requestReasonId: 535 }, 'es')).toBeNull();
  });
  it('CLASSIFIED work stays: refills, pre-op reasons, eligibility, billing, records Other', () => {
    for (const f of [
      { departmentId: 3, requestTypeId: 33, requestReasonId: 154 },
      { departmentId: 2, requestTypeId: 65, requestReasonId: 530, routingAskExhausted: true },
      { departmentId: 9, requestTypeId: 37, requestReasonId: 178 },
      { departmentId: 4, requestTypeId: 78, requestReasonId: 548 },
      { departmentId: 16, requestTypeId: 58, requestReasonId: 504 },
      { departmentId: 1, requestTypeId: 5, requestReasonId: 20 },
    ]) expect(spanishSchedulingRule(f, 'es')).toBeNull();
  });
  it.each([
    ['results (Technicians has no results reason)', 3, 72, 542, 'Quiere ver los resultados de su examen'],
    ['medication', 3, 72, 542, 'Necesita sus gotas, la farmacia no las tiene'],
    ['a symptom', 1, 66, 536, 'Her eye has pain since yesterday and wants a call'],
    ['optical work', 1, 66, 536, 'Quiere saber si sus lentes ya estan listos para recoger'],
    ['optical work, English', 1, 66, 536, 'Asking about her glasses order'],
  ])('a catch-all whose words name %s stays', (_n, d, t, r, description) => {
    expect(spanishSchedulingRule({ departmentId: d, requestTypeId: t, requestReasonId: r, description }, 'es')).toBeNull();
  });
  it('the submit route files the same pair under the suggested names', () => {
    const out = spanishSubmitRoute({ callSid: SID, departmentId: 9, suggestedRequestTypeId: 69, suggestedRequestReasonId: 539 }, 'es');
    expect(out.rule).toBe('OTHER');
    expect(out.params).toMatchObject({ departmentId: 15, suggestedRequestTypeId: 75, suggestedRequestReasonId: 545, suggestedRequestReason: 'Other - See Description' });
  });
});
