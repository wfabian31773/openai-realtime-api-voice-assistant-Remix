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
 *   - a card read with its security code or after a callback number in one run.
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
const CANDIDATE = /(?<![\d])(?:\d[\s\-.,\u2010-\u2015/]{0,6}){12,}\d(?!\d)/g;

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
  /\b(?:repeat|again|come again|catch|didn'?t (?:get|hear|catch)|say that|slow(?:er|ly)?|go ahead|the rest|remaining|next|last (?:few|digits|four)|more digits|continue|sorry|pardon)\b|repet|repit|otra vez|de nuevo|escuch|entend|perd[oó]n|disculp|contin[uú]|adelante|el resto|siguiente|despacio/i;

function acrossTurns(text: string, replacement: string): string {
  const lines = text.split('\n');
  if (lines.length < 2) return text;
  const GAP = 4;
  for (const who of ['CALLER', 'AGENT']) {
    let group: number[] = [];
    let lastAt = -100;
    const flush = () => {
      if (group.length >= 2) {
        const digits = group.map((i) => lines[i].replace(/\D/g, '')).join('');
        if (containsACard(digits)) {
          for (const i of group) {
            lines[i] = lines[i].replace(/(?:\d[\s\-.,\u2010-\u2015/]{0,6})*\d/g, replacement);
          }
        }
      }
      group = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(SPEAKER);
      if (m && m[1] === who && digitIsh(lines[i].slice(m[0].length))) {
        // The group goes on only through short statements between: a question
        // ("and the date of birth?") means the next number is a new answer.
        const between = lines.slice(lastAt + 1, i);
        const quiet = between.every((l) => {
          const words = l.split(/\s+/).length;
          return ASKS_FOR_MORE.test(l) ? words <= 30 : words <= 11 && !l.includes('?');
        });
        if (group.length && (i - lastAt > GAP + 1 || !quiet)) flush();
        group.push(i);
        lastAt = i;
      }
    }
    flush();
  }
  return lines.join('\n');
}

/**
 * Replace every card number in `text`. Returns `text` itself, unchanged and not
 * normalised, when it holds none; otherwise the NFKC-normalised text with each
 * card replaced.
 */
export function removeCardNumbers(text: string, replacement = CARD_REMOVED): string {
  if (!text) return text;
  const normal = normaliseDigits(text);
  if (digitCount(normal) < 13) return text;
  const once = acrossTurns(inline(normal, replacement), replacement);
  return once.includes(replacement) ? once : text;
}
