/**
 * VA-95635 (Dec 9 2026): severe eye pain filed routine on the tech line. The
 * line asked the severity question once and the caller answered "Pues, ah,
 * severo, traigo dolor"; the bare-answer reading did not take it. The turn
 * after the question is now read as the answer, negation handled.
 *
 * The replay fixture is redacted caller words (fixtures/urgentReplayDec9.ts);
 * every other phrase is synthetic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';
import { resetGateAttempts } from '../tools/gateAttempts';
import {
  INTENSIFIERS_COUNT_AS_SEVERE,
  SEVERITY_QUESTION,
  severityAnswer,
  urgentSymptomOnLine,
} from './urgentSymptomOnLine';
import { VA_95635 } from './fixtures/urgentReplayDec9';

const SID = 'CA00000000000000000000000000d9d9d9';
const EN_PAIN = 'My left eye hurts and I need to be seen.';

beforeEach(() => resetGateAttempts());
afterEach(() => releaseCallerSpeech(SID));

/** Plays the call: turns, the one question, the answer, the filing. */
function afterAnswer(before: readonly string[], answer: string) {
  for (const t of before) recordCallerSpeech(SID, t);
  expect(urgentSymptomOnLine({ callSid: SID, texts: [] })).toEqual({
    status: 'clarify',
    ask: 'severity',
    question: SEVERITY_QUESTION,
  });
  recordCallerSpeech(SID, answer);
  return urgentSymptomOnLine({ callSid: SID, texts: [] });
}

describe('replay: VA-95635', () => {
  it('the Spanish answer with filler and a trailing clause files urgent (severe eye pain)', () => {
    expect(afterAnswer(VA_95635.beforeQuestion, VA_95635.answer)).toEqual({
      status: 'urgent',
      categories: ['severe_eye_pain'],
    });
  });
});

describe('the answer to the severity question', () => {
  it.each([
    ['en', 'Severe.'],
    ['en', 'Well, severe, I have pain.'],
    ["en", "I'd say it's really severe right now."],
    ['en', 'Moderate to severe.'],
    ['en', 'Um, it is excruciating, honestly.'],
    ['en', 'No, it is severe.'],
    ['es', 'Muy fuerte.'],
    ['es', 'Es insoportable, señorita.'],
    ['es', 'Severa, la verdad.'],
    ['es', 'Pues fuerte, fuerte.'],
    ['es', 'Demasiado.'],
    ['es', 'No sé, severo yo creo.'],
  ])('%s "%s" files urgent', (lang, answer) => {
    const before = lang === 'es' ? VA_95635.beforeQuestion : [EN_PAIN];
    expect(afterAnswer(before, answer)).toMatchObject({ status: 'urgent', categories: ['severe_eye_pain'] });
  });

  it.each([
    ['en', 'Mild.'],
    ['en', 'Moderate, I guess.'],
    ['en', 'Not severe, just annoying.'],
    ["en", "It's not that bad."],
    ['es', 'Leve.'],
    ['es', 'Moderado.'],
    ['es', 'No tan fuerte.'],
    ['es', 'Más o menos.'],
    ['es', 'Un poco nada más.'],
  ])('%s "%s" stays routine', (lang, answer) => {
    const before = lang === 'es' ? VA_95635.beforeQuestion : [EN_PAIN];
    expect(afterAnswer(before, answer)).toEqual({ status: 'routine', categories: [] });
  });

  it.each(['Me duele mucho.', 'It hurts so bad.', 'A lot.'])(
    'an intensifier alone as the answer ("%s") stays routine (Wayne: keep asking)',
    (answer) => {
      expect(INTENSIFIERS_COUNT_AS_SEVERE).toBe(false);
      expect(afterAnswer([EN_PAIN], answer)).toEqual({ status: 'routine', categories: [] });
    },
  );

  it('only turns AFTER the question are the answer; three turns at most', () => {
    expect(afterAnswer([EN_PAIN], 'Can I come in today?')).toEqual({ status: 'routine', categories: [] });
    releaseCallerSpeech(SID);
    resetGateAttempts();
    for (const t of VA_95635.beforeQuestion) recordCallerSpeech(SID, t);
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('clarify');
    for (const t of ['¿Mande?', 'Un momento.', 'Bueno.', VA_95635.answer]) recordCallerSpeech(SID, t);
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('routine');
  });

  it('a severity word with no eye pain on the call is not urgent', () => {
    for (const t of ['I need my glasses adjusted.']) recordCallerSpeech(SID, t);
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('routine');
    recordCallerSpeech(SID, 'Severe.');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('routine');
  });
});

// Wayne, Dec 9 2026: "No, keep asking the severity question for 'mucho' /
// 'hurts so bad'". An intensifier with eye pain asks; it does not file urgent.
describe('an intensifier alone asks the severity question (Wayne, Dec 9)', () => {
  it.each([
    'Me duele mucho el ojo.',
    'My eye hurts so bad.',
  ])('"%s" -> the severity question, not urgent', (turn) => {
    expect(INTENSIFIERS_COUNT_AS_SEVERE).toBe(false);
    recordCallerSpeech(SID, turn);
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] })).toEqual({
      status: 'clarify',
      ask: 'severity',
      question: SEVERITY_QUESTION,
    });
  });
});

describe('severityAnswer', () => {
  it.each([
    ['severo', 'severe'],
    ['no es severo', 'mild'],
    ["it isn't severe", 'mild'],
    ['no mucho', 'mild'],
    ['me duele mucho', null],
    ['can i come in today', null],
  ] as const)('"%s" -> %s', (turn, expected) => {
    expect(severityAnswer(turn)).toBe(expected);
  });

  it('the intensifier ruling is one named constant in the module', () => {
    const src = readFileSync(join(__dirname, 'urgentSymptomOnLine.ts'), 'utf8');
    expect(src).toMatch(/^export const INTENSIFIERS_COUNT_AS_SEVERE = false;$/m);
  });
});
