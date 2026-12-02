/**
 * BLURRY VISION IS NOT AN URGENT CALL (v287).
 *
 * Operator, 2026-12-01 5:42 PM PT: "Blurry vision is not an urgent call."
 * VA-92221 rang the on-call provider for a red eye with blurry vision and
 * lightheadedness when taking a medication. The gate's VISION_CHANGE list
 * rang outright on any vision word, and the caller had said "blurry".
 *
 * Now: an acute change (loss, decrease, cannot see, curtain, dark spot,
 * double vision) rings outright; plain blur rings only when the caller says
 * it is severe or sudden, or after surgery; blur tied to a medication needs
 * the caller's own word for it. Everything else is the severity funnel: an
 * URGENT After Hours ticket plus one question.
 *
 * Synthetic caller lines in the shapes of the calls. No real words.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { corroborate, recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';
import { judgeEscalation } from './afterHoursEscalationGate';

const CALL = 'CA00000000000000000000000000000285';
beforeEach(() => releaseCallerSpeech(CALL));

function judge(spoken: string[], reason: string, callerWasAsked = false) {
  releaseCallerSpeech(CALL);
  for (const line of spoken) recordCallerSpeech(CALL, line);
  return judgeEscalation({
    callerType: 'patient',
    reason,
    corroboration: corroborate(CALL, reason),
    callerWasAsked,
  } as any);
}

describe('v287: blurry vision is not an urgent call', () => {
  it('the VA-92221 shape (red eye, blur and lightheadedness on a medication) is the funnel', () => {
    const v = judge(
      [
        'My eye is red and it gets glossy when I use the medication.',
        'And my vision gets blurry and I feel lightheaded when I take it.',
      ],
      'Red eye that turns glossy with medication, blurry vision and lightheadedness when taking the medication, ' +
        'waiting for provider instructions. Blurry vision is a vision change making this urgent.',
    );
    expect(v.allowed).toBe(false);
    if (!v.allowed) expect(v.code).toBe('symptom_not_severe');
  });

  it.each([
    [['My vision is blurry.'], 'Patient reports blurry vision.'],
    [['Things look a little foggy today.'], 'Foggy vision, a vision change.'],
    [['I have some trouble seeing at night.'], 'Trouble seeing, vision changes.'],
    [['My eyes feel dry and my vision is blurry.'], 'Dry eyes with blurry vision.'],
  ])('plain blur without severity or suddenness funnels: %s', (spoken, reason) => {
    const v = judge(spoken, reason);
    expect(v.allowed).toBe(false);
    if (!v.allowed) expect(v.code).toBe('symptom_not_severe');
  });

  it('the model relaying "severe" for medication blur does not ring; the caller saying it does', () => {
    expect(
      judge(['My vision gets blurry when I use the drops.'], 'Severe blurry vision from the eye drops.', true).allowed,
    ).toBe(false);
    expect(
      judge(['My vision got suddenly very blurry after the drops.'], 'Sudden blurry vision after the drops.').allowed,
    ).toBe(true);
  });

  it.each([
    [['My vision suddenly went blurry an hour ago.'], 'Sudden blurry vision.'],
    [['The blur is severe, I can barely function.'], 'Severe blurry vision.'],
    [['I had surgery yesterday and my vision is blurry now.'], 'Blurry vision after surgery yesterday.'],
  ])('blur that is sudden, severe or post-op rings: %s', (spoken, reason) => {
    expect(judge(spoken, reason).allowed).toBe(true);
  });

  it.each([
    [['I lost my vision in the left eye.'], 'Vision loss in the left eye.'],
    [['My vision decreased a lot since this morning.'], 'Decreased vision since this morning.'],
    [["I can't see out of my right eye."], 'Cannot see out of the right eye.'],
    [['I cannot see well out of that eye now.'], 'Caller cannot see well.'],
    [["It's like a curtain came down."], 'Curtain over vision.'],
    [['My vision is cloudy since this afternoon.'], 'Cloudiness of vision.'],
    [['I am seeing double all of a sudden.'], 'Sudden double vision.'],
    [['He has wet macular degeneration and now he sees wavy lines.'], 'Vision changes, wet macular degeneration, seeing wavy lines.'],
  ])('an acute change in vision still rings: %s', (spoken, reason) => {
    expect(judge(spoken, reason).allowed).toBe(true);
  });
});
