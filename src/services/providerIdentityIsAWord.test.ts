/**
 * PROVIDER IDENTITY IS A WORD, NEVER A SUBSTRING (Wayne, 2026-12-06).
 *
 * The gate read its provider terms with `includes`, so 'md ' fired on a
 * patient's "wet AMD", 'rn ' on "burn", "torn" and "return": the patient was
 * taken for a provider calling about a patient, and the provider case rang.
 * A provider still counts when the caller introduces themselves as one.
 * Synthetic phrases only.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { judgeEscalation, type EscalationVerdict } from './afterHoursEscalationGate';
import {
  callerSaysTheyAreAProvider,
  corroborate,
  recordCallerSpeech,
  releaseCallerSpeech,
} from './symptomCorroboration';

const CALL = 'synthetic-provider-identity-is-a-word';
afterEach(() => releaseCallerSpeech(CALL));

const outcome = (v: EscalationVerdict) => (v.allowed ? v.basis : v.code);

function heard(line: string) {
  recordCallerSpeech(CALL, line);
  return judgeEscalation({ reason: line, corroboration: corroborate(CALL, line) });
}

const PATIENTS = [
  'I have wet AMD and my vision is a bit different, can someone call me',
  'I have dry AMD and a question about my vitamins',
  'AMD',
  'armd follow up question',
  'my doctor said I have macular degeneration (AMD)',
  'my eyes burn',
  'my eyes feel torn',
  'please return my call',
  'I need my drops',
  'the eye drops are good',
  'my body aches',
  "I'm calling about my mom's wet AMD",
];

const PROVIDERS = [
  'this is Dr. Smith calling about a patient',
  "I'm calling from the ER at Example Valley Hospital",
  "I'm an MD calling about a patient",
  'this is an RN from a skilled nursing facility',
  'calling from the emergency department',
  "provider's office calling",
];

describe('a patient whose words contain a provider abbreviation is not a provider', () => {
  for (const line of PATIENTS) {
    it(`"${line}"`, () => {
      expect(outcome(judgeEscalation({ reason: line }))).not.toBe('provider_or_facility');
      expect(outcome(heard(line))).not.toBe('provider_or_facility');
      expect(callerSaysTheyAreAProvider(line)).toBe(false);
    });
  }

  it('"her daughter calling" is not an ER calling', () => {
    expect(callerSaysTheyAreAProvider("this is her daughter calling about her eye")).toBe(false);
    expect(callerSaysTheyAreAProvider('my sister calling for me')).toBe(false);
  });
});

describe('a caller who introduces themselves as a provider still is one', () => {
  for (const line of PROVIDERS) {
    it(`"${line}"`, () => {
      expect(judgeEscalation({ reason: line })).toEqual({ allowed: true, basis: 'provider_or_facility' });
      expect(heard(line)).toEqual({ allowed: true, basis: 'provider_or_facility' });
      expect(callerSaysTheyAreAProvider(line)).toBe(true);
    });
  }
});

describe('downstream: wet AMD falls to the patient rules', () => {
  it('a vision question with no acute phrase is judged as if AMD were spelled out', () => {
    const amd = judgeEscalation({ reason: 'Patient with wet AMD has a question about whether their vision is stable' });
    const spelled = judgeEscalation({
      reason: 'Patient with macular degeneration has a question about whether their vision is stable',
    });
    expect(outcome(amd)).not.toBe('provider_or_facility');
    expect(amd).toEqual(spelled);
  });

  it('a sudden vision loss with wet AMD still rings, through the acute path', () => {
    const reason = 'Patient with wet AMD reports sudden vision loss in the left eye';
    expect(judgeEscalation({ reason })).toEqual({ allowed: true, basis: 'acute_clinical' });
    expect(heard('I have wet AMD and I suddenly lost the vision in my left eye')).toEqual({
      allowed: true,
      basis: 'acute_clinical',
    });
  });
});
