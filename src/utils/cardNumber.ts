/**
 * A payment card number: 13 to 19 digits, optional spaces or dashes, passing
 * the Luhn check. The Billing line never takes one (Wayne, 2026-12-09), and
 * none is ever stored — not on a ticket, not in a tool payload (v305).
 */
const CANDIDATE = /\b(?:\d[ -]*){12,18}\d\b/g;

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

/** Replace every Luhn-valid 13-19 digit run with `replacement`. */
export function removeCardNumbers(text: string, replacement = '[card number removed]'): string {
  return text.replace(CANDIDATE, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 && passesLuhn(digits) ? replacement : m;
  });
}
