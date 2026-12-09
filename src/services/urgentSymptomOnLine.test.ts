/**
 * The per-line urgent-symptom detector (ai-bridge #124, VA-94247), generated
 * from the signed-off list so a phrase the doctor adds is tested here the
 * moment it is added. Synthetic wording throughout.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { URGENT_CATEGORIES, URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import { recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';
import { resetGateAttempts } from '../tools/gateAttempts';
import { assessUrgentSymptom, onsetClarifyResult, ONSET_QUESTION, urgentFiling, urgentSymptomOnLine } from './urgentSymptomOnLine';

/** Plain-text instances of a phrase, as in urgentSymptomList.test.ts. */
function examplesOf(phrase: string): string[] {
  const groups = [...phrase.matchAll(/\(([^)]+)\)/g)].map((m) => m[1].split('|'));
  const render = (choice: number[]) => {
    let gi = 0;
    return phrase
      .replace(/\(([^)]+)\)/g, () => groups[gi][choice[gi++]])
      .replace(/(^|\s)\*\d(?=\s)/g, '')
      .replace(/\*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  };
  const out = new Set([render(groups.map(() => 0))]);
  groups.forEach((g, i) => g.forEach((_, j) => out.add(render(groups.map((__, k) => (k === i ? j : 0))))));
  return [...out];
}

const SID = 'CA00000000000000000000000000c1c1c1';
const status = (text: string) => assessUrgentSymptom({ texts: [text] }).status;

beforeEach(() => resetGateAttempts());
afterEach(() => releaseCallerSpeech(SID));

describe('generated: every phrase on the list is urgent on a line', () => {
  for (const c of URGENT_CATEGORIES) {
    for (const phrase of c.phrases) {
      for (const ex of examplesOf(phrase)) {
        if (c.kind === 'standalone') {
          it(`${c.id}: "${ex}"`, () => {
            const a = assessUrgentSymptom({ texts: [ex] });
            expect(a.status).toBe('urgent');
            expect(a.categories).toContain(c.id);
          });
        } else {
          it(`${c.id}: "${ex}" after a procedure, and not without one`, () => {
            for (const context of ['had cataract surgery yesterday, now', 'after an injection two days ago,']) {
              const a = assessUrgentSymptom({ texts: [`${context} ${ex}`] });
              expect(a.status, context).toBe('urgent');
              expect(a.categories, context).toContain(c.id);
            }
            expect(assessUrgentSymptom({ texts: [ex] }).categories).not.toContain(c.id);
          });
        }
      }
    }
  }
});

describe('urgent', () => {
  it.each([
    // VA-94247's shape.
    ['two days after the injection my eyes are too irritated to open', 'cannot_open_eyes_pain_or_irritation'],
    ['my eye is swollen shut', 'cannot_open_eyes_pain_or_irritation'],
    ['my vision suddenly dropped, I also need to reschedule', 'sudden_vision_loss_or_drop'],
    // A vision decrease told as sudden, in words the list does not carry.
    ['my vision got worse this morning', 'sudden_vision_loss_or_drop'],
    // A burn beside a medication still counts when anything else on the list is there.
    ['a chemical splashed in my eye and the drops burn', 'chemical_splash_or_eye_injury'],
    ['I got hit in the eye and now my drops are burning', 'chemical_splash_or_eye_injury'],
    ['my eye is burning after a cleaning spray', 'chemical_splash_or_eye_injury'],
  ])('%s', (text, category) => {
    const a = assessUrgentSymptom({ texts: [text] });
    expect(a).toEqual({ status: 'urgent', categories: expect.arrayContaining([category]) });
  });
});

describe('none: not urgent, and not asked about', () => {
  it.each([
    'redness only, the eye is red',
    'my eye is red',
    'had cataract surgery yesterday, the eye is red, no pain, no vision change',
    'post-op redness, no vision loss',
    'no vision loss',
    "I can't see well without my glasses, when will they be ready",
    'I cannot see anything with the new glasses, can I pick up the order',
    // Wayne 2026-12-06: over time, with an appointment ask, is a routine appointment.
    'my vision has been getting worse, I want an appointment',
    'my vision has slowly decreased over months, need an exam',
    'my sight got blurrier over the last few months',
    // Operator 2026-12-01: plain blur is not urgent.
    'blurry vision',
    'cancel the appointment, family emergency',
    'I need an urgent appointment for a checkup',
    "requesting the patient's medical records",
    'had cataract surgery today and the eye drops prescription is not at the pharmacy',
    'refill of my eye drops',
    // VA-84492's shape (corpus: correctly medium): burning tied to a medication.
    'the new drops are burning and her eye is irritated since she started them',
    'my new drops are burning my eyes',
  ])('%s', (text) => {
    expect(status(text)).toBe('none');
  });
});

// Codex review of the branch (run E): each a counterexample the first list missed or over-read.
describe('review E counterexamples', () => {
  it.each([
    // #2 sudden after the verb, and sudden before an adjective.
    ['my vision dropped suddenly', 'sudden_vision_loss_or_drop'],
    ['my vision is suddenly blurry in the right eye', 'sudden_vision_loss_or_drop'],
    // #3 severity after the pain.
    ['my eye pain is severe', 'severe_eye_pain'],
    ['I have eye pain that is severe', 'severe_eye_pain'],
    // #4 the eyes named by a pronoun, words between.
    ['my eyes are so irritated I cannot open them', 'cannot_open_eyes_pain_or_irritation'],
    ['my eyes are too painful for me to open', 'cannot_open_eyes_pain_or_irritation'],
    // #5 worsening told another way, after a procedure.
    ['after an injection yesterday my eye pain is worsening', 'worsening_after_surgery_or_injection'],
    ['I had surgery on Monday and my eye hurts more today', 'worsening_after_surgery_or_injection'],
    ['since the cataract surgery my vision is much blurrier', 'worsening_after_surgery_or_injection'],
    // #6 a burn that is an injury, beside a medication ask.
    ['I burned my eye on a hot curling iron, can you prescribe drops', 'chemical_splash_or_eye_injury'],
  ])('urgent: %s', (text, category) => {
    const a = assessUrgentSymptom({ texts: [text] });
    expect(a.status).toBe('urgent');
    expect(a.categories).toContain(category);
  });

  it.each([
    // #5 procedure context is still required; redness alone is still not urgent.
    'my vision is much blurrier with these glasses',
    'had surgery last week and my eye is redder today',
    // #6 burning attributed to the medication.
    'my eye is burning when I put in the drops',
    'it burns every time I use the drops, can I get a different prescription',
    // #10 denials on every category.
    'no chemical splash, just redness',
    'I have not lost vision',
    'no curtain over my vision',
    'I have no severe pain, just a scratchy feeling',
    'the pain is not severe, just a scratchy feeling',
    // #12 the sudden word belongs to the phone call, not the vision.
    'My vision loss has slowly worsened over months. I called this morning to book an appointment',
  ])('none: %s', (text) => {
    expect(status(text)).toBe('none');
  });

  it('#5: worse eye pain with no procedure is not urgent; since Dec 8 the line asks how bad it is', () => {
    expect(assessUrgentSymptom({ texts: ['my eye hurts more today'] })).toMatchObject({ status: 'clarify', ask: 'severity' });
  });

  it('#2: worsening since this morning, with an appointment ask, is not filed routine without asking', () => {
    expect(status('my vision has been getting worse since this morning, I need an appointment')).not.toBe('none');
  });

  it('#12: a sudden word in the vision clause still counts', () => {
    expect(status('my vision got worse this morning, I want an appointment')).toBe('urgent');
  });
});

describe('clarify: a vision change with no sudden and no gradual word', () => {
  it.each(['my vision is worse', 'decrease in vision', "I can't see well out of the left one", 'loss of vision'])(
    '%s',
    (text) => {
      expect(status(text)).toBe('clarify');
    },
  );

  it('the answer decides it', () => {
    expect(status('my vision is worse. it came on suddenly')).toBe('urgent');
    expect(status('my vision is worse, my vision got worse gradually')).toBe('none');
    // A bare "gradually" names no vision, so it stays unclear here; the call
    // still files routine because the one ask is spent (urgentSymptomOnLine).
    expect(status('my vision is worse. gradually over time')).toBe('clarify');
  });
});

describe("the caller's own words", () => {
  it('the ledger wins over the text the tool was handed', () => {
    recordCallerSpeech(SID, 'my eyes are too irritated to open');
    expect(assessUrgentSymptom({ callSid: SID, texts: ['routine refill'] }).status).toBe('urgent');
  });

  it('a symptom only the model wrote does not make a call urgent when the caller was heard', () => {
    recordCallerSpeech(SID, 'my eye is a little red');
    expect(assessUrgentSymptom({ callSid: SID, texts: ['sudden vision loss'] }).status).toBe('none');
  });

  it('the SIP core keys the ledger by the OpenAI call id: found when the SID holds nothing', () => {
    const callId = 'rtc_0000aaaa1111bbbb2222cccc3333dddd';
    recordCallerSpeech(callId, 'my eyes are too irritated to open');
    try {
      expect(assessUrgentSymptom({ callSid: SID, callId, texts: ['routine refill'] }).status).toBe('urgent');
      expect(urgentSymptomOnLine({ callSid: SID, callId, texts: ['routine refill'] }).status).toBe('urgent');
    } finally {
      releaseCallerSpeech(callId);
    }
  });

  it('utterances are read as sentences: a gradual word in one turn is not about the vision in another', () => {
    recordCallerSpeech(SID, 'my vision is worse');
    recordCallerSpeech(SID, 'I have been diabetic for years');
    expect(assessUrgentSymptom({ callSid: SID, texts: [] }).status).toBe('clarify');
  });
});

describe('urgentSymptomOnLine: ask once per call, then file', () => {
  it('clarify once, then routine when the answer is not sudden', () => {
    recordCallerSpeech(SID, 'my vision is worse');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] })).toEqual({ status: 'clarify', ask: 'onset', question: ONSET_QUESTION });
    recordCallerSpeech(SID, 'I am not sure');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] })).toEqual({ status: 'routine', categories: [] });
  });

  it('clarify once, then urgent when the answer is sudden', () => {
    recordCallerSpeech(SID, 'my vision is worse');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('clarify');
    recordCallerSpeech(SID, 'it came on all of a sudden');
    expect(urgentSymptomOnLine({ callSid: SID, texts: [] }).status).toBe('urgent');
  });

  it('a sentinel sid cannot count its asks, so it files rather than loop', () => {
    expect(urgentSymptomOnLine({ callSid: 'unknown', texts: ['my vision is worse'] }).status).toBe('routine');
    expect(urgentSymptomOnLine({ callSid: undefined, texts: ['my vision is worse'] }).status).toBe('routine');
  });

  it('the clarify result asks the one question and names no emergency', () => {
    const r = onsetClarifyResult('file_surgery_ticket');
    expect(r).toMatchObject({ success: false, missingFields: ['symptom_onset'], message: ONSET_QUESTION });
    expect(ONSET_QUESTION).toBe('Did that come on suddenly, or gradually over time?');
    expect(`${r.message} ${r.fix}`).not.toMatch(/911|on-call|on call|emergency/i);
  });

  it('urgentFiling is the one constant', () => {
    expect(urgentFiling()).toBe(URGENT_NON_TRANSFER_FILING);
    expect(urgentFiling()).toEqual({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
  });
});
