/**
 * v305: the guards every queue line's filing tool runs, in the order the tech,
 * optical, surgery and records tools run them, for the two lines built on that
 * same pattern after them (Billing and Research).
 *
 * Wayne, 2026-12-09: "I dont want a brand new agent, it should come out of the
 * box with all the adjustments we already made, just with a different prompt."
 * So nothing here is new behaviour: each function is the existing step, called
 * the existing way, so the new lines carry the same callback-number floor and
 * ceiling, the same date-of-birth chain (the chart, then anything the caller
 * said on the whole call, then the one shared ask, then no ticket — v303), and
 * the same per-call language the Spanish-to-OCS rule reads (v298).
 */
import { missing, refuseDob, dobRefusalCopy, type ToolResult } from './registry';
import { splitCallbackExtension } from '../utils/phone';
import { normalizeDobParts } from './dobParts';
import { verifiedDobFor } from './verifiedIdentity';
import { spokenDobAnywhereFor } from './spokenDob';
import { decideDobEscape, dobEscapeMarker, type DobStatus } from './dobEscape';
import { callLanguageFor } from '../services/callLanguage';

export interface CallbackOk {
  ok: true;
  base: string;
  extension?: string;
}

/** The tech tool's floor and ceiling on a callback number, word for word. */
export function checkCallback(raw: string): CallbackOk | { ok: false; result: ToolResult } {
  const { base, extension } = splitCallbackExtension(raw);
  const digits = base.replace(/\D/g, '');
  if (digits.length < 10) {
    return { ok: false, result: missing(['callback_number'], 'I only caught part of that number — can I get all ten digits?') };
  }
  if (digits.length > 11 || (digits.length === 11 && digits[0] !== '1')) {
    return {
      ok: false,
      result: missing(
        ['callback_number'],
        "That's more digits than one phone number — can you give me just the callback number, without a second number?",
      ),
    };
  }
  return { ok: true, base, ...(extension ? { extension } : {}) };
}

export type DobParts = { month: string; day: string; year: string };

/**
 * The v303 date-of-birth chain. Returns the parts, a refusal to hand straight
 * back to the model, or (only when `filesWithoutDob` or `urgent`) no parts and
 * the status the ticket's staff note carries.
 */
export function resolveDob(opts: {
  callSid: string;
  first: string;
  last: string;
  dob: string;
  toolName: string;
  lane: string;
  filesWithoutDob: boolean;
  urgent: boolean;
  /** Never ask for the date: a caller who may hang up (a side-effect report) files now. */
  noAsk?: boolean;
}): { parts: DobParts; status: null } | { parts: null; status: DobStatus } | { refusal: ToolResult } {
  const { callSid, first, last, dob, toolName, lane } = opts;
  let parts = normalizeDobParts(dob);
  if (!parts) {
    const known = verifiedDobFor(callSid, first, last);
    parts = known ? normalizeDobParts(known) : null;
    if (parts) console.info(`[${lane}] date of birth taken from the verified record for this call`);
  }
  if (!parts) {
    const heard = spokenDobAnywhereFor(callSid);
    parts = heard ? normalizeDobParts(heard) : null;
    if (parts) console.info(`[${lane}] date of birth taken from what the caller said on this call`);
  }
  if (parts) return { parts, status: null };
  const escape = decideDobEscape(callSid, toolName, dob);
  if ((escape.askAgain && !opts.noAsk) || (!opts.filesWithoutDob && !opts.urgent)) {
    const copy = dobRefusalCopy(dob);
    return { refusal: refuseDob(callSid, first, last, copy.message, copy.fix) };
  }
  const status = escape.askAgain ? ('unavailable' as const) : escape.status;
  console.info(dobEscapeMarker(toolName, status, callSid));
  return { parts: null, status };
}

/** 'es', 'es-MX', 'spanish'. */
function isSpanishTag(tag: string | undefined): boolean {
  const t = (tag ?? '').trim().toLowerCase();
  return t === 'es' || t.startsWith('es-') || t === 'spanish' || t === 'espanol' || t === 'español';
}

/**
 * Was this call spoken in Spanish? The bridge's record of the call (the same
 * one the OCS rule reads) or what the model passed. Billing staff mark it on
 * their own tickets ("Spanish Speaker: Yes"), so the line marks it the same way.
 */
export function spokeSpanish(callSid: string, stated?: string): boolean {
  return isSpanishTag(callLanguageFor(callSid)) || isSpanishTag(stated);
}

export const SPANISH_SPEAKER_LINE = 'Spanish Speaker: Yes';
