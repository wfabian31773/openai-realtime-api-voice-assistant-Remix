import { describe, it, expect } from 'vitest';
import { passesLuhn, removeCardNumbers, CARD_REMOVED } from './cardNumber';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
const { scrubString } = await import('../services/toolPayloads');
const { DRAFTED_REQUEST_TOOLS } = await import('../tools/draftedRequest');

describe('card numbers are never stored (v305)', () => {
  it('Luhn', () => {
    expect(passesLuhn('4111111111111111')).toBe(true);
    expect(passesLuhn('4111111111111112')).toBe(false);
  });
  it('a tool payload loses a card number, keeps a phone number and a 12-digit reference', () => {
    expect(scrubString('pay with 4111 1111 1111 1111 today')).toBe('pay with [card number removed] today');
    expect(scrubString('call 555-555-0100')).toBe('call 555-555-0100');
    expect(removeCardNumbers('ref 123456789012')).toBe('ref 123456789012');
  });
  it('the billing and research tools feed the teardown sweep their request', () => {
    for (const t of ['classify_billing_request', 'file_billing_ticket', 'classify_research_request', 'file_research_ticket']) {
      expect(DRAFTED_REQUEST_TOOLS.has(t)).toBe(true);
    }
  });
});

describe('codex round 3', () => {
  it('repeated separators do not hide a card number', () => {
    expect(scrubString('4111  1111  1111  1111')).toBe('[card number removed]');
    expect(removeCardNumbers('4111 - 1111 - 1111 - 1111')).toBe('[card number removed]');
  });
});

describe('codex round 4', () => {
  it('a card followed by its security code is removed whole', () => {
    expect(removeCardNumbers('4111 1111 1111 1111 123')).toBe('[card number removed]');
    expect(scrubString('card 4111111111111111 cvv 123')).toBe('card [card number removed] cvv 123');
  });
  it('a phone number pair is not a card', () => {
    expect(removeCardNumbers('5555550100')).toBe('5555550100');
  });
});

describe('codex round 5', () => {
  it('non-breaking spaces and typographic dashes do not hide a card', () => {
    expect(removeCardNumbers('4111\u00a01111\u00a01111\u00a01111')).toBe('[card number removed]');
    expect(removeCardNumbers('4111\u20131111\u20131111\u20131111')).toBe('[card number removed]');
  });
});

describe('codex round 6', () => {
  it('a card right after a callback number in one digit run is removed', () => {
    expect(removeCardNumbers('5555550100 4111111111111111')).toBe('[card number removed]');
  });
});

describe('v312 fix 1: every way a card can be written', () => {
  const CARD = '4111111111111111';
  const toScript = (zero: number) => CARD.replace(/\d/g, (d) => String.fromCodePoint(zero + Number(d)));
  const SCRIPTS: Array<[string, number]> = [
    ['fullwidth', 0xff10], ['Arabic-Indic', 0x0660], ['Extended Arabic-Indic', 0x06f0],
    ['Devanagari', 0x0966], ['Bengali', 0x09e6], ['Thai', 0x0e50], ['mathematical bold', 0x1d7ce],
  ];
  for (const [name, zero] of SCRIPTS) {
    it(`${name} digits`, () => {
      expect(removeCardNumbers(`my card is ${toScript(zero)} thanks`)).toBe(`my card is ${CARD_REMOVED} thanks`);
    });
  }
  it('fullwidth digits with fullwidth spaces and ideographic dashes', () => {
    const t = '４１１１　１１１１－１１１１．１１１１';
    expect(removeCardNumbers(t)).toBe(CARD_REMOVED);
  });
  for (const [label, text] of [
    ['spaces', '4111 1111 1111 1111'], ['dashes', '4111-1111-1111-1111'], ['dots', '4111.1111.1111.1111'],
    ['en dashes', '4111\u20131111\u20131111\u20131111'], ['commas', '4111,1111,1111,1111'],
    ['a line break', '4111 1111\n1111 1111'], ['several spaces', '4111   1111   1111   1111'],
  ] as const) {
    it(`separated by ${label}`, () => expect(removeCardNumbers(`card ${text} ok`)).toBe(`card ${CARD_REMOVED} ok`));
  }
  it('a phone number, a date of birth and a 12-digit reference are left alone', () => {
    for (const t of ['call 555-555-0100', 'born 03/17/1973', 'ref 123456789012', '(555) 555-0100 ext 12']) {
      expect(removeCardNumbers(t)).toBe(t);
    }
  });
  it('a number split across caller turns, with the agent talking between, is removed from every turn', () => {
    const t = [
      'AGENT: Go ahead whenever you are ready.',
      'CALLER: 4111 1111',
      'AGENT: Okay, I am listening.',
      'CALLER: 1111 1111',
      'AGENT: Thank you.',
    ].join('\n');
    const out = removeCardNumbers(t);
    expect(out).not.toMatch(/1111/);
    expect(out).toContain('AGENT: Okay, I am listening.');
    expect(out.match(/\[card number removed\]/g)!.length).toBe(2);
  });
  it('the agent reading it back is removed too', () => {
    const out = removeCardNumbers('CALLER: 4111111111111111\nAGENT: 4111 1111\nAGENT: 1111 1111');
    expect(out).not.toMatch(/1111/);
  });
  it('digits in one turn and a date of birth in the next are not a card', () => {
    const t = 'CALLER: 555 555 0100\nAGENT: And the date of birth?\nCALLER: 03 17 1973';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('a "could you repeat that?" between the two halves does not break the group (Codex, v312)', () => {
    const t = ['CALLER: 4111 1111', 'AGENT: Could you repeat that?', 'CALLER: 1111 1111', 'AGENT: Thank you.'].join('\n');
    const out = removeCardNumbers(t);
    expect(out).not.toMatch(/1111/);
    expect(out).toContain('AGENT: Could you repeat that?');
  });
  it('a card introduced in ordinary speech and finished in the next turn is removed from both (Codex, v312)', () => {
    const out = removeCardNumbers('CALLER: my card number is 4111 1111\nCALLER: 1111 1111');
    expect(out).not.toMatch(/1111/);
    expect(out).toContain('my card number is');
  });
  it('a 14-digit prefix and a 2-digit tail across turns is removed (Codex, v312)', () => {
    const out = removeCardNumbers('CALLER: 41111111111111\nAGENT: Okay.\nCALLER: 11');
    expect(out).not.toMatch(/4111/);
  });
  it('a Spanish repeat prompt between the halves does not break the group (Codex, v312)', () => {
    const out = removeCardNumbers('CALLER: 4111 1111\nAGENT: ¿Puede repetir eso?\nCALLER: 1111 1111');
    expect(out).not.toMatch(/1111/);
  });
  it('a long repeat prompt between the halves does not break the group (Codex, v312)', () => {
    const out = removeCardNumbers("CALLER: 4111 1111\nAGENT: Sorry, I didn't catch the last part of that number. Could you repeat it?\nCALLER: 1111 1111");
    expect(out).not.toMatch(/1111/);
  });
  it('slashes between groups do not hide a card (Codex, v312)', () => {
    expect(removeCardNumbers('card 4111/1111/1111/1111 ok')).toBe('card [card number removed] ok');
    expect(removeCardNumbers('born 03/17/1973')).toBe('born 03/17/1973');
  });
  it('a card dictated as English words, with "oh" for zero, is removed (Wayne, v312)', () => {
    const out = removeCardNumbers('CALLER: it is four one one one, one one one one, one one one one, one one one one');
    expect(out).toContain(CARD_REMOVED);
    expect(out).not.toMatch(/one one/);
    // 4000 0000 0000 0002 is a Luhn-valid test number read with "oh".
    expect(removeCardNumbers('four oh oh oh oh oh oh oh oh oh oh oh oh oh oh two')).toBe(CARD_REMOVED);
  });
  it('digits with a single digit word beside them are read as one card (Codex, v312)', () => {
    expect(removeCardNumbers('4111 1111 1111 111 one')).toBe(CARD_REMOVED);
    expect(removeCardNumbers('one 111 1111 1111 1111'.replace(/^one/, 'four'))).toBe(CARD_REMOVED);
    expect(removeCardNumbers('call 555 0100, one more thing')).toBe('call 555 0100, one more thing');
  });
  it('a card dictated as Spanish words is removed', () => {
    const out = removeCardNumbers('CALLER: cuatro uno uno uno uno uno uno uno uno uno uno uno uno uno uno uno');
    expect(out).toContain(CARD_REMOVED);
    expect(out).not.toMatch(/uno uno/);
  });
  it('a card dictated in words across two turns is removed', () => {
    const out = removeCardNumbers('CALLER: four one one one one one one one\nAGENT: Go on.\nCALLER: one one one one one one one one');
    expect(out).not.toMatch(/one one/);
  });
  it('a phone number, a date of birth and a dollar amount in words are left alone', () => {
    for (const t of [
      'CALLER: five five five, five five five, oh one oh oh',
      'CALLER: my birthday is march third, nineteen sixty',
      'CALLER: the charge was one hundred seventeen dollars',
      'CALLER: cinco cinco cinco, cinco cinco cinco, cero uno cero cero',
      'CALLER: oh, oh, I see',
    ]) expect(removeCardNumbers(t)).toBe(t);
  });
  it('a card split across turns whose last turn also holds the security code is removed (Codex, v312)', () => {
    const out = removeCardNumbers('CALLER: 4111 1111\nCALLER: 1111 1111 1234');
    expect(out).not.toMatch(/1111/);
  });
  it('"Is that your card number?" between the halves does not break the group (Codex, v312)', () => {
    expect(removeCardNumbers('CALLER: 4111 1111\nAGENT: Is that your card number?\nCALLER: 1111 1111')).not.toMatch(/1111/);
    expect(removeCardNumbers('CALLER: 4111 1111\nAGENT: ¿Es el número de su tarjeta?\nCALLER: 1111 1111')).not.toMatch(/1111/);
  });
  it('a callback number and its extension survive (Codex, v312)', () => {
    const t = 'CALLER: 4155550123\nAGENT: Okay.\nCALLER: extension 101';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('a second half grouped 2-2-4 like a date is still part of the card (Codex, v312)', () => {
    expect(removeCardNumbers('CALLER: 4111 1111\nAGENT: Go on.\nCALLER: 11-11-1111')).not.toMatch(/1111/);
  });
  it('a birth date said after a phone number is left alone', () => {
    const t = 'CALLER: 212-555-0100\nAGENT: Thanks.\nCALLER: born 03-17-1973';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('the last digit spoken as a word in its own turn is still part of the card (Codex, v312)', () => {
    const out = removeCardNumbers('CALLER: 4111 1111 1111 111\nAGENT: And the last digit?\nCALLER: one');
    expect(out).not.toMatch(/4111/);
    expect(out).toContain(CARD_REMOVED);
  });
  it('a lone "one" turn is left alone when there is no card', () => {
    const t = 'AGENT: How many patients?\nCALLER: one';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('a long agent statement between the halves does not break the group (Codex, v312)', () => {
    const t = 'CALLER: 4111 1111\nAGENT: Please stop reading those numbers because we cannot accept payment over the phone, sorry.\nCALLER: 1111 1111';
    expect(removeCardNumbers(t)).not.toMatch(/1111/);
  });
  it('parentheses and other punctuation between groups do not hide a card (Codex, v312)', () => {
    expect(removeCardNumbers('card 4111 (1111) 1111 1111 ok')).toBe('card [card number removed] ok');
    expect(removeCardNumbers('card (4111) [1111] 1111_1111')).not.toMatch(/1111/);
  });
  it('a question that does not ask for something else keeps the group open (Codex, v312)', () => {
    expect(removeCardNumbers('CALLER: 4111 1111\nAGENT: Could you stop there?\nCALLER: 1111 1111')).not.toMatch(/1111/);
  });
  it('a question that asks for a birth date still ends the group', () => {
    const t = 'CALLER: 212-555-0100\nAGENT: And your date of birth?\nCALLER: 03 17 1973';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('a conjunction before the last spoken digit does not hide the card (Codex, v312)', () => {
    expect(removeCardNumbers('4111 1111 1111 111 and one')).toBe(CARD_REMOVED);
    expect(removeCardNumbers('cuatro 4111 1111 1111 111 y uno')).not.toMatch(/4111/);
  });
  it('words around a number are left alone when there is no card', () => {
    const t = 'I have 2 kids and one dog';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('periods between spoken groups do not hide the card (Codex, v312)', () => {
    const t = 'four one one one. one one one one. one one one one. one one one one';
    expect(removeCardNumbers(t)).toBe(CARD_REMOVED);
    expect(removeCardNumbers('oh. oh, I see, one.')).toBe('oh. oh, I see, one.');
  });
  it('both halves in one turn with words between them are removed (Codex, v312)', () => {
    expect(removeCardNumbers('CALLER: 4111 1111 the rest is 1111 1111')).not.toMatch(/1111/);
    expect(removeCardNumbers('my card is 4111 1111 and then 1111 1111')).not.toMatch(/1111/);
  });
  it('a phone number and a dollar amount in one turn survive', () => {
    const t = 'CALLER: call me at 212-555-0100 about the $17.00 charge';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('a bare 1.11 after card digits is not treated as money (Codex, v312)', () => {
    expect(removeCardNumbers('CALLER: 4111 1111 1111 1\nAGENT: Go on.\nCALLER: 1.11')).not.toMatch(/4111/);
  });
  it('a dollar amount with a currency word survives', () => {
    const t = 'CALLER: 212-555-0100\nAGENT: Got it.\nCALLER: it was 17.00 dollars';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('a callback number followed by a dollar amount survives in the transcript (Wayne, v312)', () => {
    const t = 'CALLER: 212-555-0100\nAGENT: Got it.\nCALLER: The charge was $17.00';
    expect(removeCardNumbers(t)).toBe(t);
  });
  it('only the pieces that make the card are removed; a neighbouring number stays', () => {
    const out = removeCardNumbers('CALLER: 4111 1111\nAGENT: Go on.\nCALLER: 1111 1111\nAGENT: And your number?\nCALLER: 212-555-0100');
    expect(out).not.toMatch(/1111/);
    expect(out).toContain('212-555-0100');
  });
  it('payloads: the stored tool payload loses a fullwidth card', () => {
    expect(scrubString('pay with ４１１１ １１１１ １１１１ １１１１')).toBe(`pay with ${CARD_REMOVED}`);
  });
});

describe('v312 fix 1: the billing call record', () => {
  it('a billing call keeps no card number in the transcript or the timed turns', async () => {
    const { cardFreeTranscript } = await import('../runtime/mediaStreamBridge');
    const turns = [
      { role: 'caller', text: '4111 1111', atMs: 1 },
      { role: 'agent', text: 'Okay, go on.', atMs: 2 },
      { role: 'caller', text: '1111 1111', atMs: 3 },
    ] as never[];
    const transcript = 'CALLER: 4111 1111\nAGENT: Okay, go on.\nCALLER: 1111 1111';
    const out = cardFreeTranscript('billing', transcript, turns);
    expect(out.transcript).not.toMatch(/1111/);
    expect(JSON.stringify(out.turns)).not.toMatch(/1111/);
    expect(out.turns[1].text).toBe('Okay, go on.');
  });
  it('a card split across two timed turns is scrubbed from the turns even when a turn holds a line break', async () => {
    const { cardFreeTranscript } = await import('../runtime/mediaStreamBridge');
    const turns = [
      { role: 'caller', text: 'my card is\n4111 1111', atMs: 1 },
      { role: 'agent', text: 'Go on.', atMs: 2 },
      { role: 'caller', text: '1111 1111', atMs: 3 },
    ] as never[];
    const out = cardFreeTranscript('billing', 'CALLER: my card is 4111 1111\nAGENT: Go on.\nCALLER: 1111 1111', turns);
    expect(JSON.stringify(out.turns)).not.toMatch(/1111/);
    expect(out.transcript).not.toMatch(/1111/);
    expect(out.turns[1].text).toBe('Go on.');
  });
  it('a card whose second half is on a continuation line of the transcript is scrubbed', async () => {
    const { cardFreeTranscript } = await import('../runtime/mediaStreamBridge');
    const out = cardFreeTranscript('billing', 'CALLER: the card is 4111 1111\nthe rest is\n1111 1111', [] as never[]);
    expect(out.transcript).not.toMatch(/1111/);
  });
  it('every other line is returned as recorded', async () => {
    const { cardFreeTranscript } = await import('../runtime/mediaStreamBridge');
    const t = 'CALLER: 4111111111111111';
    expect(cardFreeTranscript('optical', t, []).transcript).toBe(t);
  });
});
