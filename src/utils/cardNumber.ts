/**
 * A payment card number: 13 to 19 digits, optional spaces or dashes, passing
 * the Luhn check. The Billing line never takes one (Wayne, 2026-12-09), and
 * none is ever stored — not on a ticket, not in a tool payload (v305).
 */
const CANDIDATE = /\b(?:\d[ \t\u00a0\u2007\u202f\-\u2010-\u2015.]{0,3}){12,}\d\b/g;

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

/**
 * The whole run, or a 13-19 digit run at either end of it: a card read out
 * with the security code after it (or before) is one candidate whose total
 * fails Luhn, but the card inside it does not (Codex, PR #570).
 */
function containsACard(digits: string): boolean {
  if (digits.length <= 19 && passesLuhn(digits)) return true;
  // Any 13-19 digit window: a card can sit after a callback number in one run.
  for (let len = 13; len <= Math.min(19, digits.length); len++) {
    for (let at = 0; at + len <= digits.length; at++) {
      if (passesLuhn(digits.slice(at, at + len))) return true;
    }
  }
  return false;
}

/** Replace every Luhn-valid 13-19 digit run with `replacement`. */
export function removeCardNumbers(text: string, replacement = '[card number removed]'): string {
  return text.replace(CANDIDATE, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 13 && containsACard(digits) ? replacement : m;
  });
}
