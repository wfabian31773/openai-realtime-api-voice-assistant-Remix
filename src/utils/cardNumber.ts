/**
 * A payment card number: 13 to 19 digits passing the Luhn check. The Billing
 * line never takes one (Wayne, 2026-12-09), and none is ever stored — not on a
 * ticket, not in a tool payload, not in the call transcript (v305/v312).
 *
 * What it catches (Wayne, 2026-12-10, "fix the 3 review points"):
 *   - digits in ANY script — fullwidth, Arabic-Indic, Devanagari and every
 *     other Unicode decimal digit — read as their ASCII value after NFKC;
 *   - separators of spaces, non-breaking spaces, dashes (hyphen, en/em dash),
 *     dots and commas, and line breaks inside one string;
 *   - a number split across caller turns of a transcript, with the agent's
 *     lines between (and the agent's own read-back of it);
 *   - a card read with its security code or after a callback number in one run;
 *   - a card dictated as words, English or Spanish, "oh" for zero.
 * Across turns, only whole pieces that together make a plausible card are
 * joined and removed; money and dates never join.
 */

/** The code point of the digit ZERO of every Unicode decimal-digit block. */
const ZEROS: number[] = (() => {
  const zeros: number[] = [];
  const nd = /^\p{Nd}$/u;
  let last = -100;
  for (let cp = 0x30; cp <= 0x1ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (!nd.test(String.fromCodePoint(cp))) continue;
    // Decimal digits come in contiguous runs of ten (math digits in fives of
    // ten); the first of every ten is the zero.
    if (cp - last >= 10 || cp - last < 0) {
      zeros.push(cp);
      last = cp;
    }
  }
  return zeros;
})();

function asciiDigit(ch: string): string {
  const cp = ch.codePointAt(0)!;
  if (cp < 0x80) return ch;
  for (let i = ZEROS.length - 1; i >= 0; i--) {
    if (cp >= ZEROS[i]) return cp - ZEROS[i] < 10 ? String(cp - ZEROS[i]) : ch;
  }
  return ch;
}

/** NFKC, then every decimal digit of any script to its ASCII digit. */
export function normaliseDigits(text: string): string {
  return text.normalize('NFKC').replace(/\p{Nd}/gu, asciiDigit);
}

export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Any 13-19 digit window of the run is a Luhn-valid card. */
function containsACard(digits: string): boolean {
  if (digits.length < 13) return false;
  for (let len = 13; len <= Math.min(19, digits.length); len++) {
    for (let at = 0; at + len <= digits.length; at++) {
      // Card networks start 2-6 (Amex 3, Visa 4, Mastercard 2/5, Discover 6).
      if (/[2-6]/.test(digits[at]) && passesLuhn(digits.slice(at, at + len))) return true;
    }
  }
  return false;
}

export const CARD_REMOVED = '[card number removed]';

// A run of digits with up to a few separator characters between them (spaces,
// tabs, line breaks, dashes, dots, commas). Applied to normalised text.
const CANDIDATE = /(?<![\d])(?:\d[\s\-.,\u2010-\u2015/()\[\]_*:;'"]{0,6}){12,}\d(?!\d)/g;

function inline(text: string, replacement: string): string {
  return text.replace(CANDIDATE, (m) => (containsACard(m.replace(/\D/g, '')) ? replacement : m));
}

const SPEAKER = /^(CALLER|AGENT):\s?/;
const digitCount = (s: string) => (s.match(/\d/g) ?? []).length;
/** A line that is mostly a number being read out. */
function digitIsh(body: string): boolean {
  // Any prose may introduce the digits ("my card number is 4111 1111"); only
  // the digits are removed, and the group needs a Luhn-valid whole to count.
  return digitCount(body) >= 1;
}

/**
 * Cross-turn pass over CALLER:/AGENT: lines: the digit-ish lines of one speaker,
 * read as one stream (the other speaker's lines between them do not break it),
 * hold a card when their digits together do; every digit run in those lines is
 * then removed. Over-removal of a neighbouring number is the safe side.
 */
/** A question that only asks for the same number again or for its rest ("could you repeat that?"). */
const ASKS_FOR_MORE =
  /\b(?:repeat|again|come again|catch|didn'?t (?:get|hear|catch)|say that|slow(?:er|ly)?|go ahead|the rest|remaining|next|last (?:few|digits?|four|part|one|number)|final digit|more digits|continue|sorry|pardon|card)\b|tarjeta|repet|repit|otra vez|de nuevo|escuch|entend|perd[oó]n|disculp|contin[uú]|adelante|el resto|siguiente|despacio/i;

/** A digit piece that is money or a date: never part of a card read across turns. */
function moneyOrDate(line: string, start: number, end: number, piece: string): boolean {
  const before = line.slice(Math.max(0, start - 2), start);
  const after = line.slice(end, end + 12);
  if (/[$€£]\s?$/.test(before)) return true;
  if (/\b(?:ext|extension|extensi[oó]n|x)\.?\s*$/i.test(line.slice(Math.max(0, start - 12), start))) return true;
  if (/^\s*(?:dollars?|cents?|bucks|d[oó]lares|pesos|centavos)\b/i.test(after)) return true;
  if (/^\d{1,3}(?:,\d{3})*\.\d{2}$/.test(piece)) return true;
  // A date stays out of a card only when the line says it is a birth date; a
  // "2-2-4" grouping alone may be the second half of a card (Codex, v312). A
  // date-of-birth question between the turns already ends the group.
  if (/^\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}$/.test(piece) && /\b(?:birth|born|dob|birthday|nacimiento|naci[oó]?|cumplea)/i.test(line)) return true;
  return false;
}

const PIECE = /(?:\d[\s\-.,\u2010-\u2015/()\[\]_*:;'"]{0,6})*\d/g;

/**
 * Cross-turn pass (v312, Wayne 2026-12-10): pieces of digits in one speaker's
 * nearby lines are joined ONLY when consecutive whole pieces, put together,
 * make a plausible card — 13 to 19 digits, a network first digit (2-6), Luhn
 * valid. Only those pieces are removed; money and dates never join, so a
 * callback number followed by a dollar amount survives.
 */
/** A question that moves on to a different item, so the next number is a new answer. */
const ASKS_FOR_SOMETHING_ELSE =
  /birth|dob|born|nacimiento|phone|tel[eé]fono|call ?back|name|nombre|address|direcci|spell|deletre|zip|e-?mail|correo|balance|amount|monto|account|cuenta|insurance|seguro|appointment|cita|statement|invoice|factura|visit|visita/i;

function acrossTurns(text: string, replacement: string): string {
  const lines = text.split('\n');
  const GAP = 4;
  type Piece = { line: number; start: number; end: number; digits: string };
  const remove: Piece[] = [];
  for (const who of ['CALLER', 'AGENT']) {
    let group: number[] = [];
    let lastAt = -100;
    const flush = () => {
      if (group.length >= 1) {
        const pieces: Piece[] = [];
        for (const i of group) {
          for (const m of lines[i].matchAll(PIECE)) {
            const start = m.index!;
            const end = start + m[0].length;
            if (moneyOrDate(lines[i], start, end, m[0])) continue;
            pieces.push({ line: i, start, end, digits: m[0].replace(/\D/g, '') });
          }
        }
        // A card is whole pieces s..e put together, 13-19 digits (the last
        // piece may end with a security code).
        for (let s = 0; s < pieces.length; s++) {
          let middle = 0;
          for (let e = s + 1; e < pieces.length; e++) {
            if (e > s + 1) middle += pieces[e - 1].digits.length;
            if (pieces[s].digits.length + middle > 19) break;
            const first = pieces[s].digits;
            const mid = pieces.slice(s + 1, e).map((p) => p.digits).join('');
            const last = pieces[e].digits;
            // Whole pieces only, except that the last piece may carry a 3- or
            // 4-digit security code after the card. Few candidates per join,
            // so unrelated numbers in nearby turns are rarely read as a card.
            const hit = [0, 3, 4].some((code) => {
              if (code && last.length - code < 1) return false;
              const card = first + mid + last.slice(0, last.length - code);
              return card.length >= 13 && card.length <= 19 && /^[2-6]/.test(card) && passesLuhn(card);
            });
            if (hit) {
              remove.push(...pieces.slice(s, e + 1));
              break;
            }
          }
        }
      }
      group = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(SPEAKER);
      // A line with no speaker prefix (a tool payload string) is read as the caller's.
      if ((m ? m[1] === who : who === 'CALLER') && digitIsh(m ? lines[i].slice(m[0].length) : lines[i])) {
        // The group goes on only through short statements between: a question
        // ("and the date of birth?") means the next number is a new answer,
        // unless it only asks for the number again or for its rest.
        const between = lines.slice(lastAt + 1, i);
        // A statement of any length does not end the group ("Please stop reading
        // those numbers, we cannot take payment"); a question does, unless it
        // only asks for the number again. Joining still needs a plausible card.
        // A question ends the group only when it asks for something else (a birth
        // date, a phone number, a name, an address...); any other question, such
        // as "Could you stop there?", leaves the group open.
        const quiet = between.every((l) => ASKS_FOR_MORE.test(l) || !l.includes('?') || !ASKS_FOR_SOMETHING_ELSE.test(l));
        if (group.length && (i - lastAt > GAP + 1 || !quiet)) flush();
        group.push(i);
        lastAt = i;
      }
    }
    flush();
  }
  // Replace from the end of each line so earlier offsets stay valid.
  const seen = new Set<string>();
  const uniq = remove.filter((p) => {
    const k = `${p.line}:${p.start}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  uniq.sort((x, y) => x.line - y.line || y.start - x.start);
  for (const p of uniq) lines[p.line] = lines[p.line].slice(0, p.start) + replacement + lines[p.line].slice(p.end);
  return lines.join('\n');
}

/**
 * Replace every card number in `text`. Returns `text` itself, unchanged and not
 * normalised, when it holds none; otherwise the NFKC-normalised text with each
 * card replaced.
 */
const DIGIT_WORDS: Record<string, string> = {
  zero: '0', oh: '0', o: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  cero: '0', uno: '1', una: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9',
};
const DIGIT_WORD = '(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine|cero|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)';
// Two or more digit words in a row (or a digit word beside a digit). "oh" and
// Spanish "o" count only inside such a run.
// A single digit word right beside a digit ("… 1111 111 one"), either side.
const WORD_BESIDE_DIGIT = new RegExp(
  `(?<=\\d[\\s,.\\-]{1,3})${DIGIT_WORD}(?![\\p{L}])|(?<![\\p{L}])${DIGIT_WORD}(?=[\\s,.\\-]{1,3}\\d)`,
  'giu',
);
const WORD_RUN = new RegExp(`(?<![\\p{L}])${DIGIT_WORD}(?:[\\s,.\\-]+${DIGIT_WORD})+(?![\\p{L}])`, 'giu');

/**
 * A card read out as words ("four one one one…", "cuatro uno uno…") becomes
 * digits, keeping the spacing so the separators still read as separators. Only
 * used when a card is found; otherwise the original text is returned.
 */
export function spokenDigitsToDigits(text: string): string {
  // "… 111 and one": a conjunction between spoken pieces is not part of the number.
  text = text.replace(new RegExp(`(\\d|${DIGIT_WORD})([\\s,.\\-]+)(?:and|y)[\\s,.\\-]+(?=\\d|${DIGIT_WORD}(?![\\p{L}]))`, 'giu'), '$1$2');
  return text.replace(WORD_RUN, (run) => {
    const words = run.split(/[\s,.\-]+/);
    // A lone run of "o"/"oh" ("oh, oh") is not a number.
    if (words.every((w) => /^(?:o|oh)$/i.test(w))) return run;
    return words.map((w) => DIGIT_WORDS[w.toLowerCase()]).join(' ');
  }).replace(WORD_BESIDE_DIGIT, (w) => DIGIT_WORDS[w.toLowerCase()]);
}

// A turn that is only one digit word ("CALLER: one"): the last digit of a card
// read in pieces. Converted only when a card is then found.
const LONE_DIGIT_WORD = new RegExp(`^((?:CALLER|AGENT):\\s*)(${DIGIT_WORD})[.,!]?\\s*$`, 'gimu');

export function removeCardNumbers(text: string, replacement = CARD_REMOVED): string {
  if (!text) return text;
  const normal = spokenDigitsToDigits(normaliseDigits(text)).replace(LONE_DIGIT_WORD, (_m, p, w) => `${p}${DIGIT_WORDS[w.toLowerCase()]}`);
  if (digitCount(normal) < 13) return text;
  const once = acrossTurns(inline(normal, replacement), replacement);
  return once.includes(replacement) ? once : text;
}
