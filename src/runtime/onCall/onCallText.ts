/**
 * THE ON-CALL TEXTS, KEPT SHORT AND PLAIN (v327).
 *
 * Sunday 2026-12-13: Dr. Pabalan's phone rang but his texts never arrived.
 * Twilio reported all five texts to him as undelivered, error 30019 "content
 * size exceeds carrier limit", at 12 to 14 segments (745 to 933 characters).
 * His carrier (AT&T) delivered every text of 10 segments or fewer and refused
 * every text of 11 or more. The texts were that long because each carried
 * emoji (which forces UCS-2: 67 characters a segment instead of 153), a
 * 130-character "press any key" line, the escalation note and the details.
 *
 * So every on-call text is now built here:
 *   - GSM-7 only. In practice plain ASCII: no emoji, curly quotes, dashes or
 *     accents, and not even the GSM "extension" characters (they count 2).
 *   - One short line per fact.
 *   - A budget of TARGET_UNITS (600 units, 4 segments), under the 5-segment
 *     ceiling, and far under the 10-segment carrier limit. Free text (note,
 *     reason, symptoms) is cut to fit; the heading, ticket id, callback
 *     number, urgency and the taken link are never cut.
 */

import { OTHER_LANGUAGE, callerLanguageName } from "../../services/callerLanguage";

/** The segments a text may use at most. The carrier refused 11 and up. */
export const MAX_SEGMENTS = 5;
/** Hard cap: one segment under what the carrier refused. Nothing may exceed it. */
export const HARD_CAP_SEGMENTS = 10;
/** The length budget the builder trims free text to: 4 concatenated GSM-7 segments (4 x 153 = 612). */
export const TARGET_UNITS = 600;

const GSM_BASIC =
  "@\u00a3$\u00a5\u00e8\u00e9\u00f9\u00ec\u00f2\u00c7\n\u00d8\u00f8\r\u00c5\u00e5\u0394_\u03a6\u0393\u039b\u03a9\u03a0\u03a8\u03a3\u0398\u039e \u00c6\u00e6\u00df\u00c9 !\"#\u00a4%&'()*+,-./0123456789:;<=>?\u00a1ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00c4\u00d6\u00d1\u00dc\u00a7\u00bfabcdefghijklmnopqrstuvwxyz\u00e4\u00f6\u00f1\u00fc\u00e0";
const GSM_EXTENSION = "^{}\\[~]|\u20ac\f";
const BASIC = new Set(GSM_BASIC);
const EXT = new Set(GSM_EXTENSION);

/** The plain-ASCII characters the builder allows through. */
const SAFE = /[A-Za-z0-9 \n!"#%&'()*+,\-./:;<=>?@_$]/;

const SWAPS: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201A": "'",
  "\u201C": '"',
  "\u201D": '"',
  "\u201E": '"',
  "\u2013": "-",
  "\u2014": "-",
  "\u2212": "-",
  "\u2026": "...",
  "\u00A0": " ",
  "\u2007": " ",
  "\u2009": " ",
  "\u202F": " ",
  "\u200B": "",
  "\u2022": "-",
  "|": "/",
  "[": "(",
  "]": ")",
  "{": "(",
  "}": ")",
  "\\": "/",
  "~": "-",
  "^": "",
  "\u20AC": "EUR",
  "\t": " ",
  "\r": "",
};

/**
 * The text as plain ASCII: swaps the usual look-alikes (curly quotes, dashes,
 * the narrow no-break space ICU puts before AM/PM), strips accents, and drops
 * anything else (emoji included). Whitespace runs collapse; newlines stay.
 */
export function toGsm7(input: string): string {
  let out = "";
  for (const ch of input.normalize("NFC")) {
    if (SWAPS[ch] !== undefined) {
      out += SWAPS[ch];
      continue;
    }
    if (SAFE.test(ch)) {
      out += ch;
      continue;
    }
    const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    for (const b of base) if (SAFE.test(b)) out += b;
  }
  return out
    .split("\n")
    .map((l) => l.replace(/ {2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when every character is in the GSM 03.38 alphabet (basic or extension). */
export function isGsm7(text: string): boolean {
  for (const ch of text) if (!BASIC.has(ch) && !EXT.has(ch)) return false;
  return true;
}

/** GSM-7 length in septets: extension characters count 2. Null when the text needs UCS-2. */
export function gsmUnits(text: string): number | null {
  let n = 0;
  for (const ch of text) {
    if (BASIC.has(ch)) n += 1;
    else if (EXT.has(ch)) n += 2;
    else return null;
  }
  return n;
}

/**
 * How many SMS segments a text bills as, the way Twilio counts: GSM-7 is 160
 * in one segment and 153 each when concatenated; anything else is UCS-2, 70 and
 * 67 UTF-16 units.
 */
export function smsSegments(text: string): number {
  if (!text) return 0;
  const units = gsmUnits(text);
  if (units !== null) return units <= 160 ? 1 : Math.ceil(units / 153);
  const u = text.length; // UTF-16 code units, which is what UCS-2 counts
  return u <= 70 ? 1 : Math.ceil(u / 67);
}

/** Cut to at most n characters, ending in "..." when cut. */
export function clip(text: string, n: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  if (n <= 3) return t.slice(0, n);
  return t.slice(0, n - 3).trimEnd() + "...";
}

export type OnCallTextKind = "transfer" | "callback" | "routed";

export interface OnCallTextInput {
  kind?: OnCallTextKind;
  /** The time line, in the practice's zone (urgentAlertTime). */
  time: string;
  /** The ticket id, when the call already holds one. */
  ticketNumber?: string;
  /** The number the caller rang from. */
  callerNumber?: string;
  /** Where "routed" went. */
  routedTo?: string;
  /** Why this text is coming: escalation, reminder, test mode, post-op check. */
  note?: string;
  /** The one-tap "Taken" link. Never cut. */
  link?: string | null;
  /** The one-tap "Call patient" link (patientCallback.ts). Never cut. */
  callLink?: string | null;
  details?: {
    callerType?: string;
    callerName?: string;
    patientFirstName?: string;
    patientLastName?: string;
    patientDob?: string;
    callbackNumber?: string;
    reason?: string;
    symptomsSummary?: string;
    providerInfo?: string;
    callerLanguage?: string;
  };
}

const HEADING: Record<OnCallTextKind, string> = {
  transfer: "URGENT - INCOMING TRANSFER",
  callback: "URGENT - CALL THIS PATIENT BACK",
  routed: "URGENT - ROUTED TO OFFICE",
};
const CLOSING: Record<OnCallTextKind, string> = {
  transfer: "Connecting the patient to you now.",
  callback: "Nobody is being connected. Call the patient back now.",
  routed: "Not your phone. No action unless unanswered.",
};

interface Caps {
  note: number;
  reason: number;
  symptoms: number;
  provider: number;
}
/** Longest each free-text line may be before the budget trims further. */
const CAPS: Caps = { note: 240, reason: 110, symptoms: 110, provider: 60 };

function lines(i: OnCallTextInput, caps: Caps): string[] {
  const kind = i.kind ?? "transfer";
  const d = i.details;
  const out: string[] = [];
  out.push(`${HEADING[kind]} ${toGsm7(i.time)}`.trim());
  if (i.ticketNumber) out.push(`Ticket: ${toGsm7(i.ticketNumber)}`);
  const callback = toGsm7(d?.callbackNumber ?? "");
  const from = toGsm7(i.callerNumber ?? "");
  if (callback) out.push(`Callback: ${callback}`);
  if (from && from !== callback) out.push(`From: ${from}`);
  if (!callback && !from) out.push("Callback: unknown");
  const language = callerLanguageName(d?.callerLanguage);
  if (language) out.push(language === OTHER_LANGUAGE ? "Caller does not speak ENGLISH" : `Caller speaks ${toGsm7(language.toUpperCase())}`);
  if (i.note) out.push(clip(toGsm7(i.note), caps.note));
  if (d) {
    if (d.callerType === "healthcare_provider" && d.providerInfo) {
      out.push(`Provider call: ${clip(toGsm7(d.providerInfo), caps.provider)}`);
    } else if (d.callerType === "patient_urgent") {
      out.push("Urgent patient");
    }
    const name = toGsm7([d.patientFirstName, d.patientLastName].filter(Boolean).join(" "));
    if (name) out.push(`Patient: ${name}`);
    if (d.patientDob) out.push(`DOB: ${toGsm7(d.patientDob)}`);
    if (d.reason) out.push(`Reason: ${clip(toGsm7(d.reason), caps.reason)}`);
    if (d.symptomsSummary) out.push(`Symptoms: ${clip(toGsm7(d.symptomsSummary), caps.symptoms)}`);
  }
  out.push(
    kind === "routed"
      ? `Ringing ${clip(toGsm7(i.routedTo || "the office queue"), 30)}. ${CLOSING.routed}`
      : CLOSING[kind],
  );
  if (i.link) out.push(`Taken? Tap: ${i.link}`);
  if (i.callLink) out.push(`Call patient from clinic line? Tap: ${i.callLink}`);
  return out;
}

/**
 * The on-call text: GSM-7, one line per fact, at most TARGET_UNITS long. When
 * the facts do not fit, the free-text lines are cut harder (reason and symptoms
 * first, then the note) until they do; the mandatory lines are never cut.
 */
export function buildOnCallSms(input: OnCallTextInput): string {
  let body = lines(input, CAPS).join("\n");
  const steps: Caps[] = [
    { note: 110, reason: 80, symptoms: 80, provider: 40 },
    { note: 80, reason: 50, symptoms: 50, provider: 30 },
    { note: 50, reason: 30, symptoms: 30, provider: 20 },
    { note: 30, reason: 15, symptoms: 15, provider: 10 },
  ];
  for (const caps of steps) {
    if ((gsmUnits(body) ?? Infinity) <= TARGET_UNITS) break;
    body = lines(input, caps).join("\n");
  }
  return body;
}

/**
 * The one short text sent when the first one comes back undelivered or failed:
 * what to do, the ticket id, the callback number and the link. It fits one or
 * two segments, so the same carrier limit cannot refuse it.
 */
export function buildFallbackSms(input: {
  ticketNumber?: string;
  callbackNumber?: string;
  link?: string | null;
  callLink?: string | null;
}): string {
  const out = ["URGENT - PATIENT NEEDS A CALL BACK. Our first text may not have reached you."];
  if (input.ticketNumber) out.push(`Ticket: ${toGsm7(input.ticketNumber)}`);
  const cb = toGsm7(input.callbackNumber ?? "");
  out.push(cb ? `Callback: ${cb}` : "Callback: see the ticket");
  if (input.link) out.push(`Taken? Tap: ${input.link}`);
  if (input.callLink) out.push(`Call patient from clinic line? Tap: ${input.callLink}`);
  return out.join("\n");
}
