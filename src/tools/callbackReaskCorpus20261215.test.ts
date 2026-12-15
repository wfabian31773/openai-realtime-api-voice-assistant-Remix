/**
 * QUESTION_REPETITION, REPLAYED: THE CALLBACK NUMBER ASKED AGAIN AFTER A YES.
 *
 * Observatory finding `surgery:question_repetition` (brief of 2026-12-12,
 * Hub call 0f59d633). The agent read the caller's number back, the caller
 * said "Yes", and the filing gate (callbackConfirm.ts) still asked "Is the
 * number ending in … the best one to reach you?", because a word like
 * "office" or "ticket" sat in an EARLIER sentence of the read-back turn.
 *
 * In the 14 days to 2026-12-15, 43 of the 590 calls the gate asked had
 * already heard a yes to that number. This reads 22 of them as confirmed.
 *
 * Each case is a real Hub `call_logs.id` with the read-back in the shape it
 * was said; names and numbers are invented (555). Transcripts never enter git.
 */
import { describe, it, expect } from 'vitest';
import { readCallback, wasConfirmed } from './spokenCallback';

const NUMBER = '6265550142';

function heardAfter(readBack: string, answer = 'Yes.'): ReturnType<typeof readCallback> {
  return readCallback([
    'AGENT: Thank you for calling Azul Vision. How can I help?',
    'CALLER: I need someone to call me about my visit.',
    `AGENT: ${readBack}`,
    `CALLER: ${answer}`,
  ]);
}

const RESCUED: Array<[id: string, lane: string, readBack: string]> = [
  ['0f59d633-6b77-40ae-82bc-8f37b895d978', 'surgery', "Your record shows no upcoming appointments, and the Pasadena office is where you've been seen before. Is 626-555-0142 the best number for them to reach you at?"],
  ['4dfb5791-0448-48a8-b11d-b1dcbf91a743', 'surgery', "I don't see an open ticket from your earlier message. Is 626-555-0142 the best number to reach you at?"],
  ['4c86ca18-38c9-41b6-a118-9abf790a2a60', 'optical', 'Checking the status of your glasses order at Monrovia. Is six two six, five five five, zero one four two the best number to reach you at?'],
  ['3ab8a4a0-9aff-4466-ba20-9832b9d1ce73', 'tech', 'CVS in Riverside, and they have been unable to fill it. Is the best number to reach you still 626-555-0142?'],
  ['76acbab0-dd49-42e4-ae5a-648c4b7b271e', 'optical', "I can't see order statuses from here. I can put in a request for the optical team to call you back about it. Is that the number ending in 0142 the best one to reach you at?"],
  ['b37145c0-50a8-4734-8443-72cc453b91a6', 'tech', 'Walgreens on Main Street. The best number to reach you is six two six, five five five, zero one four two. Is that still good?'],
  ['e84e4040-8ef1-4021-982d-d603d27c9c36', 'tech', "I'm still seeing a confirmation gap on my end. Can I reach you back at the number ending in 0142?"],
  ['c85cc2ec-6748-43e8-9024-848057b6e475', 'records', 'Great, the Downtown office. Is the best number to reach you still the one ending in 0142?'],
];

describe('a yes to the read-back sentence confirms the number (real calls, synthetic words)', () => {
  for (const [id, lane, readBack] of RESCUED) {
    it(`${lane} ${id.slice(0, 8)}: confirmed, so the gate does not ask again`, () => {
      expect(wasConfirmed(heardAfter(readBack), NUMBER)).toBe(true);
    });
  }

});

describe('what stays unconfirmed', () => {
  it("another number in an earlier sentence is never confirmed with the caller's", () => {
    const heard = heardAfter('Our office number is 626-555-0199. Is 626-555-0142 the best number to reach you?');
    expect(wasConfirmed(heard, NUMBER)).toBe(true);
    expect(wasConfirmed(heard, '6265550199')).toBe(false);
  });

  it('a yes to a different question after the number confirms nothing', () => {
    expect(wasConfirmed(heardAfter('Your callback number is 626-555-0142. Do you have that member ID number ready?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('Your callback number is 626-555-0142. Is Pasadena the office you would like them to use?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('Great, that number is 626-555-0142. And may I please have your last name?'), NUMBER)).toBe(false);
  });

  it('a bare "correct?" after another sentence names whose number it is confirms nothing (Codex P1 on #609)', () => {
    expect(wasConfirmed(heardAfter('Let me confirm the pharmacy number. Is 626-555-0142 correct?'), NUMBER)).toBe(false);
  });

  it('"best number" alone does not say whose number it is (Codex P1 on #609, round 2)', () => {
    expect(wasConfirmed(heardAfter('Let me confirm the pharmacy number. Is 626-555-0142 the best number?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('Let me confirm the pharmacy number. Is 626-555-0142 the callback number?'), NUMBER)).toBe(false);
  });

  it('a follow-up about calling, not about the number, confirms nothing (Codex P2 on #609, round 2)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Your callback number is 626-555-0142. Can we call you tomorrow?'), NUMBER)).toBe(false);
  });

  it('a yes to a choice of two numbers confirms neither (Codex P1 on #609, round 5)', () => {
    const heard = heardAfter('I found your ticket. Should we reach you at 626-555-0142 or 626-555-0199?');
    expect(wasConfirmed(heard, NUMBER)).toBe(false);
    expect(wasConfirmed(heard, '6265550199')).toBe(false);
    expect(wasConfirmed(heardAfter('I found your ticket. Should we call you at 626-555-0142 or the number ending 7751?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('I found your ticket. Your callback number is 626-555-0142. Is that the best number or should we use another one?'), NUMBER)).toBe(false);
  });

  it('a yes to another question said with the number confirms nothing (Codex rounds 3-8 on #609)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Before we call you at 626-555-0142, do you need an interpreter?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('I found your ticket. Your callback number is 626-555-0142, can we call you tomorrow?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('I found your ticket. Are both your numbers ending 0142 and ending 0199 still active?'), NUMBER)).toBe(false);
  });

  it('a question about something else that is "still" true confirms nothing (Codex round 9 on #609)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Is your number 626-555-0142 still disconnected?'), NUMBER)).toBe(false);
  });

  it('a second question joined with "and" reads nothing (Codex round 11 on #609)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Is 626-555-0142 the best number to reach you and are you available tomorrow?'), NUMBER)).toBe(false);
  });

  it('a negated read-back or any joined second question reads nothing (Codex round 12 on #609)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Is 626-555-0142 no longer the best number to reach you?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('I found your ticket. Is 626-555-0142 the best number to reach you and is tomorrow okay?'), NUMBER)).toBe(false);
  });

  it('negation anywhere in the read-back, or a question about something else, reads nothing (Codex round 13 on #609)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Your callback number is no longer 626-555-0142. Is that correct?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('I found your ticket. Your callback number is 626-555-0142. Is that the number you want removed?'), NUMBER)).toBe(false);
  });

  it('an old number, or an ask for a new one, reads nothing (Codex round 14 on #609)', () => {
    expect(wasConfirmed(heardAfter('I checked with the office. Your old number is 626-555-0142. Can you give me the best number to reach you?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('I found your ticket. Your number on file is 626-555-0142. Can I get the best number to reach you?'), NUMBER)).toBe(false);
  });

  it('the validation must itself be the question (Codex round 10 on #609)', () => {
    expect(wasConfirmed(heardAfter('The office is closed. If 626-555-0142 is the best number to reach you, do you need an interpreter?'), NUMBER)).toBe(false);
  });

  it('"is that okay" must be the whole question (Codex P2 on #609, round 4)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Your callback number is 626-555-0142. Is that okay if we call tomorrow?'), NUMBER)).toBe(false);
  });

  it('a yes to a follow-up question that is not about the number confirms nothing (Codex P2 on #609)', () => {
    expect(wasConfirmed(heardAfter('I found your ticket. Your callback number is 626-555-0142. Are you available tomorrow?'), NUMBER)).toBe(false);
  });

  it("the number's own sentence naming someone else's number confirms nothing", () => {
    expect(wasConfirmed(heardAfter('Let me get this logged. Is 626-555-0142 the best callback number for the pharmacy?'), NUMBER)).toBe(false);
    expect(wasConfirmed(heardAfter('I have it. Is 626-555-0142 the fax number for the office?'), NUMBER)).toBe(false);
  });

  it('a no still rejects the number read back in the sentence', () => {
    const heard = heardAfter("I don't see an open ticket. Is 626-555-0142 the best number to reach you?", 'No, that is my old one.');
    expect(wasConfirmed(heard, NUMBER)).toBe(false);
    expect(heard.rejected).toContain(NUMBER);
  });
});
