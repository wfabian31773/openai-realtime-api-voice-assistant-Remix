/**
 * v284: THE AFTER-HOURS GATE'S FUNNEL (operator ruling 2026-11-30, options a
 * to f) AND THE CALLER'S OWN WORD FOR SEVERITY.
 *
 * Floaters alone, blood alone with no pain or vision change, a minor post-op
 * symptom, and a symptom the caller never called severe are not provider
 * pages: each is refused with ONE question, and the agent files it URGENT for
 * the After Hours team. A yes to the question (the bounded second pass,
 * `callerWasAsked`) rings. Allow-by-default, the provider path and the hard
 * acute terms are pinned beside them so the funnel cannot eat them.
 *
 * Synthetic caller words throughout.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { judgeEscalation } from './afterHoursEscalationGate';
import { corroborate, recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';

const CALL = 'call-funnel-test';
afterEach(() => releaseCallerSpeech(CALL));

function judgeWithCaller(callerLines: string[], reason: string, over: Record<string, unknown> = {}) {
  for (const line of callerLines) recordCallerSpeech(CALL, line);
  const corroboration = corroborate(CALL, reason);
  return judgeEscalation({ reason, callerType: 'patient_urgent_medical', corroboration, ...over });
}

describe('each funnel refusal asks ONE question', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['floaters_only', 'patient reports new floaters in the right eye', /flashes of light, a curtain or shadow/],
    ['blood_only', 'blood in the white of the eye, wants a doctor', /injury, or do you have pain/],
    ['post_op_minor_symptom', 'had cataract surgery yesterday, eye is a little red and itchy', /Since the surgery/],
    ['symptom_not_severe', 'eye is red and itchy, wants to talk to the doctor', /mild, moderate or severe/],
  ];
  for (const [code, reason, question] of cases) {
    it(`${code}: refused, names the after hours team, one question`, () => {
      const v = judgeEscalation({ reason, callerType: 'patient_urgent_medical' });
      expect(v.allowed).toBe(false);
      expect(!v.allowed && v.code).toBe(code);
      const d = !v.allowed ? v.directive : '';
      expect(d).toMatch(/URGENT for the After Hours team/);
      expect(d).toMatch(question);
      expect(d.match(/Ask ONE question/g)?.length).toBe(1);
      expect(d).toMatch(/escalate_to_human once more/);
    });
  }
});

describe('what still rings through the funnel', () => {
  const rings = [
    'floaters with flashes of light in the left eye',
    'sudden shower of floaters',
    'blood in the eye after being hit, eye injury',
    'bleeding from the eye and it hurts',
    'had surgery yesterday, now new pain in the eye',
    'post-op patient with discharge from the eye',
    'chemical splash in the eye',
    'a curtain came down over the vision',
    'possible retinal detachment',
    'sudden vision loss in one eye',
  ];
  for (const reason of rings) {
    it(`rings: ${reason}`, () => {
      expect(judgeEscalation({ reason, callerType: 'patient_urgent_medical' }).allowed, reason).toBe(true);
    });
  }

  it('a provider calling about a patient still rings', () => {
    const v = judgeEscalation({ reason: 'ER physician calling about a patient with floaters', callerType: 'healthcare_provider' });
    expect(v.allowed && v.basis).toBe('provider_or_facility');
  });

  it('a post-op medication problem is still the post_op_medication refusal', () => {
    const v = judgeEscalation({ reason: 'had cataract surgery today and the eye drops prescription is not at the pharmacy' });
    expect(!v.allowed && v.code).toBe('post_op_medication');
  });

  it('a reason naming no symptom is still default-open', () => {
    const v = judgeEscalation({ reason: 'caller insists on speaking with the on-call team' });
    expect(v.allowed && v.basis).toBe('unclassified_default_open');
  });
});

describe('severity must be the caller\'s own word when we heard them', () => {
  it('the model wrote "severe" and the caller never said it: symptom_not_severe, one question', () => {
    const v = judgeWithCaller(['my eye hurts a little'], 'severe eye pain');
    expect(v.allowed).toBe(false);
    expect(!v.allowed && v.code).toBe('symptom_not_severe');
    expect(!v.allowed && v.directive).toMatch(/mild, moderate or severe/);
  });

  it('the caller said it was severe: rings', () => {
    const v = judgeWithCaller(['the pain in my eye is severe'], 'severe eye pain');
    expect(v.allowed && v.basis).toBe('acute_clinical');
  });

  it('negation: "it\'s not severe" is not severe', () => {
    recordCallerSpeech(CALL, "my eye hurts but it's not severe");
    expect(corroborate(CALL, 'eye pain').severityStated).toBe(false);
    const v = judgeEscalation({ reason: 'eye pain', corroboration: corroborate(CALL, 'eye pain') });
    expect(!v.allowed && v.code).toBe('symptom_not_severe');
  });

  it('Spanish: "dolor muy fuerte" is severe, and rings', () => {
    recordCallerSpeech(CALL, 'me duele el ojo, tengo un dolor muy fuerte');
    const c = corroborate(CALL, 'eye pain');
    expect(c.severityStated).toBe(true);
    expect(judgeEscalation({ reason: 'eye pain', corroboration: c }).allowed).toBe(true);
  });

  it('second pass: the caller answered the one question, the model relays "severe" and it rings', () => {
    // The caller's "Yes." is not a severity word, so only callerWasAsked lets
    // the relay count.
    const lines = ['my eye hurts', 'Yes.'];
    const first = judgeWithCaller(lines, 'severe eye pain');
    expect(!first.allowed && first.code).toBe('symptom_not_severe');
    const second = judgeEscalation({
      reason: 'severe eye pain',
      callerType: 'patient_urgent_medical',
      corroboration: corroborate(CALL, 'severe eye pain'),
      callerWasAsked: true,
    });
    expect(second.allowed && second.basis).toBe('acute_clinical');
  });

  it('second pass: a "no" relayed as mild still does not ring', () => {
    recordCallerSpeech(CALL, 'my eye hurts');
    recordCallerSpeech(CALL, 'no, mild');
    const v = judgeEscalation({
      reason: 'mild eye pain',
      corroboration: corroborate(CALL, 'mild eye pain'),
      callerWasAsked: true,
    });
    expect(!v.allowed && v.code).toBe('symptom_not_severe');
  });
});
