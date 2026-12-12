/**
 * TRIAGE BEFORE THE ON-CALL PHONE RINGS (Wayne, 2026-12-12).
 *
 * "Have the agent ask follow up questions ... it should be able to do better
 * triaging than just handing things over on a word that was mentioned."
 *
 * The corpus: every no-IVR escalate_to_human of the 30 days to 2026-12-12
 * (170 attempts, 22 live transfers), replayed through the gate. Four calls
 * rang on a vision emergency only the MODEL described ("sudden", "vision
 * loss") while the caller said "worsening", "blurry" or "a lack of vision";
 * on this rule they are triaged first. The words below are synthetic, in the
 * shape of each call. The real emergencies in the same window (an eye that
 * "went all black", a post-op change, double vision for a week) still ring
 * at once, and no other verdict in the corpus changed.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { judgeEscalation } from './afterHoursEscalationGate';
import { corroborate, recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';

const callId = 'synthetic-on-call-triage';
afterEach(() => releaseCallerSpeech(callId));

function judge(lines: string[], reason: string, over: Record<string, unknown> = {}) {
  for (const line of lines) recordCallerSpeech(callId, line);
  const corroboration = corroborate(callId, reason);
  return judgeEscalation({ reason, callerType: 'patient_urgent_medical', corroboration, ...over });
}

const code = (v: ReturnType<typeof judgeEscalation>) => (v.allowed ? v.basis : v.code);

describe('a vision emergency only the agent described is triaged, not paged', () => {
  it.each([
    [
      'CAa5997df2 (VA-97207): a callback about "a lack of vision", onset answered with when they called',
      [
        'The tech was supposed to call me back about a, you know, lack of vision.',
        'Since today. I called this morning and again an hour ago.',
        'Yeah.',
      ],
      'Patient reports lack of vision that started today; has called twice for a technician callback. Possible sudden vision loss.',
    ],
    [
      'CA8ce58f5f: "my vision is worsening", the agent added the list name',
      ['My vision is getting worse and I want the on-call retina doctor.'],
      'Patient reports worsening vision. Worsening vision is on the urgent symptoms list (sudden decrease in vision).',
    ],
    [
      'CAf22bd308: "my vision has gotten worse", the agent added "possible sudden"',
      ['I feel like my vision has gotten worse and I want to ask a doctor what to do.'],
      'Patient reports vision has gotten worse. Possible sudden decrease in vision.',
    ],
    [
      'CAe55273c8: "eye blurry" and an appointment, the agent added "possible sudden"',
      ['I need an appointment with the specialist.', 'It is for emergency.', 'Eye blurry.'],
      'Patient reports blurry vision, possible sudden decrease in vision.',
    ],
  ])('%s', (_label, lines, reason) => {
    const v = judge(lines, reason);
    expect(code(v)).toBe('triage_first');
    if (!v.allowed) {
      expect(v.directive).toMatch(/When did this start/);
      expect(v.directive).toMatch(/How much can you see/);
      expect(v.directive).toMatch(/What was that callback about/);
      expect(v.directive).toMatch(/Never write sudden, severe or vision loss unless the caller said it/);
    }
  });
});

describe('the caller who states the emergency still rings at once', () => {
  it.each([
    [['Tengo un ojo que no puede ver, ve todo negro.'], 'Patient reports sudden vision loss in one eye, sees all black.'],
    [['My left eye went black about an hour ago.'], 'Sudden vision loss, left eye.'],
    [['All of a sudden I lost the sight in my right eye.'], 'Sudden vision loss, right eye.'],
    [["I can't see anything out of my left eye."], 'Sudden vision loss, left eye.'],
    [['It was like a curtain came down over my eye.'], 'Curtain over vision, possible detachment.'],
    [['My husband has been seeing double for a week, and his head is pounding.'], 'Sudden double vision for a week.'],
    [['I had cataract surgery last week and today my vision is much worse.'], 'Sudden vision decrease after cataract surgery.'],
  ])('%j rings', (lines, reason) => {
    expect(judge(lines, reason).allowed).toBe(true);
  });
});

describe('after the triage questions, the caller decides, never the relay', () => {
  it('still nothing stated in their words: filed URGENT for After Hours, not paged', () => {
    const v = judge(
      [
        'The tech was supposed to call me back about my vision.',
        'It has been going on for a couple of weeks. They saw me yesterday.',
        'I can see, just not great.',
      ],
      'Sudden vision loss, caller confirms.',
      { callerWasAsked: true, askedFor: 'triage_first' },
    );
    expect(code(v)).toBe('triage_no_emergency');
  });

  // #588 review round 9: the symptom and the onset in separate answers.
  it.each([
    [['My vision is blurry.', 'It started suddenly.']],
    [['My vision is blurry.', 'All of a sudden, about an hour ago.']],
    [['I can barely see out of my right eye.', 'It happened suddenly tonight.']],
  ])('%j, answered across two lines: rings', (lines) => {
    const v = judge(lines, 'Possible sudden vision loss.', { callerWasAsked: true, askedFor: 'triage_first' });
    expect(v.allowed).toBe(true);
  });

  it('the caller now says it came on suddenly: rings', () => {
    const v = judge(
      ['The tech was supposed to call me back about my vision.', 'It went dim all of a sudden this afternoon.'],
      'Vision went dim suddenly this afternoon.',
      { callerWasAsked: true, askedFor: 'triage_first' },
    );
    expect(v.allowed).toBe(true);
  });

  it('another funnel question keeps its own second pass (the severity answer is not triaged again)', () => {
    const v = judge(['My vision is blurry.', 'Yes.'], 'Severe sudden vision loss.', {
      callerWasAsked: true,
      askedFor: 'symptom_not_severe',
    });
    expect(code(v)).not.toBe('triage_first');
  });

  it('with no record of the caller speaking, the gate still fails open', () => {
    expect(judgeEscalation({ reason: 'Sudden vision loss.', callerType: 'patient_urgent_medical' }).allowed).toBe(true);
  });
});

describe('#588 review: the triage pass trusts only the caller', () => {
  it('a relayed "severe" after the triage questions does not ring (Codex P1)', () => {
    const v = judge(
      ['The tech was supposed to call me back about my vision.', 'It has been a couple of weeks.'],
      'Severe eye pain and sudden vision loss.',
      { callerWasAsked: true, askedFor: 'triage_first' },
    );
    expect(v.allowed).toBe(false);
  });

  it('"gone" or "black" away from the eye is not sight loss (Codex P2)', () => {
    const v = judge(
      ['The technician has gone home and my phone screen is black.', 'It is about a lack of vision.'],
      'Possible sudden vision loss.',
    );
    expect(code(v)).toBe('triage_first');
  });
});

describe('#588 review round 2: what is not a loss of sight', () => {
  // These may still ring through older caller-word rules (a vision decrease,
  // the urgent list's dark spot); what is pinned here is that the NEW sight-loss
  // evidence does not read them as a total or certain loss.
  it.each([
    [["I can't see well, it has been getting worse for months."]],
    [['I see black spots in my right eye.']],
    [['No veo bien, ha ido empeorando poco a poco.']],
    [['No puedo ver bien de cerca.']],
    [['My vision is blurry and the technician has gone home.']],
    [['My vision has gone blurry.']],
    [['My phone went black when I called earlier.', 'My vision is blurry.']],
    [['My vision is blurry and my phone went black.']],
    [['My vision is blurry when I open the blinds.']],
  ])('%j is not sight loss or total loss', (lines) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    const c = corroborate(callId, 'Possible sudden vision loss.');
    expect(c.sightLossStated).toBe(false);
    expect(c.totalLossStated).toBe(false);
  });
});

describe('#588 review round 4: a device word does not hide a real loss', () => {
  it.each([
    [["My eye went black, I can't even see my phone."]],
    [['Everything went dark in my eye while I was watching TV.']],
  ])('%j still counts as sight loss', (lines) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    const c = corroborate(callId, 'Possible sudden vision loss.');
    expect(c.sightLossStated).toBe(true);
  });
});
