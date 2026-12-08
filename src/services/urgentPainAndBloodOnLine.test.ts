/**
 * Dec 8 2026 Support Desk run: two PCP-line calls with urgent symptoms filed
 * routine and sat overnight (VA-94954, VA-94826). The non-transfer check
 * (urgentSymptomOnLine) matched only the list's exact phrases, so eye pain
 * the caller did not call "severe", pain after a procedure, and blood in the
 * eye all fell through to 'none', where the after-hours gate would ring or ask
 * one question. Now the lines ask the gate's one question too, and pain after
 * a procedure is the list's worsening-after-surgery item.
 *
 * Replay fixtures are redacted caller words (fixtures/urgentReplayDec8.ts);
 * everything else is synthetic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';
import { resetGateAttempts } from '../tools/gateAttempts';
import {
  assessUrgentSymptom,
  BLOOD_QUESTION,
  onsetClarifyResult,
  ONSET_QUESTION,
  SEVERITY_QUESTION,
  urgentSymptomOnLine,
} from './urgentSymptomOnLine';
import { VA_94826, VA_94954 } from './fixtures/urgentReplayDec8';

const SID = 'CA00000000000000000000000000d8d8d8';
const assess = (...texts: string[]) => assessUrgentSymptom({ texts });

beforeEach(() => resetGateAttempts());
afterEach(() => releaseCallerSpeech(SID));

describe('replay: the two Dec 7 calls', () => {
  it("VA-94954: eye pain called terrible, after a YAG, is urgent (severe eye pain)", () => {
    for (const t of VA_94954.callerTurns) recordCallerSpeech(SID, t);
    const a = assessUrgentSymptom({ callSid: SID, texts: ['routine'] });
    expect(a.status).toBe('urgent');
    expect(a.categories).toContain('severe_eye_pain');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('urgent');
  });

  it('VA-94826: blood in a swollen eye asks the one blood question first', () => {
    for (const t of VA_94826.callerTurns) recordCallerSpeech(SID, t);
    expect(assessUrgentSymptom({ callSid: SID, texts: [] })).toMatchObject({ status: 'clarify', ask: 'blood' });
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] })).toEqual({ status: 'clarify', ask: 'blood', question: BLOOD_QUESTION });
  });

  it.each([
    ['severe pain', 'Yes, the pain is really severe.', 'severe_eye_pain'],
    ['an injury', 'Yes, I got injured, something hit it.', 'chemical_splash_or_eye_injury'],
    ['a sudden vision change', 'I suddenly lost vision in that eye.', 'sudden_vision_loss_or_drop'],
  ])('VA-94826: the answer names %s, so it files urgent', (_label, answer, category) => {
    for (const t of VA_94826.callerTurns) recordCallerSpeech(SID, t);
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('clarify');
    recordCallerSpeech(SID, answer);
    const r = urgentSymptomOnLine({ callSid: SID, texts: [] });
    expect(r).toMatchObject({ status: 'urgent', categories: expect.arrayContaining([category]) });
  });

  it('VA-94826: a plain no files routine; the question is not asked twice', () => {
    for (const t of VA_94826.callerTurns) recordCallerSpeech(SID, t);
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('clarify');
    recordCallerSpeech(SID, 'No.');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] })).toEqual({ status: 'routine', categories: [] });
  });
});

describe('pain after a procedure is the list item "worsening pain after surgery or an injection"', () => {
  it.each([
    'I had cataract surgery last week and my eye hurts',
    'after the injection yesterday I have pain in my eye',
    'since the laser my eye has been aching',
    'después de la cirugía me duele el ojo',
    'la inyección fue ayer y me duele el ojo',
  ])('%s', (text) => {
    const a = assess(text);
    expect(a.status).toBe('urgent');
    expect(a.categories).toContain('worsening_after_surgery_or_injection');
  });

  it('pain played down long after surgery is not urgent (replay spot-check)', () => {
    expect(assess("it's nine weeks after the surgery and he's still having a little pain and redness").status).not.toBe('urgent');
  });

  it('pain denied after surgery is not urgent', () => {
    expect(assess('had cataract surgery yesterday, no pain, the eye is red').status).toBe('none');
  });
});

describe('eye pain with the caller\'s own severity word is severe eye pain', () => {
  it.each([
    'my eye hurts so bad, it is terrible',
    'I have terrible eye pain',
    'the pain in my eye is unbearable',
    'tengo un dolor muy fuerte en el ojo',
    'me duele el ojo, es insoportable',
    'over the weekend I had horrible eye pain',
    'my eye hurts tremendously',
  ])('%s', (text) => {
    const a = assess(text);
    expect(a.status).toBe('urgent');
    expect(a.categories).toContain('severe_eye_pain');
  });
});

describe('plain eye pain: the gate\'s severity question, asked once', () => {
  it.each(['my eye hurts', 'I have pain in my right eye', 'my eyes are sore', 'me duele el ojo', 'tengo dolor en los ojos'])(
    '%s asks how bad',
    (text) => {
      expect(assess(text)).toMatchObject({ status: 'clarify', ask: 'severity' });
    },
  );

  it.each([
    ['Severe.', 'urgent'],
    ["It's really severe.", 'urgent'],
    ['Severo.', 'urgent'],
    ['Mild.', 'routine'],
    ['Moderate, I guess.', 'routine'],
    ['Leve.', 'routine'],
  ])('the answer "%s" files %s', (answer, filed) => {
    recordCallerSpeech(SID, 'my eye hurts');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] })).toEqual({
      status: 'clarify',
      ask: 'severity',
      question: SEVERITY_QUESTION,
    });
    recordCallerSpeech(SID, answer);
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe(filed);
  });

  it.each([
    'my eye is a little sore, not severe',
    'mild eye pain',
    'the pain in my eye is not severe',
    'I have no severe pain, just a scratchy feeling',
  ])('severity the caller already denied is not asked: %s', (text) => {
    expect(assess(text).status).toBe('none');
  });

  it.each([
    'my new glasses hurt my nose',
    'the frames hurt behind my ears',
    'my back hurts and I need to reschedule',
    'my blood pressure is high, I need my records',
    'the nose pads are sore',
    'a medication ordered yesterday for eye pain and redness is not at the pharmacy',
    'the doctor made me drops from my blood and serum for my eye',
    'I need my blood test results before my eye appointment',
  ])('pain or blood that is not about the eye is not asked about: %s', (text) => {
    expect(assess(text).status).toBe('none');
  });
});

describe('blood in or on the eye', () => {
  it.each(['my eye is bleeding', 'there is blood in my eye', 'tengo sangre en el ojo'])('%s asks the blood question', (text) => {
    expect(assess(text)).toMatchObject({ status: 'clarify', ask: 'blood' });
  });

  it('blood after a procedure is already on the list (urgent)', () => {
    expect(assess('since the injection yesterday my eye is bleeding').status).toBe('urgent');
  });
});

describe('still routine on every line (Wayne 2026-12-06)', () => {
  it.each([
    'my eye is red',
    'tengo el ojo rojo',
    'my vision has been getting worse over the months, I want an appointment',
    'mi vista ha empeorado poco a poco, quiero una cita',
  ])('%s', (text) => {
    expect(assess(text).status).toBe('none');
  });
});

describe('one ask per call across kinds', () => {
  it('after the severity ask is spent, a later vision question is not asked', () => {
    recordCallerSpeech(SID, 'my eye hurts');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('clarify');
    recordCallerSpeech(SID, 'moderate. and my vision is worse');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('routine');
  });
});

describe('the clarify result names the question it asks', () => {
  it.each([
    ['onset', ONSET_QUESTION, 'symptom_onset'],
    ['severity', SEVERITY_QUESTION, 'symptom_severity'],
    ['blood', BLOOD_QUESTION, 'symptom_details'],
  ] as const)('%s', (ask, question, field) => {
    const r = onsetClarifyResult('file_tech_ticket', ask);
    expect(r).toMatchObject({ success: false, missingFields: [field], message: question });
    expect(`${r.message} ${r.fix}`).not.toMatch(/911|on-call|on call|emergency/i);
  });

  it('the questions', () => {
    expect(SEVERITY_QUESTION).toBe('Would you call the pain mild, moderate or severe?');
    expect(BLOOD_QUESTION).toBe(
      'Was there an injury to the eye, or do you have severe pain or a sudden change in your vision?',
    );
  });
});
