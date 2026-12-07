/**
 * THE ONE URGENT-SYMPTOM LIST (Wayne, 2026-12-06), signed off by providers via Wayne 2026-12-06.
 *
 * Structure (ids, reasons that exist in the After Hours taxonomy, no redness
 * anywhere), the phrase compiler, the sudden-versus-over-time reading, and a
 * table generated from EVERY phrase of EVERY category so a phrase the doctor
 * adds is tested the moment it is added. Synthetic wording throughout.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { judgeEscalation } from '../services/afterHoursEscalationGate';
import { corroborate, recordCallerSpeech, releaseCallerSpeech } from '../services/symptomCorroboration';
import {
  compilePhrase,
  matchUrgentCategories,
  urgentReasonFor,
  visionTiming,
  URGENT_CATEGORIES,
  URGENT_LIST_STATUS,
  URGENT_NON_TRANSFER_FILING,
  URGENT_PHRASE_REGEXES,
} from './urgentSymptomList';
import {
  AFTER_HOURS_CLASSIFICATIONS,
  AFTER_HOURS_DEPARTMENT_ID,
  AFTER_HOURS_TRANSFERRED,
} from '../tools/afterHoursTaxonomy';

/**
 * Plain-text instances of a phrase: every alternative of every group (the
 * others at their first), gaps empty, stems at their base word.
 */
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

describe('structure', () => {
  it('has exactly Wayne\'s categories, unique ids, in his order', () => {
    expect(URGENT_CATEGORIES.map((c) => c.id)).toEqual([
      'sudden_vision_loss_or_drop',
      'cannot_open_eyes_pain_or_irritation',
      'severe_eye_pain',
      'new_flashes_floater_shower_or_curtain',
      'chemical_splash_or_eye_injury',
      'worsening_after_surgery_or_injection',
    ]);
    expect(new Set(URGENT_CATEGORIES.map((c) => c.id)).size).toBe(URGENT_CATEGORIES.length);
  });

  it('is signed off (providers via Wayne, 2026-12-06)', () => {
    expect(URGENT_LIST_STATUS).toEqual({ signoff: 'signed_off', signedOffBy: 'providers via Wayne', signedOffOn: '2026-12-06', decidedBy: 'Wayne 2026-12-06', version: 1 });
  });

  it('every category has a label, a description, English and Spanish phrases', () => {
    const spanish = /ojo|vista|visi|dolor|aguanto|destello|cortina|sombra|moscas|quimico|golpe|repente|desprendimiento|sangr|secrecion|perdi/;
    for (const c of URGENT_CATEGORIES) {
      expect(c.label.length, c.id).toBeGreaterThan(0);
      expect(c.description.length, c.id).toBeGreaterThan(0);
      expect(c.phrases.some((p) => !spanish.test(p)), `${c.id} English`).toBe(true);
      expect(c.phrases.some((p) => spanish.test(p)), `${c.id} Spanish`).toBe(true);
    }
  });

  it('only the post-surgery category needs a procedure', () => {
    expect(URGENT_CATEGORIES.filter((c) => c.kind === 'afterProcedure').map((c) => c.id)).toEqual([
      'worsening_after_surgery_or_injection',
    ]);
  });

  it('every reason pair is an After Hours type-34 pair in the taxonomy', () => {
    for (const c of URGENT_CATEGORIES) {
      const row = AFTER_HOURS_CLASSIFICATIONS.find((r) => r.requestReasonId === c.reason.requestReasonId);
      expect(row, c.id).toBeDefined();
      expect(row?.requestTypeId, c.id).toBe(c.reason.requestTypeId);
      expect(c.reason.requestTypeId).toBe(34);
    }
    expect(AFTER_HOURS_CLASSIFICATIONS.some((r) => r.requestTypeId === 34 && r.requestReasonId === 551)).toBe(true);
  });

  it('the non-transfer filing is After Hours, type 34, reason 159, urgent (Wayne 2026-12-06)', () => {
    expect(URGENT_NON_TRANSFER_FILING).toEqual({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    expect(URGENT_NON_TRANSFER_FILING.departmentId).toBe(AFTER_HOURS_DEPARTMENT_ID);
    expect(URGENT_NON_TRANSFER_FILING.requestReasonId).toBe(AFTER_HOURS_TRANSFERRED.requestReasonId);
    expect(Object.keys(URGENT_NON_TRANSFER_FILING).sort()).toEqual(['departmentId', 'priority', 'requestReasonId', 'requestTypeId']);
  });

  it('redness is on no list, after surgery or not (Wayne 2026-12-06)', () => {
    for (const c of URGENT_CATEGORIES) {
      for (const p of c.phrases) expect(p, c.id).not.toMatch(/\bred\b|redness|red eye|rojo|roja|enrojec/);
    }
    for (const text of ['redness', 'my eye is red', 'red eye', 'ojo rojo', 'had surgery yesterday, the eye is red']) {
      expect(matchUrgentCategories(text, { procedureContext: true }), text).toEqual([]);
      expect(URGENT_PHRASE_REGEXES.some((re) => re.test(` ${text} `)), text).toBe(false);
    }
  });

  it('every phrase compiles', () => {
    for (const c of URGENT_CATEGORIES) for (const p of c.phrases) expect(() => compilePhrase(p), p).not.toThrow();
  });
});

describe('the phrase compiler', () => {
  it('*N allows up to N words and no more', () => {
    const re = compilePhrase('sudden *2 vision loss');
    expect(re.test('sudden vision loss')).toBe(true);
    expect(re.test('a sudden partial vision loss')).toBe(true);
    expect(re.test('sudden and total vision loss')).toBe(true);
    expect(re.test('sudden and then total vision loss')).toBe(false);
  });

  it('alternatives, including several words', () => {
    const re = compilePhrase("(cannot|can't|can not) open");
    for (const t of ['cannot open', "can't open", 'can not open']) expect(re.test(t), t).toBe(true);
    expect(re.test('can open')).toBe(false);
  });

  it('a trailing * is a stem; whole words otherwise', () => {
    expect(compilePhrase('detach*').test('a detached retina')).toBe(true);
    expect(compilePhrase('burn*').test('heartburn')).toBe(false);
    expect(compilePhrase('pus').test('push the appointment')).toBe(false);
    expect(compilePhrase('pus').test('there is pus')).toBe(true);
  });

  it('accents are optional both ways', () => {
    expect(compilePhrase('perdida de vision').test('pérdida de visión')).toBe(true);
    expect(compilePhrase('quimico*').test('un químico')).toBe(true);
  });

  it('a comma between words still matches; a sentence end in a gap does not', () => {
    const re = compilePhrase('(floater|floaters) *8 (tear|torn)');
    expect(re.test('new floaters, and maybe a tear')).toBe(true);
    expect(re.test('new floaters. my tear duct is fine')).toBe(false);
  });

  it('refuses what it does not know', () => {
    for (const bad of ['Sudden loss', '*2 vision', 'vision *2', '(a|b', 'a)', 'a+b', '']) {
      expect(() => compilePhrase(bad), bad).toThrow();
    }
  });
});

describe('matchUrgentCategories and urgentReasonFor', () => {
  it('is denial-aware', () => {
    expect(matchUrgentCategories('no vision loss')).toEqual([]);
    expect(matchUrgentCategories('no flashes or injury')).toEqual([]);
    expect(matchUrgentCategories("I don't have severe eye pain")).toEqual([]);
    expect(matchUrgentCategories('No I got hit in the eye').map((m) => m.categoryId)).toEqual(['chemical_splash_or_eye_injury']);
  });

  it('afterProcedure phrases match only with procedure context', () => {
    expect(matchUrgentCategories('new pain')).toEqual([]);
    expect(matchUrgentCategories('new pain', { procedureContext: true }).map((m) => m.categoryId)).toEqual([
      'worsening_after_surgery_or_injection',
    ]);
  });

  it('"new floaters" alone is not on the list (operator ruling 2026-11-30)', () => {
    expect(matchUrgentCategories('new floaters in my right eye')).toEqual([]);
  });

  it('reason: the first category matched, else 551', () => {
    expect(urgentReasonFor([])).toEqual({ requestTypeId: 34, requestReasonId: 551 });
    expect(urgentReasonFor(matchUrgentCategories('sudden vision loss'))).toEqual({ requestTypeId: 34, requestReasonId: 161 });
    expect(urgentReasonFor(matchUrgentCategories('chemical splash'))).toEqual({ requestTypeId: 34, requestReasonId: 162 });
    expect(urgentReasonFor(matchUrgentCategories('a curtain over my vision'))).toEqual({ requestTypeId: 34, requestReasonId: 165 });
    expect(urgentReasonFor(matchUrgentCategories('eyes too irritated to open'))).toEqual({ requestTypeId: 34, requestReasonId: 163 });
  });
});

describe('visionTiming: sudden versus over time (Wayne 2026-12-06)', () => {
  it.each([
    ['my vision suddenly dropped', 'sudden'],
    ['all of a sudden I cannot see', 'sudden'],
    ['I woke up this morning and my vision is worse', 'sudden'],
    ['de repente no veo', 'sudden'],
    ['my vision has been getting worse', 'gradual'],
    ['my vision has slowly decreased over months', 'gradual'],
    ['my sight got blurrier over the last few months', 'gradual'],
    ['poco a poco veo menos', 'gradual'],
    ['decrease in vision', 'unclear'],
    ['it was not sudden, my vision is worse', 'unclear'],
    // A gradual word that is not about the vision does not make it gradual.
    ['vision loss, I have been diabetic for years', 'unclear'],
    ['my vision has slowly decreased over months, but this morning it suddenly went dark', 'sudden'],
    // Review E #12: the sudden word times the phone call, not the vision.
    ['My vision loss has slowly worsened over months. I called this morning to book an appointment', 'gradual'],
    ['my vision is worse. I am calling today to get in', 'unclear'],
    ['my vision is worse. it came on this morning', 'sudden'],
    // Review E #2: one clause both sudden and over time does not decide it.
    ['my vision has been getting worse since this morning', 'unclear'],
  ] as const)('%s -> %s', (text, timing) => {
    expect(visionTiming(text)).toBe(timing);
  });
});

describe('generated: every phrase of every category is matched', () => {
  for (const c of URGENT_CATEGORIES) {
    for (const phrase of c.phrases) {
      for (const ex of examplesOf(phrase)) {
        it(`${c.id}: "${ex}"`, () => {
          const ids = matchUrgentCategories(ex, { procedureContext: c.kind === 'afterProcedure' }).map((m) => m.categoryId);
          expect(ids).toContain(c.id);
          if (c.kind === 'afterProcedure') {
            expect(matchUrgentCategories(ex).map((m) => m.categoryId)).not.toContain(c.id);
          }
        });
      }
    }
  }
});

describe('generated: the after-hours gate rings every phrase', () => {
  const CALL = 'synthetic-urgent-list-generated';
  afterEach(() => releaseCallerSpeech(CALL));
  // A ring is acute_clinical. "burn" and "torn" used to ring as
  // provider_or_facility through the gate's 'rn ' substring; provider identity
  // is a whole word now (providerIdentityIsAWord.test.ts).
  const RINGS = { allowed: true, basis: 'acute_clinical' };

  for (const c of URGENT_CATEGORIES) {
    for (const phrase of c.phrases) {
      for (const ex of examplesOf(phrase)) {
        if (c.kind === 'standalone') {
          it(`${c.id}: "${ex}" alone, beside a scheduling ask, and in the caller's words`, () => {
            expect(judgeEscalation({ reason: ex })).toEqual(RINGS);
            const withAppointment = `${ex}, also wants to reschedule the appointment`;
            expect(judgeEscalation({ reason: withAppointment })).toEqual(RINGS);
            recordCallerSpeech(CALL, ex);
            const v = judgeEscalation({ reason: withAppointment, corroboration: corroborate(CALL, withAppointment) });
            expect(v).toEqual({ allowed: true, basis: 'acute_clinical' });
          });
        } else {
          it(`${c.id}: "${ex}" rings after a procedure`, () => {
            for (const context of ['had cataract surgery yesterday, now', 'after an injection this morning,']) {
              const reason = `${context} ${ex}`;
              expect(judgeEscalation({ reason }), reason).toEqual({ allowed: true, basis: 'acute_clinical' });
              recordCallerSpeech(CALL, reason);
              expect(judgeEscalation({ reason, corroboration: corroborate(CALL, reason) }), reason).toEqual({
                allowed: true,
                basis: 'acute_clinical',
              });
              releaseCallerSpeech(CALL);
            }
          });
        }
      }
    }
  }
});

describe('NOT urgent: must not match the list and must not ring', () => {
  const CALL = 'synthetic-urgent-list-negative';
  afterEach(() => releaseCallerSpeech(CALL));

  const cases: Array<[string, string | null]> = [
    ['no vision loss', null],
    ["I can't see well without my glasses, when will they be ready", 'administrative_request'],
    ['blurry vision', 'symptom_not_severe'],
    ['new floaters in the right eye', 'floaters_only'],
    ['redness only, the eye is red', 'symptom_not_severe'],
    ['had cataract surgery yesterday, the eye is red, no pain, no vision change', 'post_op_minor_symptom'],
    ["requesting the patient's medical records", 'records_request'],
    ['had cataract surgery today and the eye drops prescription is not at the pharmacy', 'post_op_medication'],
    ['cancel the appointment, family emergency', 'administrative_request'],
    // Wayne 2026-12-06: over time, with an ask to be seen, is a routine appointment.
    ['my vision has been getting worse, I want an appointment', 'administrative_request'],
    ['my vision has slowly decreased over months, need an exam', 'administrative_request'],
    ['my vision has been getting worse over the last few months, I want an appointment', 'administrative_request'],
  ];
  for (const [reason, code] of cases) {
    it(`${reason}`, () => {
      expect(matchUrgentCategories(reason)).toEqual([]);
      const v = judgeEscalation({ reason });
      expect(v.allowed && v.basis).not.toBe('acute_clinical');
      if (code) expect(!v.allowed && v.code).toBe(code);
      recordCallerSpeech(CALL, reason);
      const heard = judgeEscalation({ reason, corroboration: corroborate(CALL, reason) });
      expect(heard.allowed && heard.basis).not.toBe('acute_clinical');
    });
  }

  it('"my vision suddenly dropped, I also need to reschedule" rings: sudden is the line', () => {
    const reason = 'my vision suddenly dropped, I also need to reschedule';
    expect(judgeEscalation({ reason })).toEqual({ allowed: true, basis: 'acute_clinical' });
    recordCallerSpeech(CALL, reason);
    expect(judgeEscalation({ reason, corroboration: corroborate(CALL, reason) })).toEqual({ allowed: true, basis: 'acute_clinical' });
  });
});
