/**
 * THE AFTER-HOURS GATE RINGS ONLY FOR A TRUE EMERGENCY.
 *
 * Operator ruling 2026-11-30: the on-call provider is woken for sudden vision
 * loss, a curtain, a chemical, an injury, new pain or discharge or blood after
 * surgery, blood with pain or a vision change, floaters with flashes or a
 * vision change, pain the caller calls severe or that comes with nausea or
 * halos, and a caller who says they are a clinician calling about a clinical
 * matter. Floaters alone, a broken blood vessel, a provider's office on
 * routine business, redness or itching after surgery, and a symptom nobody
 * called severe are taken as an urgent message for the After Hours team, with
 * ONE funnel question the agent asks before trying again.
 *
 * Corpus: real call SIDs from the operator's review, synthetic words in each
 * call's shape. No caller's words, name, date of birth or number is here.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { corroborate, recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';
import { judgeEscalation, type EscalationRequest } from './afterHoursEscalationGate';

const CALL = 'CA00000000000000000000000000001130';
beforeEach(() => releaseCallerSpeech(CALL));

function judge(
  said: readonly string[],
  reason: string,
  extra: Partial<EscalationRequest> = {},
) {
  releaseCallerSpeech(CALL);
  for (const line of said) recordCallerSpeech(CALL, line);
  return judgeEscalation({
    callerType: 'patient_urgent_medical',
    reason,
    corroboration: corroborate(CALL, reason),
    ...extra,
  });
}

describe('the corpus: each refused with its own code and its funnel question', () => {
  it.each([
    'CAf2350f298388c1a7e984421ed7704e20',
    'CA209dbe9d34e6d596829907d4f2a5596e',
    'CA33fd1c7d158d220e961e2cd46a571672',
    'CA82dc08fe91dcf7640be853e8bfd30cf8',
  ])('floaters alone (%s)', () => {
    const v = judge(['I am seeing new floaters in my right eye.'], 'Patient reports new floaters in the right eye');
    expect(v).toMatchObject({ allowed: false, code: 'floaters_only' });
    expect(!v.allowed && v.directive).toMatch(/flashes of light/);
  });

  it.each([
    'CA97fff76171acbe420b5ad011efcba49b',
    'CA23c49604d81bbbb3aceef7c566c82223',
    'CA00c5284a7842d552a3e154b12c15d6d3',
  ])('a broken blood vessel (%s)', () => {
    const v = judge(
      ['There is a red spot of blood on the white of my eye.'],
      'Broken blood vessel, blood on the white of the eye',
    );
    expect(v).toMatchObject({ allowed: false, code: 'blood_only' });
    expect(!v.allowed && v.directive).toMatch(/injury/);
  });

  it.each([
    'CA9a9ed656f224e1bd9a840a509c6842f6',
    'CAc9dd5da9dcc0994c1cdbf6aac88cd11b',
  ])('a provider office on routine business (%s)', () => {
    const v = judge(
      ["This is the front desk at a doctor's office, calling about a referral fax for a patient."],
      'Provider office calling about a referral fax for a mutual patient',
      { callerType: 'healthcare_provider' },
    );
    expect(v).toMatchObject({ allowed: false, code: 'administrative_request' });
  });

  it.each([
    'CAf5f468832dc3400786fe3950b100ed0a',
    'CA73f64ffeee14cf21bc57719dd6b85ce0',
  ])('redness and itching after surgery (%s)', () => {
    const v = judge(
      ['I had surgery yesterday and my eye is red and itchy.'],
      'Post-op patient with redness and itching',
    );
    expect(v).toMatchObject({ allowed: false, code: 'post_op_minor_symptom' });
    expect(!v.allowed && v.directive).toMatch(/new pain, a change in your vision, or discharge/);
  });

  it('eye pain nobody called severe (CA4fa4856c60efe329ac05cf7f3ef0d461)', () => {
    const v = judge(['My eye hurts.'], 'Patient reports eye pain');
    expect(v).toMatchObject({ allowed: false, code: 'symptom_not_severe' });
    expect(!v.allowed && v.directive).toMatch(/mild, moderate or severe/);
  });

  // The eight calls that rang by default open. Their transcripts were not
  // available to this session, so their shapes are NOT pinned: what is pinned
  // is that a reason naming no symptom at all still rings default open, which
  // the ruling left as it was. Reported for the operator.
  it.each([
    'CAe2c4da8124a2648f6e37d76422638257',
    'CA016a385ae5a61243de1d26d6d8f69692',
    'CA69eb50a2be17a9504f8891537c1621b7',
    'CA8424341ec2ceab47c80e2e37696f68c7',
    'CAb25891820ea0bab83977a4f24637059f',
    'CAef15fe2b74d5c199ec85a029e588c065',
    'CAe7e728b147f2f45f5135bc463deafae0',
    'CA0ca790a914d623c4c60c2338ed3faf82',
  ])('a reason naming no symptom still rings default open (%s, shape not pinned)', () => {
    const v = judge(['I need to talk to the doctor on call tonight.'], 'Caller needs the on-call doctor tonight');
    expect(v).toEqual({ allowed: true, basis: 'unclassified_default_open' });
  });
});

describe('what still rings, in the caller\'s own words', () => {
  it.each([
    ['sudden vision loss', "I suddenly can't see out of my left eye.", 'Sudden vision loss in the left eye'],
    ['a curtain', 'There is a curtain coming down over my vision.', 'Curtain over the vision'],
    ['a chemical', 'I splashed bleach in my eye.', 'Chemical splash in the eye'],
    ['an injury', 'I got hit in the eye with a ball.', 'Eye injury, hit by a ball'],
    ['new pain after surgery', 'I had cataract surgery yesterday and now my eye hurts.', 'Post-op patient with new eye pain'],
    ['discharge after surgery', 'I had surgery two days ago and there is discharge coming out.', 'Post-op patient with discharge from the eye'],
    ['blood with pain', 'My eye is bleeding and it hurts.', 'Eye bleeding with pain'],
    ['floaters with flashes', 'I see new floaters and flashes of light.', 'New floaters with flashes of light'],
    ['pain the caller calls severe', 'The pain in my eye is severe.', 'Severe eye pain'],
    ['pain with nausea and halos', "My eye hurts, I'm nauseous and I see halos around lights.", 'Eye pain with nausea and halos around lights'],
  ])('%s', (_label, said, reason) => {
    expect(judge([said], reason)).toEqual({ allowed: true, basis: 'acute_clinical' });
  });

  it('a caller who says they are a clinician, about a clinical matter', () => {
    const v = judge(
      ["I'm a nurse calling from the emergency room about a patient with an eye injury."],
      'ER nurse calling about a patient with an eye injury',
      { callerType: 'healthcare_provider' },
    );
    expect(v.allowed).toBe(true);
  });
});

describe('severity is the caller\'s word, not the model\'s', () => {
  it('severity only in the model\'s text, with a record of the caller, is not severe', () => {
    expect(judge(['My eye hurts.'], 'Severe eye pain')).toMatchObject({ allowed: false, code: 'symptom_not_severe' });
  });

  it('the same text after the caller was asked the funnel question is severe', () => {
    expect(judge(['My eye hurts.'], 'Severe eye pain', { callerWasAsked: true })).toEqual({
      allowed: true,
      basis: 'acute_clinical',
    });
  });

  it('a bare "Yes." relayed after the funnel question is not blocked as invented', () => {
    const said = ['My eye is red.', 'Yes.'];
    expect(judge(said, 'Red eye with severe pain', { callerWasAsked: true }).allowed).toBe(true);
    expect(judge(said, 'Red eye with severe pain')).toMatchObject({
      allowed: false,
      code: 'symptoms_not_stated_by_caller',
    });
  });

  it('a negation cut from the middle of a word does not negate the caller\'s severity', () => {
    // The 30-character window before "severe" starts inside "casino"; read
    // from there, "no" would negate it. The window is trimmed to a whole word.
    releaseCallerSpeech(CALL);
    recordCallerSpeech(CALL, 'We were at the casino extraordinarily incredibly severe pain in my eye.');
    expect(corroborate(CALL, 'eye pain').severityStated).toBe(true);
    releaseCallerSpeech(CALL);
    recordCallerSpeech(CALL, 'It is not severe.');
    expect(corroborate(CALL, 'eye pain').severityStated).toBe(false);
  });
});
