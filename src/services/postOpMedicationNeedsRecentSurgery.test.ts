/**
 * A POST-OP MEDICATION PROBLEM NEEDS A RECENT SURGERY.
 *
 * On 2026-12-05, 2 of 5 after-hours refills filed "POST-OP MEDICATION —
 * URGENT" for a surgery long past: "had cataract surgery two years ago, needs
 * a drops refill" and "seen after the procedure last year". The post-op words
 * carried no time and the model's `post_op_prescription` won outright. The
 * operator's 2026-10-02 ruling (a post-op medication problem with no symptom
 * files URGENT to After Hours) still holds for a surgery inside 14 days.
 * Synthetic wording throughout.
 */
import { describe, it, expect } from 'vitest';
import {
  mentionsPostOpMedication,
  postOpFlagHolds,
  routeAfterHoursTicket,
  surgeryTimeframe,
} from './afterHoursRouting';
import { judgeEscalation } from './afterHoursEscalationGate';

/** 2026-12-06 20:00 Pacific. */
const NOW = new Date('2026-12-07T04:00:00Z');

describe('a surgery stated as recent is post-op', () => {
  it.each([
    'had cataract surgery today and the drops are not at the pharmacy',
    'had surgery yesterday, the pharmacy has no prescription',
    'had the procedure 3 days ago and ran out of the drops',
    'had eye surgery ten days ago, needs a refill of the steroid drops',
    'had surgery two weeks ago and the pharmacy never got the prescription',
    'had surgery a couple of days ago, drops not at the pharmacy',
    'had surgery last week, the antibiotic drops ran out',
    'despues de la cirugia de ayer no tengo las gotas en la farmacia',
    'me operaron hace 3 dias y no tengo las gotas en la farmacia',
  ])('%s', (text) => {
    expect(mentionsPostOpMedication(text, { now: NOW })).toBe(true);
  });

  it('reads the Spanish times', () => {
    for (const text of ['hoy', 'ayer', 'esta semana', 'hace 5 dias', 'hace dos semanas']) {
      expect(surgeryTimeframe(`la cirugia fue ${text}`, { now: NOW }), text).toEqual({ recent: true, old: false });
    }
    expect(surgeryTimeframe('la cirugia fue hace 3 meses', { now: NOW }).old).toBe(true);
  });
});

describe('a surgery stated as old is not post-op, even with the post-op word', () => {
  it.each([
    'had cataract surgery two years ago, needs a drops refill',
    'seen after the procedure last year, needs a refill at the pharmacy',
    'had surgery 6 weeks ago and needs a refill of the drops',
    'had surgery 3 months ago, refill of the drops please',
    'post-op from a surgery two years ago, needs a refill of the drops',
    'had surgery in 2023 and needs the drops refilled',
    'me operaron hace dos anos, necesito un resurtido de las gotas de la farmacia',
  ])('%s', (text) => {
    expect(mentionsPostOpMedication(text, { now: NOW })).toBe(false);
  });

  it('a stated old time and a recent word together: the old time wins', () => {
    expect(mentionsPostOpMedication('had surgery a year ago, calling today for a drops refill', { now: NOW })).toBe(false);
  });
});

describe('the explicit post-op words with no time still count (fail toward urgent)', () => {
  it.each([
    'Post-op patient ran out of drops',
    'postoperative drops are not at the pharmacy',
    'despues de la cirugia no tengo las gotas en la farmacia',
  ])('%s', (text) => {
    expect(mentionsPostOpMedication(text, { now: NOW })).toBe(true);
  });

  it('but "had surgery" with no time is not enough on its own', () => {
    expect(mentionsPostOpMedication('had cataract surgery and needs a refill of the drops', { now: NOW })).toBe(false);
  });

  it('a birth year is not a surgery year', () => {
    expect(mentionsPostOpMedication('post-op patient born in 1950, the drops are not at the pharmacy', { now: NOW })).toBe(true);
  });
});

describe('a future surgery is still not post-op', () => {
  it.each([
    'My surgery is tomorrow and the pharmacy has not got my drops',
    'I had surgery scheduled for next week and my drops are not at the pharmacy',
  ])('%s', (text) => {
    expect(mentionsPostOpMedication(text, { now: NOW })).toBe(false);
  });
});

describe('the record surgery date, when the call site holds one', () => {
  const text = 'had cataract surgery and the drops are not at the pharmacy';
  it('inside 14 days is recent', () => {
    expect(mentionsPostOpMedication(text, { surgeryDate: '2026-11-30', now: NOW })).toBe(true);
    expect(mentionsPostOpMedication(text, { surgeryDate: '2026-11-22', now: NOW })).toBe(true);
  });
  it('outside 14 days is old, even beside an explicit post-op word', () => {
    expect(mentionsPostOpMedication(text, { surgeryDate: '2026-11-21', now: NOW })).toBe(false);
    expect(mentionsPostOpMedication('post-op drops not at the pharmacy', { surgeryDate: '2025-06-01', now: NOW })).toBe(false);
  });
  it('a future record date is not a surgery that happened', () => {
    expect(mentionsPostOpMedication('post-op drops not at the pharmacy', { surgeryDate: '2026-12-10', now: NOW })).toBe(false);
  });
});

describe('the model flag is checked against its own words', () => {
  it('rejected when the words state an old time', () => {
    expect(postOpFlagHolds(true, 'had cataract surgery two years ago, needs a drops refill', { now: NOW })).toBe(false);
  });
  it('rejected with no post-op wording or time at all', () => {
    expect(postOpFlagHolds(true, 'refill of latanoprost to the usual pharmacy', { now: NOW })).toBe(false);
  });
  it('rejected when the record date is older than 14 days', () => {
    expect(postOpFlagHolds(true, 'post-op drops not at the pharmacy', { surgeryDate: '2026-10-01', now: NOW })).toBe(false);
  });
  it('held with recent evidence: the flag asserts the surgery, the words its time', () => {
    expect(postOpFlagHolds(true, 'Drops from today are not at the pharmacy', { now: NOW })).toBe(true);
    expect(postOpFlagHolds(true, 'had surgery 5 days ago, no drops at the pharmacy', { now: NOW })).toBe(true);
  });
  it('held with an explicit post-op word and no old time', () => {
    expect(postOpFlagHolds(true, 'post-op medication never reached the pharmacy', { now: NOW })).toBe(true);
  });
  it('a false or absent flag never holds', () => {
    expect(postOpFlagHolds(false, 'post-op drops', { now: NOW })).toBe(false);
    expect(postOpFlagHolds(undefined, 'post-op drops', { now: NOW })).toBe(false);
  });
});

describe('the route reads the words with recency', () => {
  it('an old-surgery refill is not the urgent post-op route', () => {
    const r = routeAfterHoursTicket({ text: 'had cataract surgery two years ago, needs a drops refill', now: NOW });
    expect(r.kind).not.toBe('post_op_medication');
  });
  it('a recent one still is', () => {
    const r = routeAfterHoursTicket({ text: 'had cataract surgery yesterday, drops not at the pharmacy', now: NOW });
    expect(r).toEqual({ kind: 'post_op_medication', departmentId: 8, priority: 'urgent' });
  });
});

describe('the escalation gate stays consistent', () => {
  it('a recent post-op medication problem is still the urgent post_op_medication refusal', () => {
    const v = judgeEscalation({ reason: 'had surgery yesterday, the drops never reached the pharmacy', callerType: 'patient_urgent_medical' } as any);
    expect(v).toMatchObject({ allowed: false, code: 'post_op_medication' });
  });
  it('an old-surgery refill is refused as routine, and never rings', () => {
    for (const reason of [
      'had cataract surgery two years ago, ran out of the drops',
      'had cataract surgery two years ago, needs a drops refill',
    ]) {
      const v = judgeEscalation({ reason, callerType: 'patient_urgent_medical' } as any);
      expect(v.allowed, reason).toBe(false);
      expect((v as any).code, reason).toBe('administrative_request');
    }
  });
});
