/**
 * WHAT sage_handoff ACTUALLY DID, AND WHAT THE AGENT MAY SAY ABOUT IT.
 *
 * The scheduling service answers sage_handoff in one of three shapes:
 *
 *   recorded       ok: true, a callbackId, next_action transfer_to_office |
 *                  promise_callback | urgent_escalation, and `say`.
 *   not recorded   ok: false, callback_recorded: false,
 *                  next_action ask_caller_to_call_office.
 *   unconfirmed    the same with callback_recorded: 'unconfirmed' (the save
 *                  failed and may or may not have stored anything).
 *
 * The last two still carry the routing's method and transferNumberE164, so a
 * voice app that reads only `method` would register a transfer target the
 * service just said not to use, and the agent would promise a call-back nobody
 * is going to make. This module decides, FAIL CLOSED: only an ok: true answer
 * with no contrary signal counts as recorded.
 *
 * When sage_handoff itself does not answer (HTTP error, unreachable, no
 * credentials, unparseable), nothing is known to have been recorded either. The
 * transport's error text says "use sage_handoff", which is the tool that just
 * failed, so the model is handed the service's own unconfirmed answer instead.
 *
 * Pure: no I/O, no module state.
 */

/**
 * The service's scripts, word for word. Source: eyecare-scheduling-agent
 * lib/scheduling-intel/sage-tools.ts, HANDOFF_NOT_RECORDED_SCRIPT and
 * URGENT_HANDOFF_NOT_RECORDED_SCRIPT (used by handoffNotRecorded). Keep them in
 * step: a caller should hear the same words whichever side noticed the failure.
 */
export const HANDOFF_NOT_RECORDED_SCRIPT =
  "I'm sorry, I wasn't able to pass this to our team just now. Please call the office directly so they can help you.";
export const URGENT_HANDOFF_NOT_RECORDED_SCRIPT =
  "I'm sorry, I wasn't able to reach our team through the system just now. Please call the office right away and tell them about your symptoms.";
/** Same source: HANDOFF_UNCONFIRMED_ERROR. */
export const HANDOFF_UNCONFIRMED_ERROR = 'The hand-off could not be confirmed as recorded.';

export const ASK_CALLER_TO_CALL_OFFICE = 'ask_caller_to_call_office';

/** The service issues these in sage_book's answer ('ba-' + 16 hex). */
export const BOOKING_ATTEMPT_REF = /^ba-[0-9a-f]{16}$/;

export type HandoffOutcome = 'recorded' | 'not_recorded' | 'unconfirmed' | 'identity_refused' | 'no_answer';

export type ToolAnswer = Record<string, unknown>;

/** The tool's answer, out of its {tool, result} envelope. Null when it is not a JSON object. */
export function unwrapToolAnswer(raw: string): ToolAnswer | null {
  let env: unknown;
  try {
    env = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(env)) return null;
  const inner = env.result;
  return isRecord(inner) ? inner : env;
}

/** Classify a sage_handoff answer (already unwrapped). */
export function classifyHandoffAnswer(answer: ToolAnswer | null): HandoffOutcome {
  if (!answer) return 'no_answer';
  const recorded = answer.callback_recorded;
  if (recorded === false) return 'not_recorded';
  if (recorded === 'unconfirmed') return 'unconfirmed';
  // Anything the service did not say was recorded is not recorded.
  const contrary = answer.next_action === ASK_CALLER_TO_CALL_OFFICE || (recorded !== undefined && recorded !== true);
  if (answer.ok === true) return contrary ? 'unconfirmed' : 'recorded';
  if (contrary) return 'unconfirmed';
  if (answer.error === 'identity_required') return 'identity_refused';
  // No ok: true and no callback_recorded: the call failed ("Eye Care service
  // returned 500", "unreachable", credentials not configured) or answered
  // something this app does not know.
  return 'no_answer';
}

export function isRecordedOutcome(outcome: HandoffOutcome): boolean {
  return outcome === 'recorded';
}

/** Outcomes where no call-back may be promised and the caller is asked to call the office. */
export function asksCallerToCallOffice(outcome: HandoffOutcome): boolean {
  return outcome === 'not_recorded' || outcome === 'unconfirmed' || outcome === 'no_answer';
}

/** Urgent if the request was, or the service's routing said so. */
export function isUrgentHandoff(args: { handoffReason?: string; method?: string }, answer: ToolAnswer | null): boolean {
  return (
    args.handoffReason === 'urgent_symptom' ||
    args.method === 'urgent_escalation' ||
    answer?.method === 'urgent_escalation'
  );
}

/**
 * The voice app's own instruction for an answer that recorded nothing. The
 * office number comes only from sage_info: a number from memory is a number
 * that may be wrong, and this caller has nothing else to go on.
 */
export function voiceAppInstruction(urgent: boolean): string {
  return (
    'No call-back is confirmed. Do not promise a call-back or say that anyone will call them, and do not transfer. ' +
    'Read say, which asks the caller to call the office' +
    (urgent ? ' right away about their symptoms' : '') +
    '. If the caller asks for the office number' +
    (urgent ? ', or in any case since this is urgent' : '') +
    ", call sage_info for that office's phone number and read its say word for word. " +
    'Never give a number from memory and never make one up.' +
    (urgent
      ? ' Whatever happened to the hand-off, also tell them: if this may be an emergency or it gets worse, go to the nearest emergency room or call 911.'
      : '')
  );
}

/**
 * What the service would have answered for an unconfirmed hand-off, for when
 * sage_handoff itself got no answer. Same fields and scripts, so the model
 * handles both identically.
 */
export function synthesizeNoAnswer(urgent: boolean): ToolAnswer {
  const say = urgent ? URGENT_HANDOFF_NOT_RECORDED_SCRIPT : HANDOFF_NOT_RECORDED_SCRIPT;
  return {
    ok: false,
    error: HANDOFF_UNCONFIRMED_ERROR,
    ...(urgent ? { method: 'urgent_escalation' } : {}),
    patientScript: say,
    say,
    next_action: ASK_CALLER_TO_CALL_OFFICE,
    callback_id: null,
    callback_recorded: 'unconfirmed',
    agent_instruction:
      'The scheduling service did not answer, so nothing is confirmed as recorded and no call-back can be promised. ' +
      'Do NOT promise a call-back, do not transfer, and do not call sage_handoff again for this. ' +
      'Read say, which asks the caller to call the office' +
      (urgent ? ' right away about their symptoms' : '') +
      ', and promise nothing more.',
  };
}

/**
 * The answer the model sees for an outcome that recorded nothing. The
 * transfer number is removed (only a recorded hand-off may transfer), as is a
 * cold_transfer method that would read as an instruction to dial.
 */
export function modelAnswerForUnrecorded(
  outcome: HandoffOutcome,
  answer: ToolAnswer | null,
  urgent: boolean,
): ToolAnswer {
  const safe = synthesizeNoAnswer(urgent);
  const base: ToolAnswer = outcome === 'no_answer' || !answer ? safe : { ...answer };
  delete base.transferNumberE164;
  delete base.transferNumber;
  if (base.method === 'cold_transfer') delete base.method;
  // A contradictory answer (say, ok: true beside callback_recorded false) may
  // carry a script or instruction that promises a call-back. Every field the
  // model acts on is set here, each on its own: the spoken script is always
  // the service's not-recorded script for this urgency, and the instruction
  // is always this app's, so no field can carry a promise past another.
  const recorded = base.callback_recorded === false ? false : 'unconfirmed';
  return {
    ...base,
    ok: false,
    next_action: ASK_CALLER_TO_CALL_OFFICE,
    callback_id: null,
    callback_recorded: recorded,
    say: safe.say,
    patientScript: safe.say,
    agent_instruction: outcome === 'no_answer' || !answer ? safe.agent_instruction : unrecordedInstruction(recorded === false, urgent),
    voice_app_instruction: voiceAppInstruction(urgent),
  };
}

/**
 * The instruction for an answer the service gave that recorded nothing, in the
 * service's own terms (handoffNotRecorded): not recorded, or not confirmed.
 */
export function unrecordedInstruction(notRecorded: boolean, urgent: boolean): string {
  return (
    (notRecorded
      ? 'Nothing was recorded: no call-back exists and staff have no packet. '
      : 'It is not confirmed that anything was recorded: staff may or may not have a packet, and no call-back can be promised. ') +
    'Do NOT promise a call-back, do not transfer, and do not call sage_handoff again for this. ' +
    'Read say, which asks the caller to call the office' +
    (urgent ? ' right away about their symptoms' : '') +
    ', and promise nothing more.'
  );
}

/**
 * A recorded cold_transfer whose live transfer a later, locally refused
 * hand-off withdrew. The call-back is recorded, so it is the call-back that
 * is promised; there is no transfer to announce or dial.
 */
export function withdrawnTransferAnswer(answer: ToolAnswer): ToolAnswer {
  return callbackOnlyAnswer(
    answer,
    'The call-back for this hand-off is recorded, but the live transfer was withdrawn by a later hand-off on this call. ' +
      'Do not announce a transfer and do not call transfer_to_office: promise the call-back.',
  );
}

/** What a recorded call-back sounds like when the routing's own script was for a transfer. */
export const RECORDED_CALLBACK_SCRIPT =
  "I've passed your request to our team, and they will call you back at this number.";

/**
 * A recorded hand-off that may not be dialled (its live transfer was withdrawn,
 * or its routing was contradictory: cold_transfer beside a next_action other
 * than transfer_to_office, or no transfer number). The call-back is recorded,
 * so that is what the caller hears: every routing and spoken field is set to
 * the call-back, and no transfer number is left for the model to read.
 */
export function callbackOnlyAnswer(answer: ToolAnswer, instruction: string): ToolAnswer {
  const { transferNumberE164: _n, transferNumber: _t, ...rest } = answer;
  return {
    ...rest,
    method: 'callback',
    next_action: 'promise_callback',
    say: RECORDED_CALLBACK_SCRIPT,
    patientScript: RECORDED_CALLBACK_SCRIPT,
    agent_instruction: instruction,
  };
}

/** What the model reads for a hand-off a newer one on the same call has replaced. */
export function supersededHandoffAnswer(urgent: boolean): ToolAnswer {
  return {
    ok: false,
    error: 'superseded',
    superseded: true,
    agent_instruction:
      'A newer sage_handoff on this call has replaced this one. Ignore this answer: do not announce a transfer, ' +
      'do not call transfer_to_office and do not promise anything because of it. Follow only the newer answer.' +
      (urgent ? ' The caller described urgent symptoms: whatever the newer answer says, ' + URGENT_SAFETY_ADVICE : ''),
  };
}

/** The ER / 911 line every urgent outcome keeps, whatever happened to the hand-off. */
export const URGENT_SAFETY_ADVICE =
  'Tell them that if this may be an emergency or it gets worse, to go to the nearest emergency room or call 911.';

/** The urgent on-call dial failed. What the agent says depends on what the hand-off answered. */
export function urgentDialFailedInstruction(outcome: HandoffOutcome): string {
  const notTransferred = 'The on-call transfer could NOT be completed. Do not tell the caller they are being transferred. ';
  if (outcome === 'recorded') {
    return notTransferred + 'Tell them the on-call doctor will be paged with their message and will call them back, confirm their callback number, and advise calling 911 for emergencies.';
  }
  if (outcome === 'identity_refused') {
    // The service asked for identity, not for the caller to phone the office:
    // follow it, and keep the safety advice.
    return notTransferred + "Do not promise that anyone will call them. Follow the result's agent_instruction (verify the caller, then call sage_handoff again). " + URGENT_SAFETY_ADVICE;
  }
  return (
    notTransferred.replace('completed.', 'completed and no call-back is confirmed.') +
    'Do not promise that anyone will call them. Tell them we could not reach the on-call doctor, ask them to call the office right away about their symptoms, ' +
    'and tell them that if this may be an emergency or it gets worse, to go to the nearest emergency room or call 911.'
  );
}

/** The attemptRef a sage_book answer carries, if it is well formed. */
export function attemptRefFromBookAnswer(raw: string): string | undefined {
  const answer = unwrapToolAnswer(raw);
  if (!answer) return undefined;
  const nested = isRecord(answer.handoff_call_context) ? answer.handoff_call_context.attemptRef : undefined;
  for (const v of [answer.attemptRef, nested]) {
    if (typeof v === 'string' && BOOKING_ATTEMPT_REF.test(v)) return v;
  }
  return undefined;
}

/**
 * The attemptRef to send with a hand-off: only for booking_status_unknown, and
 * only the one this call's latest sage_book answer gave. Never the model's: a
 * ref the latest booking cleared must not come back through an argument.
 */
export function resolveAttemptRef(input: {
  handoffReason: string;
  remembered?: string;
}): string | undefined {
  if (input.handoffReason !== 'booking_status_unknown') return undefined;
  if (input.remembered && BOOKING_ATTEMPT_REF.test(input.remembered)) return input.remembered;
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
