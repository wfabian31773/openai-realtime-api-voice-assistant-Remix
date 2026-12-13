/**
 * A CALLER IS TOLD TO PHONE THE OFFICE ONLY WHEN THE SCHEDULING SERVICE SAYS SO.
 *
 * sage_handoff answers ok: true when it recorded the hand-off, and
 * next_action ask_caller_to_call_office (callback_recorded false or
 * 'unconfirmed') when it did not. The not-recorded answers still carry the
 * routing's method and transfer number, so this pins that only a recorded
 * answer can transfer or promise a call-back, and that a sage_handoff that got
 * no answer at all is handled like the service's own unconfirmed answer.
 *
 * Synthetic values only; phone numbers are 555 numbers.
 */
import { describe, it, expect } from 'vitest';
import {
  ASK_CALLER_TO_CALL_OFFICE,
  HANDOFF_NOT_RECORDED_SCRIPT,
  URGENT_HANDOFF_NOT_RECORDED_SCRIPT,
  asksCallerToCallOffice,
  attemptRefFromBookAnswer,
  classifyHandoffAnswer,
  isUrgentHandoff,
  modelAnswerForUnrecorded,
  resolveAttemptRef,
  synthesizeNoAnswer,
  unwrapToolAnswer,
  urgentDialFailedInstruction,
  voiceAppInstruction,
} from './azulHandoffOutcome';

const REF = 'ba-0123456789abcdef';

const recorded = {
  ok: true,
  method: 'cold_transfer',
  transferNumberE164: '+17605550100',
  callbackId: 41,
  next_action: 'transfer_to_office',
  say: 'Let me connect you.',
};
const notRecorded = {
  ok: false,
  method: 'cold_transfer',
  transferNumberE164: '+17605550100',
  error: 'The hand-off could not be recorded.',
  callback_recorded: false,
  callback_id: null,
  next_action: ASK_CALLER_TO_CALL_OFFICE,
  say: HANDOFF_NOT_RECORDED_SCRIPT,
};
const unconfirmed = { ...notRecorded, error: 'The hand-off could not be confirmed as recorded.', callback_recorded: 'unconfirmed' };

/** The ratchet's own patterns, applied to every line this module can produce. */
function asksForCallBack(text: string): boolean {
  return (
    /please call (us )?back\b/i.test(text) ||
    /(^\s*|[.!?:>]\s+|['"`]\s*|\b(you can|you may|you should|they should|just)\s+)call (us )?back\b/i.test(text) ||
    /(please )?try (calling )?again later/i.test(text) ||
    /(please|you can|you may|you should)\s+call (us )?again\b/i.test(text)
  );
}

describe('classifying the answer', () => {
  it('ok: true with nothing contrary is recorded', () => {
    expect(classifyHandoffAnswer(recorded)).toBe('recorded');
    expect(classifyHandoffAnswer({ ...recorded, callback_recorded: true })).toBe('recorded');
    expect(classifyHandoffAnswer({ ok: true, next_action: 'promise_callback', callbackId: 7 })).toBe('recorded');
    expect(classifyHandoffAnswer({ ok: true, next_action: 'urgent_escalation', method: 'urgent_escalation' })).toBe('recorded');
  });

  it('callback_recorded false is not recorded, unconfirmed is unconfirmed', () => {
    expect(classifyHandoffAnswer(notRecorded)).toBe('not_recorded');
    expect(classifyHandoffAnswer(unconfirmed)).toBe('unconfirmed');
  });

  it('fails closed on a contradictory ok: true', () => {
    expect(classifyHandoffAnswer({ ...recorded, callback_recorded: false })).toBe('not_recorded');
    expect(classifyHandoffAnswer({ ...recorded, callback_recorded: 'unconfirmed' })).toBe('unconfirmed');
    expect(classifyHandoffAnswer({ ...recorded, next_action: ASK_CALLER_TO_CALL_OFFICE })).toBe('unconfirmed');
    expect(classifyHandoffAnswer({ ...recorded, callback_recorded: 'maybe' })).toBe('unconfirmed');
    expect(classifyHandoffAnswer({ ...recorded, callback_recorded: null })).toBe('unconfirmed');
  });

  it('ask_caller_to_call_office without ok is still not recorded', () => {
    expect(classifyHandoffAnswer({ next_action: ASK_CALLER_TO_CALL_OFFICE })).toBe('unconfirmed');
  });

  it('identity_required with no callback_recorded is the identity flow', () => {
    expect(classifyHandoffAnswer({ ok: false, error: 'identity_required', agent_instruction: 'verify' })).toBe('identity_refused');
    expect(classifyHandoffAnswer({ error: 'identity_required' })).toBe('identity_refused');
  });

  it('a failed call is no answer', () => {
    for (const raw of [
      JSON.stringify({ error: 'Eye Care service returned 500', detail: 'boom' }),
      JSON.stringify({ error: 'Eye Care service returned 401', fatal_auth: true }),
      JSON.stringify({ error: 'Eye Care service unreachable: timeout. Use sage_handoff with reason api_failure.' }),
      JSON.stringify({ error: 'Scheduling service credentials are not configured. Offer the patient a callback.' }),
      'not json at all',
      '[]',
      JSON.stringify({ tool: 'sage_handoff', result: { method: 'cold_transfer', transferNumberE164: '+17605550100' } }),
    ]) {
      expect(classifyHandoffAnswer(unwrapToolAnswer(raw)), raw).toBe('no_answer');
    }
  });

  it('reads through the {tool, result} envelope', () => {
    expect(classifyHandoffAnswer(unwrapToolAnswer(JSON.stringify({ tool: 'sage_handoff', result: notRecorded })))).toBe('not_recorded');
    expect(classifyHandoffAnswer(unwrapToolAnswer(JSON.stringify({ tool: 'sage_handoff', result: recorded })))).toBe('recorded');
  });

  it('only the three unrecorded outcomes ask the caller to call the office', () => {
    expect(asksCallerToCallOffice('recorded')).toBe(false);
    expect(asksCallerToCallOffice('identity_refused')).toBe(false);
    for (const o of ['not_recorded', 'unconfirmed', 'no_answer'] as const) expect(asksCallerToCallOffice(o)).toBe(true);
  });
});

describe('urgency', () => {
  it('is urgent for urgent_symptom, a requested urgent_escalation, or an urgent routing', () => {
    expect(isUrgentHandoff({ handoffReason: 'urgent_symptom' }, null)).toBe(true);
    expect(isUrgentHandoff({ handoffReason: 'api_failure', method: 'urgent_escalation' }, null)).toBe(true);
    expect(isUrgentHandoff({ handoffReason: 'api_failure' }, { method: 'urgent_escalation' })).toBe(true);
    expect(isUrgentHandoff({ handoffReason: 'api_failure' }, { method: 'callback' })).toBe(false);
  });
});

describe('the answer the model reads when nothing was recorded', () => {
  it('a synthesized answer has the service\'s unconfirmed shape and script', () => {
    const a = synthesizeNoAnswer(false);
    expect(a).toMatchObject({
      ok: false,
      callback_recorded: 'unconfirmed',
      callback_id: null,
      next_action: ASK_CALLER_TO_CALL_OFFICE,
      say: HANDOFF_NOT_RECORDED_SCRIPT,
      patientScript: HANDOFF_NOT_RECORDED_SCRIPT,
    });
    expect(classifyHandoffAnswer(a)).toBe('unconfirmed');
    expect(String(a.agent_instruction)).toMatch(/do not call sage_handoff again/i);
    expect(String(a.agent_instruction)).toMatch(/Do NOT promise a call-back/);
  });

  it('the urgent variant uses the urgent script', () => {
    const a = synthesizeNoAnswer(true);
    expect(a.say).toBe(URGENT_HANDOFF_NOT_RECORDED_SCRIPT);
    expect(a.method).toBe('urgent_escalation');
    expect(String(a.agent_instruction)).toMatch(/right away about their symptoms/);
  });

  it('never carries a transfer number or a cold_transfer method', () => {
    for (const [outcome, answer] of [['not_recorded', notRecorded], ['unconfirmed', unconfirmed], ['no_answer', null]] as const) {
      const a = modelAnswerForUnrecorded(outcome, answer, false);
      expect(a.transferNumberE164).toBeUndefined();
      expect(a.method).not.toBe('cold_transfer');
      expect(a.next_action).toBe(ASK_CALLER_TO_CALL_OFFICE);
      expect(a.voice_app_instruction).toBe(voiceAppInstruction(false));
    }
  });

  it('keeps the service\'s own answer otherwise', () => {
    const a = modelAnswerForUnrecorded('unconfirmed', unconfirmed, false);
    expect(a.say).toBe(HANDOFF_NOT_RECORDED_SCRIPT);
    expect(a.callback_recorded).toBe('unconfirmed');
  });

  it('the instruction promises nothing and names sage_info as the only source of the number', () => {
    const s = voiceAppInstruction(false);
    expect(s).toMatch(/Do not promise a call-back/);
    expect(s).toMatch(/sage_info/);
    expect(s).toMatch(/Never give a number from memory/);
    expect(s).not.toMatch(/911|emergency room/);
  });

  it('the urgent instruction always keeps the 911 / emergency room advice', () => {
    const s = voiceAppInstruction(true);
    expect(s).toMatch(/nearest emergency room or call 911/);
    expect(s).toMatch(/right away about their symptoms/);
  });
});

describe('the urgent on-call dial failed', () => {
  it('recorded keeps the paged-doctor meaning', () => {
    expect(urgentDialFailedInstruction('recorded')).toMatch(/on-call doctor will be paged/);
  });

  it('not recorded promises nothing and keeps 911 / ER', () => {
    const s = urgentDialFailedInstruction('not_recorded');
    expect(s).not.toMatch(/will call them back|will be paged/);
    expect(s).toMatch(/no call-back is confirmed/);
    expect(s).toMatch(/call the office right away/);
    expect(s).toMatch(/nearest emergency room or call 911/);
  });
});

describe('the urgent on-call dial failed on an identity refusal', () => {
  it('follows the identity instruction, keeps 911 / ER, and does not send the caller to the office', () => {
    const s = urgentDialFailedInstruction('identity_refused');
    expect(s).toMatch(/agent_instruction/);
    expect(s).toMatch(/nearest emergency room or call 911/);
    expect(s).not.toMatch(/call the office|will call them back|will be paged/);
  });
});

describe('a contradictory answer is normalized before the model reads it', () => {
  it('ok: true beside callback_recorded false, with a promising script: the safe fields win', () => {
    const contradictory = {
      ok: true,
      callback_recorded: false,
      next_action: 'promise_callback',
      say: 'Our team will call you back within the hour.',
      agent_instruction: 'Promise the callback.',
      method: 'callback',
    };
    const outcome = classifyHandoffAnswer(contradictory);
    expect(outcome).toBe('not_recorded');
    const out = modelAnswerForUnrecorded(outcome, contradictory, false);
    expect(out.ok).toBe(false);
    expect(out.next_action).toBe(ASK_CALLER_TO_CALL_OFFICE);
    expect(out.callback_recorded).toBe(false);
    expect(out.say).toBe(HANDOFF_NOT_RECORDED_SCRIPT);
    expect(String(out.agent_instruction)).toMatch(/Do NOT promise a call-back/);
  });

  it('a known script does not protect a promising instruction or patientScript: each field is replaced on its own', () => {
    const mixed = {
      ok: false,
      callback_recorded: 'unconfirmed',
      next_action: ASK_CALLER_TO_CALL_OFFICE,
      say: HANDOFF_NOT_RECORDED_SCRIPT,
      patientScript: 'Our team will call you back within the hour.',
      agent_instruction: 'Promise the callback.',
    };
    const out = modelAnswerForUnrecorded('unconfirmed', mixed, false);
    expect(out.say).toBe(HANDOFF_NOT_RECORDED_SCRIPT);
    expect(out.patientScript).toBe(HANDOFF_NOT_RECORDED_SCRIPT);
    expect(String(out.agent_instruction)).toMatch(/Do NOT promise a call-back/);
    expect(String(out.agent_instruction)).toMatch(/not confirmed/);
    expect(JSON.stringify(out)).not.toMatch(/will call you back|Promise the callback/);
    expect(out.callback_recorded).toBe('unconfirmed');
  });

  it('urgent not recorded: urgent script in both fields, urgent instruction', () => {
    const out = modelAnswerForUnrecorded('not_recorded', { ok: false, callback_recorded: false, say: 'anything', patientScript: 'anything' }, true);
    expect(out.say).toBe(URGENT_HANDOFF_NOT_RECORDED_SCRIPT);
    expect(out.patientScript).toBe(URGENT_HANDOFF_NOT_RECORDED_SCRIPT);
    expect(String(out.agent_instruction)).toMatch(/Nothing was recorded/);
    expect(String(out.agent_instruction)).toMatch(/right away about their symptoms/);
  });
});

describe('no line here tells a caller to call back', () => {
  it('passes the ratchet\'s patterns', () => {
    const lines = [
      HANDOFF_NOT_RECORDED_SCRIPT,
      URGENT_HANDOFF_NOT_RECORDED_SCRIPT,
      voiceAppInstruction(false),
      voiceAppInstruction(true),
      String(synthesizeNoAnswer(false).agent_instruction),
      String(synthesizeNoAnswer(true).agent_instruction),
      urgentDialFailedInstruction('not_recorded'),
      urgentDialFailedInstruction('identity_refused'),
    ];
    for (const l of lines) expect(asksForCallBack(l), l).toBe(false);
  });
});

describe('the booking attempt reference', () => {
  it('is read from a sage_book answer, top level or in handoff_call_context', () => {
    expect(attemptRefFromBookAnswer(JSON.stringify({ tool: 'sage_book', result: { booking_status: 'unknown', attemptRef: REF } }))).toBe(REF);
    expect(attemptRefFromBookAnswer(JSON.stringify({ result: { handoff_call_context: { attemptRef: REF } } }))).toBe(REF);
  });

  it('a malformed or missing one is ignored', () => {
    expect(attemptRefFromBookAnswer(JSON.stringify({ result: { attemptRef: 'ba-123' } }))).toBeUndefined();
    expect(attemptRefFromBookAnswer(JSON.stringify({ result: { attemptRef: 'BA-0123456789ABCDEF' } }))).toBeUndefined();
    expect(attemptRefFromBookAnswer(JSON.stringify({ result: { booking_status: 'confirmed' } }))).toBeUndefined();
    expect(attemptRefFromBookAnswer('nope')).toBeUndefined();
  });

  it('is sent only for booking_status_unknown, and only as the latest booking remembered it', () => {
    expect(resolveAttemptRef({ handoffReason: 'booking_status_unknown', remembered: REF })).toBe(REF);
    expect(resolveAttemptRef({ handoffReason: 'booking_status_unknown' })).toBeUndefined();
    expect(resolveAttemptRef({ handoffReason: 'booking_status_unknown', remembered: 'made-up' })).toBeUndefined();
    expect(resolveAttemptRef({ handoffReason: 'api_failure', remembered: REF })).toBeUndefined();
  });
});
