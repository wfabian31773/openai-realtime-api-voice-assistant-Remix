/**
 * THE DATE OF BIRTH A CALLER SAID ANYWHERE ON THE CALL (v303, Wayne 2026-12-08:
 * "sometimes a caller says their DOB on the call but the agent never puts it on
 * the ticket. Before any line treats the DOB as missing, scan the whole call
 * transcript for a DOB the caller spoke and pass it through").
 *
 * The ask-window reader (`dobFromCallerAnswer`) is deliberately conservative and
 * is untouched: a wrong date of birth is worse than none. This is the fallback
 * behind it, and it reads a line only on a cue: the caller's own words call the
 * date a birthday, or the line is nothing but a date answering an agent line
 * about the date of birth. Every transcript is synthetic.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  dobAnywhereInCall,
  dobFromCallerAnswer,
  isAboutTheBirthday,
  noteSpokenDob,
  resetSpokenDobs,
  spokenDobAnywhereFor,
  spokenDobFor,
} from './spokenDob';

const A = (s: string) => `AGENT: ${s}`;
const C = (s: string) => `CALLER: ${s}`;
const GREETING = A('Thank you for calling Azul Vision. How can I help you today?');
const ASK = A('And may I please have your date of birth, starting with the month, then the day, then the year?');
const SID = 'CA00000000000000000000000000900001';

beforeEach(() => resetSpokenDobs());

describe('a date the caller called their birthday, in the same line', () => {
  it.each([
    ['English, long form', 'Refill for Testa Lake, date of birth February 18, 1943, for my drops.', '1943-02-18'],
    ['English, digits', 'Patient Hal Stone, date of birth 10/25/1941, says his drops irritate his eyes.', '1941-10-25'],
        ['Spanish', 'Hola, llamo por la paciente Ana Ruiz, fecha de nacimiento 5 de mayo de 1948, necesita sus gotas.', '1948-05-05'],
  ])('%s', (_label, said, iso) => {
    const lines = [GREETING, C(said)];
    expect(dobFromCallerAnswer(lines)).toBeUndefined(); // the ask-window reader reads nothing here
    expect(dobAnywhereInCall(lines)).toBe(iso);
  });

  it('the caller\'s own birthday, said unasked, is not read: the call may be for someone else (Codex P1 on #567)', () => {
    expect(dobAnywhereInCall([GREETING, C('My birthday is March 3, 1950, and I need a refill for my husband.')])).toBeUndefined();
    expect(dobAnywhereInCall([GREETING, C('I was born March 3, 1950. Calling for my wife.')])).toBeUndefined();
    expect(dobAnywhereInCall([GREETING, C('My date of birth is March 3, 1950, and my wife needs her drops.')])).toBeUndefined();
    expect(dobAnywhereInCall([GREETING, C('Mi esposo necesita gotas. Yo nací el 3 de marzo de 1950.')])).toBeUndefined();
  });

  it('a date of birth given late, after the agent moved on', () => {
    const lines = [GREETING, C('I need a refill.'), A('Sure. Who is the patient?'), C('Testa Lake, date of birth March 3, 1950.')];
    expect(dobAnywhereInCall(lines)).toBe('1950-03-03');
  });
});

describe('a date alone, answering an agent line about the date of birth', () => {
  it('counts when the agent named the date of birth', () => {
    const lines = [GREETING, C('Refill please.'), A('Thanks. Just to confirm, what is the date of birth for the patient?'), C('March 3, 1950.')];
    expect(dobAnywhereInCall(lines)).toBe('1950-03-03');
  });

  it('does not count after an agent line about something else', () => {
    const lines = [GREETING, C('Refill please.'), A('Which office do you usually go to?'), C('March 3, 1950.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
  });
});

describe('what is not a date of birth', () => {
  it.each([
    ['an appointment', 'My appointment is on February 18, 2027, can you move it?'],
    ['a surgery date', 'The surgery was on March 3, 2026 and the drops burn.'],
    ['a records date range', 'I need my records from March 1st, 2025 until March 1st, 2026.'],
    ['a phone number', 'You can call me back at 5 5 5 0 1 0 0 1 9 4 3.'],
    ['an address', 'We live at 1943 Maple Street, apartment 18.'],
    ['a reference number', 'My reference number is 0 2 1 8 1 9 4 3.'],
  ])('%s', (_label, said) => {
    expect(dobAnywhereInCall([GREETING, C(said)])).toBeUndefined();
  });

  it('the agent saying a date is not the caller saying one', () => {
    expect(dobAnywhereInCall([GREETING, A('Your date of birth is March 3, 1950, correct?'), C('Yes.')])).toBeUndefined();
  });
});

describe('a date the caller takes back is gone', () => {
  it('a denial after a labelled date clears it', () => {
    const lines = [GREETING, C('Date of birth March 3, 1950.'), A('I have March third, nineteen fifty. Is that right?'), C("No, that's wrong.")];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
  });

  it('"That was my surgery date" takes a volunteered date back (Codex P1 on #567)', () => {
    const lines = [GREETING, C('Date of birth March 3, 1950.'), A('Thanks.'), C('Sorry, that was my surgery date.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
    noteSpokenDob(SID, lines);
    expect(spokenDobAnywhereFor(SID)).toBeUndefined();
  });

  it('the last labelled date wins', () => {
    const lines = [GREETING, C('Date of birth March 3, 1950.'), A('Thanks.'), C('Sorry, date of birth March 4, 1950.')];
    expect(dobAnywhereInCall(lines)).toBe('1950-03-04');
  });

  it('a date the caller takes back stays gone until they say one again', () => {
    const taken = [GREETING, C('Date of birth March 3, 1950.'), A('I have March third, nineteen fifty. Is that right?'), C("No, that's wrong.")];
    expect(dobAnywhereInCall(taken)).toBeUndefined();
    expect(dobAnywhereInCall([...taken, A('Sorry about that. Again?'), C('Date of birth March 4, 1950.')])).toBe('1950-03-04');
  });

  it('a birthday said otherwise later voids the ask answer, in the reader and the store (Codex P1 on #567)', () => {
    const lines = [GREETING, ASK, C('March 3, 1950.'), A('Thanks. Which office?'), C('Sorry, her date of birth is March 4, 1950.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
    noteSpokenDob(SID, lines);
    expect(spokenDobFor(SID)).toBeUndefined();
    expect(spokenDobAnywhereFor(SID)).toBeUndefined();
  });

  it('"that was my surgery date" after the agent moved on voids the ask answer (Codex P1 on #567)', () => {
    const lines = [GREETING, ASK, C('March 3, 1950.'), A('Thanks. What do you need?'), C('Sorry, that was my surgery date.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
    noteSpokenDob(SID, lines);
    expect(spokenDobAnywhereFor(SID)).toBeUndefined();
  });

  it('a correction the caller then reconfirms is the answer (Codex P2 on #567)', () => {
    const lines = [GREETING, C('Refill for Testa Lake, date of birth March 3, 1950.'), ASK, C('March 4, 1950.'),
      A('I have March fourth, nineteen fifty. And again, your date of birth?'), C('March 4, 1950.')];
    expect(dobAnywhereInCall(lines)).toBe('1950-03-04');
  });

  it('a first-person birthday said otherwise after the answer voids it too (Codex P1 on #567, round 4)', () => {
    const lines = [GREETING, ASK, C('March 3, 1950.'), A('Thanks. Which office?'), C('Sorry, my birthday is March 4, 1950.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
  });

  it('the old date said again in passing does not undo a correction (Codex P1 on #567, round 5)', () => {
    const lines = [GREETING, ASK, C('March 3, 1950.'), A('Thanks.'), C('Sorry, her date of birth is March 4, 1950.'),
      A('Which pharmacy?'), C('The one I used on March 3, 1950 is closed, so the one on Main.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
  });

  it('a first-person birthday after a volunteered one disputes it (Codex P1 on #567, round 5)', () => {
    const lines = [GREETING, C('Refill for Nora Gale, date of birth March 3, 1950.'), A('Thanks.'), C('My date of birth is March 4, 1950.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
  });

  it('someone else\'s birth date is not read (Codex P1 on #567, round 6)', () => {
    expect(dobAnywhereInCall([GREETING, C('Refill for Nora Gale, please.'), A('Sure.'), C('Her brother was born March 4, 1950, he takes the same drops.')])).toBeUndefined();
  });

  it('a bare date answering another question does not undo a correction (Codex P1 on #567, round 6)', () => {
    const lines = [GREETING, ASK, C('March 3, 1950.'), A('Thanks.'), C('Sorry, her date of birth is March 4, 1950.'),
      A('What is the earliest date you need records from?'), C('March 3, 1950.')];
    expect(dobAnywhereInCall(lines)).toBeUndefined();
  });

  it('the same birthday said again keeps it', () => {
    const lines = [GREETING, ASK, C('March 3, 1950.'), A('Thanks. Which office?'), C('Her date of birth is March 3, 1950, like I said.')];
    expect(dobAnywhereInCall(lines)).toBe('1950-03-03');
  });

  it('a date volunteered before the ask gives way to the answer to the ask', () => {
    const lines = [GREETING, C('Date of birth March 3, 1950.'), ASK, C('March 5, 1950.')];
    expect(dobFromCallerAnswer(lines)).toBe('1950-03-05');
    expect(dobAnywhereInCall(lines)).toBe('1950-03-05');
  });
});

describe('the per-call store', () => {
  it('holds a volunteered date for the tools, apart from the ask answer', () => {
    noteSpokenDob(SID, [GREETING, C('Refill for Testa Lake, date of birth February 18, 1943.')]);
    expect(spokenDobFor(SID)).toBeUndefined();
    expect(spokenDobAnywhereFor(SID)).toBe('1943-02-18');
  });

  it('follows the record: a later line that takes the date back removes it', () => {
    const first = [GREETING, C('Refill for Testa Lake, date of birth February 18, 1943.')];
    noteSpokenDob(SID, first);
    expect(spokenDobAnywhereFor(SID)).toBe('1943-02-18');
    noteSpokenDob(SID, [...first, A('I have February eighteenth, nineteen forty-three. Is that right?'), C("No, that's wrong.")]);
    expect(spokenDobAnywhereFor(SID)).toBeUndefined();
  });

  it('the ask answer comes first', () => {
    noteSpokenDob(SID, [GREETING, ASK, C('March 3, 1950.')]);
    expect(spokenDobFor(SID)).toBe('1950-03-03');
    expect(spokenDobAnywhereFor(SID)).toBe('1950-03-03');
  });

  it('a call id that is not a Twilio call id holds nothing', () => {
    noteSpokenDob('not-a-sid', [GREETING, C('Date of birth March 3, 1950.')]);
    expect(spokenDobAnywhereFor('not-a-sid')).toBeUndefined();
  });
});

describe('isAboutTheBirthday: which caller lines a "no" can take the date back from', () => {
  it('a no answering an agent line about the date of birth', () => {
    expect(isAboutTheBirthday([GREETING, ASK, C('No.')], 2)).toBe(true);
  });
  it('a no answering a readback of the date', () => {
    expect(isAboutTheBirthday([GREETING, A('I have March third, nineteen fifty. Is that right?'), C('No.')], 2)).toBe(true);
  });
  it('a no about something else is not about it', () => {
    expect(isAboutTheBirthday([GREETING, A('Is that office too far for you?'), C('No, too far.')], 2)).toBe(false);
    expect(isAboutTheBirthday([GREETING, A('Is your callback number 5 5 5 0 1 0 0?'), C('No, wrong number.')], 2)).toBe(false);
  });
  it('a digit that is not a date is not a date (Codex P2 on #567)', () => {
    expect(isAboutTheBirthday([GREETING, C('Date of birth March 3, 1950.'), A('Thanks. What is a good callback number?'), C('No, my callback number is 555-0100.')], 3)).toBe(false);
    expect(isAboutTheBirthday([GREETING, A('Which office?'), C('No, the one on 5th street, suite 12.')], 2)).toBe(false);
  });
  it('a denial that carries another date\'s subject is not about it (Codex P2 on #567)', () => {
    expect(isAboutTheBirthday([GREETING, A('Do you have an upcoming appointment?'), C('No, my appointment was March 4, 2025.')], 2)).toBe(false);
  });
  it('a line that names the birthday, or carries a date, is about it whatever came before', () => {
    expect(isAboutTheBirthday([GREETING, A('Which office?'), C('No, my birthday is March 4, 1950.')], 2)).toBe(true);
    expect(isAboutTheBirthday([GREETING, A('Which office?'), C('Sorry, I meant March 4, 1950.')], 2)).toBe(true);
  });
});
