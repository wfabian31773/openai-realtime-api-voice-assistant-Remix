/**
 * THE CALLBACK NUMBER THE CALLER GAVE, AND WHETHER IT WAS READ BACK — v313.
 *
 * VA-95600 (tech) and VA-95912 (optical), 2026-12-09, v303: both tickets
 * carry the caller-ID number, though the caller gave another. On VA-95600 the
 * agent filed without confirming any number, then read the caller-ID number
 * out with the ticket number, and the caller's "I have a different callback
 * number" came after filing. On VA-95912 the caller gave their number in
 * answer to "¿Me puede dar su número de teléfono?", and the agent filed the
 * caller ID while saying "le confirmo que la devolución de llamada es al …",
 * with no answer from the caller. In the 30 days to 2026-12-10, 203 filings
 * had a caller line with a 10-digit number other than the caller ID while the
 * ticket kept the caller ID (an upper bound: fax and pharmacy numbers are in
 * it); the daily review read 7, 6 and 2 of them on Dec 7-9.
 *
 * THE SAME DEVICE AS `spokenDob.ts` and `spokenRecordsDelivery.ts`: the bridge
 * posts the call's whole record on every caller turn and this reads it again.
 * Two things are read, and only inside a window a question or the caller's
 * own words opened:
 *
 *  1. A NUMBER THE CALLER STATED as theirs to be reached at: ten digits (or
 *     eleven with a leading 1) in a caller turn that answers an agent line
 *     asking for a phone or callback number, or that says so itself ("call me
 *     at", "my cell is", "a different number", "mi número es"). A turn or a
 *     question about a fax, a pharmacy, an office or a doctor is never read:
 *     those numbers are not the caller's. The latest stated number wins, so a
 *     correction replaces it.
 *  2. A NUMBER READ BACK AND CONFIRMED: an agent line that says the whole
 *     number, or "ending in" its last four, followed by a caller turn that
 *     says yes and nothing that takes it back ("no", "wrong", "actually",
 *     "different"). A read-back the caller never answered confirms nothing.
 *
 * The filing tools read this through `callbackConfirm.ts`, which asks the
 * model to read a number back before it files and prefers the stated number
 * over the caller ID. A record exists for every runtime call with a
 * transcript; a call with none (the old core, a unit test) is not gated.
 *
 * PHI: the store holds digits for 30 minutes per call, like the date of
 * birth; nothing here logs a value.
 */
import { isTwilioCallSid } from './callSid';

export interface HeardCallback {
  /** The latest number the caller stated as theirs, 10 digits. */
  stated?: string;
  /** Numbers read back and confirmed: 10 digits, or `tail:dddd` for "ending in dddd". */
  confirmed: string[];
  /**
   * Numbers read back and REJECTED with no replacement ("no, that's my old
   * number"): same encoding as `confirmed` (Codex P1 on #577).
   */
  rejected?: string[];
}

const WORD_DIGITS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  cero: '0', uno: '1', una: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9',
};

function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\[interrupted\]/g, ' ')
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|cero|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b/g, (w) => WORD_DIGITS[w])
    .replace(/\s+/g, ' ')
    .trim();
}

/** Every phone-shaped run in a text, as 10 digits. Separators: spaces, dots, dashes, parentheses, commas. */
export function phoneNumbersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\+?\d[\d\s().,-]*\d/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length === 10) out.push(digits);
    else if (digits.length === 11 && digits[0] === '1') out.push(digits.slice(1));
  }
  return out;
}

/** Numbers that are not the caller's own: never read as a stated callback. */
const NOT_THE_CALLERS = /\b(fax|faxes|pharmacy|farmacia|walgreens|cvs|rite aid|office|oficina|doctor'?s?|clinic|clinica|hospital|insurance|seguro|member|policy|account|record number|mrn|chart|npi|confirmation|reference|order|tracking|claim|case|ticket|referencia|confirmacion|orden|authorization|auth|code|codigo|(?<!caller )id|pin|serial|prescription|rx)\b/;
/** An agent line asking how to reach the caller. */
// Callback-specific (Codex P2 on #577): a bare "number" ("your confirmation
// number") is not an ask for the caller's phone.
const ASKS_FOR_A_NUMBER = /\b(phone|callback|call back|call you|reach you|best number|contact number|cell number|number (?:to|where) (?:we can )?(?:reach|call)|telefono|celular|numero de (?:telefono|contacto|celular)|devolucion de llamada|comunicarnos|llamarle)\b/;
/** The caller saying the number in the turn is theirs. */
const CALLER_SAYS_ITS_THEIRS = /\b(call me|reach me|text me|my (cell|cellphone|phone|number|mobile|home number|work number)|call ?back|different number|other number|another number|better number|best number|new number|mi (numero|telefono|celular)|llam\w*|marqu\w*|comuniquese)\b/;
/** An agent line that is reading back the CALLER's callback number. */
const READ_BACK_CUE = /\b(reach you|call you|callback|call back|best number|your (phone|number|cell|callback)|confirm|correct|is that right|devolucion|comunicarnos|comunicarse|su (numero|telefono|celular)|llamarle|contactarle|confirmo|confirmar|mejor numero|correcto)\b/;
const YES = /\b(yes|yeah|yep|yup|correct|right|that'?s it|that'?s me|sure|uh huh|mm hmm|si|correcto|exacto|eso es|asi es|claro|perfecto|ok|okay)\b/;
const TAKES_IT_BACK = /\b(no|nope|not|wrong|incorrect|different|actually|other|wait|instead|old|outdated|mal|equivocado|equivocada|incorrecta|viejo|anterior)\b/;
const ENDING_IN = /\b(?:ending in|ends in|ending with|last four|termina en|que termina en|terminado en)\b[^0-9]{0,12}((?:\d[\s,.-]*){4})/;

/**
 * THE READ-BACK IS THE SENTENCE THAT HOLDS THE NUMBER (v332).
 *
 * Observatory `surgery:question_repetition` (2026-12-12): "…the Pasadena
 * office is where you've been seen before. Is 626-… the best number for them
 * to reach you at?" answered "Yes" was not read as a confirmation, because
 * "office" sat in an EARLIER sentence of the same turn; the gate then asked
 * the caller to confirm the same number again (43 of 590 gated calls in 14
 * days asked again after a yes).
 *
 * A turn the whole-turn test skips is read again from the last sentence that
 * holds the number: that sentence and at most one after it (the question the
 * caller answers) are the read-back. It must carry a callback cue and must
 * name nobody else's number. Affirmative only: a turn the whole-turn test
 * already reads is read exactly as before. Only the numbers in that window
 * are read back: "Our office number is …. Is … the best number to reach
 * you?" confirms the second number, never the office's. (A bare "Did I get
 * that right?" is not a cue: the same words read back fax numbers.)
 */
/** A cue that the number is the CALLER's own (not a bare "correct?"). */
const CALLERS_OWN_NUMBER_CUE = /\b(reach you|call you|your (phone|number|cell|callback)|su (numero|telefono|celular)|llamarle|contactarle|comunicarnos con usted)\b/;
/** "Is that the best number for them to call you back?" */
const VALIDATES_THE_NUMBER = /\b(?:that|this|it|the one|that one|the 1|that 1)\b.{0,20}\b(?:best|right|correct|good)\b.{0,12}\b(?:number|one|1)\b|\b(?:is|es) (?:that|this|ese) (?:the )?(?:best|right|correct|mejor) (?:number|numero)\b/;
/** "Is 626-… the best number to reach you?" / "Is the best number to reach you still …?" */
// fold() has turned "one" into "1" by now.
const ASKS_IF_THE_NUMBER_IS_RIGHT = /\b(?:best|right|correct|good)\b.{0,20}\b(?:number|one|1)\b.{0,40}\?\s*$|\bbest (?:number|one|1)\b.{0,30}\bstill\b.{0,60}\?\s*$|^(?:can|may|could|should|shall) (?:i|we|they|the team|someone) (?:reach|call) you(?: back)? at (?:the |this |that )?(?:number )?(?:ending(?: in)? )?[\d\s,.-]+\?$/;
/** "Is that still good?" after the read-back. */
const STILL_RIGHT = /^(?:and )?(?:is )?(?:that|this|it) (?:still )?(?:right|correct|good|ok|okay|the one|the 1)(?: for you)?[?.!]?$|^(?:is that|does that) (?:still )?(?:work|sound right)(?: for you)?[?.!]?$|^(?:es|sigue siendo) (?:correcto|ese)[?.!]?$/;

function sentenceReadBack(text: string): string[] | null {
  const sentences = text.split(/(?<=[.?!])\s+/).filter(Boolean);
  let last = -1;
  for (let k = 0; k < sentences.length; k += 1) {
    const full = phoneNumbersIn(sentences[k]);
    const tail = ENDING_IN.exec(sentences[k])?.[1]?.replace(/\D/g, '');
    if (full.length || (tail && tail.length === 4)) last = k;
  }
  if (last < 0 || sentences.length - last > 2) return null;
  const window = sentences.slice(last).join(' ')
    .replace(/\b(?:for|on|about|regarding) (?:this|your|the) (?:ticket|request|case|order|claim)\b/g, ' ');
  // Earlier sentences are dropped, so whose number it is must be said in the
  // window itself ("…the pharmacy number. Is … correct?" is not ours; Codex
  // P1 on #609), and the question the caller answered, the turn's last
  // sentence, must be about the callback (Codex P2 on #609).
  if (NOT_THE_CALLERS.test(window) || !CALLERS_OWN_NUMBER_CUE.test(window)) return null;
  // A separate question must ask whether THE NUMBER is right ("Is that the
  // best number…?"), not something else that mentions calling (Codex P2 on #609).
  const asked = sentences[sentences.length - 1];
  // The question answered must ask whether the number is right, in its own
  // sentence or in the number's ("Is 626-… the best number to reach you?"),
  // never something else said in the same breath ("Before we call you at
  // 626-…, do you need an interpreter?"; Codex rounds 3-8 on #609).
  if (!STILL_RIGHT.test(asked) && !VALIDATES_THE_NUMBER.test(asked) && !ASKS_IF_THE_NUMBER_IS_RIGHT.test(asked)) return null;
  // ...and be that question from its first word, with no other question
  // hung on it ("If 626-… is the best number, do you need an interpreter?";
  // Codex round 10 on #609).
  if (!/^(?:and |so |just to confirm,? |to confirm,? )?(?:is|can|may|could|should|shall|es|does)\b/.test(asked) || /(?:,\s*|\b(?:and|but|or)\s+)(?:and |but |so )?(?:do|does|are|can|could|would|will|should|did|have|is|was)\b/.test(asked)
    // A negated read-back ("…no longer the best number…?") is never a yes to the number (Codex round 12 on #609).
    || /\b(?:no longer|not|isn'?t|aren'?t|wasn'?t|never|anymore|old|previous|former|outdated|ya no|no es)\b/.test(sentences.slice(last).join(' '))
    // A request for a number is not a read-back of one (Codex round 14 on #609).
    || /\b(?:give|tell|share|provide|send) (?:me|us)\b|\b(?:can|may|could) (?:i|we) (?:get|have|grab|take)\b|\bwhat(?:'s| is)\b/.test(asked)) return null;
  // One number only, offered as no choice: "…at 626-… or 626-…?" or "…or the
  // number ending 7751?" answered "yes" chose neither (Codex P1 on #609, rounds 5-6).
  const full = phoneNumbersIn(sentences[last]);
  const suffixes = sentences[last].match(new RegExp(ENDING_IN.source, 'g')) ?? [];
  if (full.length > 1 || suffixes.length > 1 || (full.length && suffixes.length) || /\b(?:or|o)\b/.test(sentences.slice(last).join(' '))) return null;
  if (full.length) return full;
  const tail = ENDING_IN.exec(sentences[last])?.[1]?.replace(/\D/g, '');
  return tail && tail.length === 4 ? [`tail:${tail}`] : null;
}

type Line = { role: 'agent' | 'caller'; text: string };

function parse(lines: readonly string[]): Line[] {
  const out: Line[] = [];
  for (const line of lines) {
    if (line.startsWith('AGENT:')) out.push({ role: 'agent', text: fold(line.slice('AGENT:'.length)) });
    else if (line.startsWith('CALLER:')) out.push({ role: 'caller', text: fold(line.slice('CALLER:'.length)) });
  }
  return out;
}

/**
 * Whether two entries can be the same number. An entry is 10 digits, `tail:dddd`
 * ("ending in dddd"), or, in `rejected` only, `tail:dddd~keep1,keep2`: every
 * number ending in dddd EXCEPT the replacement(s) the caller gave in the same
 * breath (Wayne, 2026-12-10: a rejected number is never kept, even when the
 * replacement shares the last four).
 */
function parseEntry(x: string): { full?: string; tail?: string; keep: string[] } {
  if (!x.startsWith('tail:')) return { full: x, keep: [] };
  const [tail, keep] = x.slice(5).split('~');
  return { tail, keep: keep ? keep.split(',') : [] };
}
function sameNumber(a: string, b: string): boolean {
  if (a === b) return true;
  const pa = parseEntry(a);
  const pb = parseEntry(b);
  if (pa.full && pb.full) return false;
  if (pa.tail && pb.tail) return pa.tail === pb.tail;
  const full = (pa.full ?? pb.full)!;
  const t = pa.tail ? pa : pb;
  return full.slice(-4) === t.tail && !t.keep.includes(full);
}

function dropMatching(list: string[], n: string): void {
  for (let k = list.length - 1; k >= 0; k -= 1) if (sameNumber(list[k], n)) list.splice(k, 1);
}

/** `tail:dddd~keep…`: the suffix rejected, except the replacement(s) that share it. */
function rejectAllBut(tailEntry: string, replacing: readonly string[]): string {
  const keep = replacing.filter((r) => r.endsWith(tailEntry.slice(5)));
  return `${tailEntry}~${keep.join(',')}`;
}

/** What the record says. Pure; exported for tests and the replay. */
export function readCallback(lines: readonly string[]): HeardCallback {
  const turns = parse(lines);
  let stated: string | undefined;
  const confirmed: string[] = [];
  const rejected: string[] = [];
  let lastAgent: string | undefined;
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    if (turn.role === 'agent') {
      lastAgent = turn.text;
      // A read-back, answered by the caller's next turn.
      const full = phoneNumbersIn(turn.text);
      const tail = ENDING_IN.exec(turn.text)?.[1]?.replace(/\D/g, '');
      if (!full.length && !(tail && tail.length === 4)) continue;
      // Only a read-back OF THE CALLBACK confirms one: "our office number is
      // …" answered "okay" confirms nothing (Codex P2 on #577).
      // "…to reach you for this ticket?" is still a read-back of the callback
      // (Codex P1 on #577, e008c5fc): what the call is about is not whose number it is.
      const cueText = turn.text.replace(/\b(?:for|on|about|regarding) (?:this|your|the) (?:ticket|request|case|order|claim)\b/g, ' ');
      const wholeTurn = READ_BACK_CUE.test(cueText) && !NOT_THE_CALLERS.test(cueText);
      const inSentence = wholeTurn ? null : sentenceReadBack(turn.text);
      if (!wholeTurn && !inSentence) continue;
      const readBack = inSentence ?? (full.length ? full : tail && tail.length === 4 ? [`tail:${tail}`] : []);
      const answer = turns.slice(i + 1).find((t) => t.role === 'caller' || t.role === 'agent');
      if (!answer || answer.role !== 'caller') continue;
      // A "no" rejects the read-back number even when the reply gives another,
      // and even when that other is not one we would file ("no, call my
      // office at …"; Codex P1 on #577).
      // A suffix the caller's own replacement shares is not rejected with the
      // read-back ("No, call me at …1234"; Codex P2 on #577, fa36bef8).
      const replacing = phoneNumbersIn(answer.text);
      const sharedSuffix = (n: string) => n.startsWith('tail:') && replacing.some((r) => r.endsWith(n.slice(5)));
      if (TAKES_IT_BACK.test(answer.text)) {
        // Every confirmation of that number goes, full or suffix (Codex P1 on #577).
        for (const n of readBack) {
          if (sharedSuffix(n)) {
            // The replacement shares the suffix: every OTHER number ending in
            // it is rejected, and an earlier confirmation of the old one goes
            // (Wayne's ruling 2026-12-10 on the Codex P1/P2, #577).
            dropMatching(confirmed, n);
            rejected.push(rejectAllBut(n, replacing));
            continue;
          }
          rejected.push(n);
          dropMatching(confirmed, n);
        }
        // "No, 212-555-6789": the number given with the no is the caller's
        // replacement, unless it is plainly someone else's (Codex P2 on #577, e008c5fc).
        if (replacing.length && !NOT_THE_CALLERS.test(answer.text)) {
          stated = replacing[replacing.length - 1];
          for (let k = confirmed.length - 1; k >= 0; k -= 1) if (confirmed[k] !== stated) confirmed.splice(k, 1);
        }
        continue;
      }
      // An answer that itself gives a number is a correction, not a yes: the
      // read-back number is corrected away, like a "no" (Codex P2 on #577, ee14174f).
      if (phoneNumbersIn(answer.text).length) {
        const given = phoneNumbersIn(answer.text);
        for (const n of readBack) {
          if (given.includes(n)) continue;
          if (sharedSuffix(n)) {
            // Same ruling: the read-back's other numbers on that suffix are rejected.
            rejected.push(rejectAllBut(n, given));
            continue;
          }
          rejected.push(n);
          dropMatching(confirmed, n);
        }
        // The number given in answer to a read-back of the callback is the
        // caller's replacement (Codex P2 on #577, 76b707cd), unless it is
        // plainly someone else's.
        if (!NOT_THE_CALLERS.test(answer.text)) {
          stated = given[given.length - 1];
          for (let k = confirmed.length - 1; k >= 0; k -= 1) if (confirmed[k] !== stated) confirmed.splice(k, 1);
        }
        continue;
      }
      if (!YES.test(answer.text)) continue;
      for (const n of readBack) {
        confirmed.push(n);
        // A yes to "ending in dddd" after a same-suffix replacement is a yes
        // to the replacement: the old number stays rejected (Wayne, 2026-12-10).
        for (let k = rejected.length - 1; k >= 0; k -= 1) {
          // A last-four yes never clears a full-number rejection or a same-suffix
          // one (Codex P1 on #577, 19b25d0b; Wayne's ruling 2026-12-10).
          if (n.startsWith('tail:') && (rejected[k].includes('~') || !rejected[k].startsWith('tail:'))) continue;
          if (!sameNumber(rejected[k], n)) continue;
          // A full yes to a number on a rejected suffix exempts only that number:
          // the suffix rejection stays for every other number (Codex P1 on #577, 8c756b85).
          if (!n.startsWith('tail:') && rejected[k].startsWith('tail:')) {
            const [tail, keep] = rejected[k].split('~');
            rejected[k] = `${tail}~${[...(keep ? keep.split(',') : []), n].join(',')}`;
            continue;
          }
          rejected.splice(k, 1);
        }
      }
      continue;
    }
    if (NOT_THE_CALLERS.test(turn.text)) continue;
    const numbers = phoneNumbersIn(turn.text);
    if (!numbers.length) continue;
    const asked = lastAgent !== undefined && ASKS_FOR_A_NUMBER.test(lastAgent) && !NOT_THE_CALLERS.test(lastAgent);
    if (asked || CALLER_SAYS_ITS_THEIRS.test(turn.text)) {
      stated = numbers[numbers.length - 1];
      // A replacement that shares a plain rejected suffix narrows that rejection
      // to everything BUT the replacement, so a later last-four yes to it never
      // revives the original (Codex P2 on #577, 8be0a3aa).
      for (let k = 0; k < rejected.length; k += 1) {
        if (rejected[k].startsWith('tail:') && !rejected[k].includes('~') && stated.endsWith(rejected[k].slice(5))) {
          rejected[k] = `${rejected[k]}~${stated}`;
        }
      }
      // A new number replaces what was confirmed before it: a yes to the old
      // number is not a yes after the correction (Codex P1 on #577).
      const keep = stated;
      for (let k = confirmed.length - 1; k >= 0; k -= 1) {
        const c = confirmed[k];
        // A suffix confirmation is dropped too: the new number may share the
        // old one's last four (Codex P2 on #577).
        if (c !== keep) confirmed.splice(k, 1);
      }
    }
  }
  return { ...(stated ? { stated } : {}), confirmed, ...(rejected.length ? { rejected } : {}) };
}

/** Whether a number was read back and the caller said it is not theirs, giving no other. */
export function wasRejected(heard: HeardCallback, digits: string): boolean {
  const n = digits.replace(/\D/g, '').slice(-10);
  if (n.length !== 10) return false;
  return (heard.rejected ?? []).some((c) => sameNumber(c, n));
}

/** Whether a number was read back and confirmed on the call. */
export function wasConfirmed(heard: HeardCallback, digits: string): boolean {
  const n = digits.replace(/\D/g, '').slice(-10);
  if (n.length !== 10) return false;
  return heard.confirmed.some((c) => c === n || (c.startsWith('tail:') && c.slice(5) === n.slice(-4)));
}

interface Entry {
  heard: HeardCallback;
  at: number;
}

const heardByCall = new Map<string, Entry>();
const TTL_MS = 30 * 60_000;
const MAX_ENTRIES = 5_000;

function sweep(now: number): void {
  for (const [k, v] of heardByCall) {
    if (now - v.at > TTL_MS) heardByCall.delete(k);
  }
  if (heardByCall.size > MAX_ENTRIES) {
    let excess = heardByCall.size - MAX_ENTRIES;
    for (const k of heardByCall.keys()) {
      heardByCall.delete(k);
      if (--excess <= 0) break;
    }
  }
}

/**
 * The bridge, posting the whole record on every caller turn. Recomputed every
 * time, so a correction lands. Stored even when nothing was read: an entry is
 * how the filing tools know this call's transcript is being read at all.
 */
export function noteSpokenCallback(callSid: string | undefined, lines: readonly string[]): void {
  if (!isTwilioCallSid(callSid)) return;
  const now = Date.now();
  sweep(now);
  heardByCall.delete(callSid);
  heardByCall.set(callSid, { heard: readCallback(lines), at: now });
}

/** What this call's record says about the callback number, or undefined when it is not read. */
export function spokenCallbackFor(callSid: string | undefined): HeardCallback | undefined {
  if (!isTwilioCallSid(callSid)) return undefined;
  const entry = heardByCall.get(callSid);
  if (!entry || Date.now() - entry.at > TTL_MS) return undefined;
  return { ...entry.heard, confirmed: [...entry.heard.confirmed], ...(entry.heard.rejected ? { rejected: [...entry.heard.rejected] } : {}) };
}

/** Tests only. */
export function resetSpokenCallbacks(): void {
  heardByCall.clear();
}
