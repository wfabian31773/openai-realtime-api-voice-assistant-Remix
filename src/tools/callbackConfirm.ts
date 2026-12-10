/**
 * A TICKET FILES WITH A CALLBACK NUMBER THE CALLER CONFIRMED — v313.
 *
 * Operator ruling on the 2026-12-09 review (row 1): pick up a number the
 * caller states and confirm it by reading it back; a stated number beats the
 * caller ID; gate filing on a confirmed callback number.
 *
 * One gate for the four queue tools, right before the filing. It reads what
 * the caller said (`spokenCallback.ts`) and decides one of three things:
 *
 *  - FILE with the number the model sent, when it was read back and confirmed.
 *  - FILE with the caller's STATED number instead, when the model sent another
 *    (in practice the caller ID) and the stated one was read back and
 *    confirmed. Also when the one ask is spent and neither was confirmed: the
 *    caller said a number to be reached at, and the caller ID is the number
 *    they did not give. The other number rides on the ticket as an alternate.
 *  - ASK, once per call: read the number back and wait for a yes, then file.
 *
 * ONE ASK PER CALL, THEN IT FILES. A refusal that can repeat is a call that
 * can end with nothing filed (the records lane's 21 lost requests, 2026-09-27).
 * So the gate never stands between a caller and a ticket twice.
 *
 * A call whose transcript is not read (the old core; a unit test with no
 * bridge) is not gated: nothing here can know what was said.
 */
import { missing, type ToolResult } from './registry';
import { gateRefusalsSoFar, noteGateRefusal, gateRefusalAgeMs } from './gateAttempts';
import { spokenCallbackFor, wasConfirmed as heardYes, wasRejected, type HeardCallback } from './spokenCallback';

/** Confirmed AND not rejected: a tail yes never revives a rejected number (Wayne, 2026-12-10). */
function wasConfirmed(heard: HeardCallback, digits: string): boolean {
  return heardYes(heard, digits) && !wasRejected(heard, digits);
}

/**
 * WAYNE, 2026-12-10, on the Codex P1 of #577: a number the caller rejected is
 * NEVER filed as patientPhone. Once the replacement ask is spent the request
 * still files (never dropped), with no number and a staff note. The legacy
 * create-ticket schema requires a non-empty patientPhone, so "no number" is the
 * ticketing app's own non-dialable value (`'not provided'`: its welcome SMS is
 * skipped because it fails phone validation; route.ts, voice-agent/create-ticket).
 */
export const PHONE_NOT_PROVIDED = 'not provided';
/** Billing and Research run no read-back gate; they still never file a number the caller rejected (Wayne, 2026-12-10). */
export function rejectedOnTheCall(callSid: string | undefined, digits: string): boolean {
  const heard = spokenCallbackFor(callSid);
  return Boolean(heard && digits && wasRejected(heard, digits));
}
export const REJECTED_NUMBER_NOTE =
  'the caller rejected the number on file and gave no other; staff need to get a good callback number';

/** The ask is shared by every filing tool on the call: one read-back, not one per tool. */
const CALLBACK_GATE_TOOL = 'callback_confirm';
const CALLBACK_ASK = 'read_back';
/** After the caller said the read-back number is wrong and gave no other: ask for the number, once. */
const CALLBACK_NUMBER_ASK = 'number_after_no';
/** A batched sibling inside this window is answered with the same question (see ASK_BATCH_WINDOW_MS). */
const SIBLING_WINDOW_MS = 2_000;

export type CallbackDecision =
  | { kind: 'file'; digits: string; alternate?: string; reason: 'confirmed' | 'stated_confirmed' | 'stated_unconfirmed' | 'not_read' | 'ask_spent' | 'rejected_no_other' }
  | { kind: 'ask'; result: ToolResult };

function spoken(digits: string): string {
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
}

/**
 * The decision for a filing whose callback number passed the tool's own
 * digit checks. `given` is that number, any format; `tool` names the filing
 * tool in the instruction.
 */
export function decideCallback(tool: string, callSid: string | undefined, given: string): CallbackDecision {
  const digits = given.replace(/\D/g, '').slice(-10);
  const heard = spokenCallbackFor(callSid);
  if (!heard || digits.length !== 10) return { kind: 'file', digits, reason: 'not_read' };

  // A stated number the caller then rejected on its read-back is not theirs to
  // be reached at any more (Codex P1 on #577).
  const statedUsable = heard.stated && !wasRejected(heard, heard.stated) ? heard.stated : undefined;
  const stated = statedUsable && statedUsable !== digits ? statedUsable : undefined;
  // A number the caller rejected is never offered to staff as an alternate
  // (Codex P1 on #577, ef94bf65).
  const usableAlternate = wasRejected(heard, digits) ? undefined : digits;
  if (stated && wasConfirmed(heard, stated)) {
    return { kind: 'file', digits: stated, ...(usableAlternate ? { alternate: usableAlternate } : {}), reason: 'stated_confirmed' };
  }
  if (!stated && wasConfirmed(heard, digits)) return { kind: 'file', digits, reason: 'confirmed' };
  if (stated && wasConfirmed(heard, digits)) {
    // The model's number was read back and the caller said yes to it after
    // stating another: they chose it.
    return { kind: 'file', digits, alternate: stated, reason: 'confirmed' };
  }

  // Codex P1 on #577: the caller said this number is wrong and gave no other.
  // It is never filed as if confirmed: ask for their number once, and if none
  // comes, file with the rejection on the staff note.
  // The number sent was rejected, or the only number the caller stated was.
  const rejectedStated = heard.stated && !statedUsable ? heard.stated : undefined;
  if (!stated && (wasRejected(heard, digits) || (rejectedStated && !wasConfirmed(heard, digits)))) {
    const rejectedNumber = wasRejected(heard, digits) ? digits : rejectedStated!;
    const n = gateRefusalsSoFar(callSid, CALLBACK_GATE_TOOL, CALLBACK_NUMBER_ASK);
    const a = gateRefusalAgeMs(callSid, CALLBACK_GATE_TOOL, CALLBACK_NUMBER_ASK);
    if (n === 0 || (a !== undefined && a < SIBLING_WINDOW_MS)) {
      if (n === 0) noteGateRefusal(callSid, CALLBACK_GATE_TOOL, CALLBACK_NUMBER_ASK);
      return {
        kind: 'ask',
        result: missing(
          ['callback_number'],
          "What's the best number to reach you?",
          `The caller said ${spoken(rejectedNumber)} is not the right number. Ask exactly that and wait. Read the number they give ` +
            `back to them, then call ${tool} with it. Do not file with ${spoken(rejectedNumber)} unless they confirm it.`,
        ),
      };
    }
    // Never the rejected number, never as an alternate either (Wayne, 2026-12-10).
    return { kind: 'file', digits: wasRejected(heard, digits) ? '' : digits, reason: 'rejected_no_other' };
  }

  const asked = gateRefusalsSoFar(callSid, CALLBACK_GATE_TOOL, CALLBACK_ASK);
  const age = gateRefusalAgeMs(callSid, CALLBACK_GATE_TOOL, CALLBACK_ASK);
  const sibling = asked > 0 && age !== undefined && age < SIBLING_WINDOW_MS;
  if (asked === 0 || sibling) {
    if (asked === 0) noteGateRefusal(callSid, CALLBACK_GATE_TOOL, CALLBACK_ASK);
    const target = stated ?? digits;
    const question = stated
      ? `Just to confirm, the best number to reach you is ${spoken(target)}?`
      : `Is the number ending in ${target.slice(-4)} the best one to reach you?`;
    return {
      kind: 'ask',
      result: missing(
        ['callback_number'],
        question,
        (stated
          ? `The caller gave the callback number ${spoken(stated)}, not the one you sent. `
          : 'The callback number has not been confirmed with the caller. ') +
          'Before filing, ask exactly that and wait for their answer. If they say yes, call ' +
          `${tool} again with callback_number set to that number. If they give another number, read it back the ` +
          `same way, then call ${tool} with the number they confirmed. Do not read the ticket number until it files.`,
      ),
    };
  }
  if (stated) return { kind: 'file', digits: stated, ...(usableAlternate ? { alternate: usableAlternate } : {}), reason: 'stated_unconfirmed' };
  return { kind: 'file', digits, reason: 'ask_spent' };
}

/**
 * The STAFF-NOTE line (callData.transcript, never the description: that can
 * become the patient's SMS body — Codex P1 on #577) when the gate filed with
 * one number and the call heard another, so staff can try both. Null when
 * there is no other number. Carried through the post-call sync
 * (`callbackExtensionNote.ts`, CARRIED_NOTE_LINE).
 */
export const CALLBACK_NOTE_PREFIX = 'Callback note: ';
export function callbackAlternateLine(decision: CallbackDecision): string | null {
  if (decision.kind === 'file' && decision.reason === 'rejected_no_other') {
    // No digits: the rejected number is not repeated anywhere (Wayne, 2026-12-10).
    return decision.digits
      ? `${CALLBACK_NOTE_PREFIX}the caller rejected another number they gave; confirm this callback number before using it`
      : `${CALLBACK_NOTE_PREFIX}${REJECTED_NUMBER_NOTE}`;
  }
  if (decision.kind !== 'file' || !decision.alternate) return null;
  return decision.reason === 'stated_unconfirmed'
    ? `${CALLBACK_NOTE_PREFIX}filed the number the caller gave on the call (not read back); other number on the call ${spoken(decision.alternate)}`
    : `${CALLBACK_NOTE_PREFIX}other number on the call ${spoken(decision.alternate)}`;
}
