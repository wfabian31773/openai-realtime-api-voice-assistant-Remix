import { describe, it, expect } from 'vitest';
import {
  READ_ONLY_TOOL, parseCategoryKey, proofOutcome, readOnlyAgent,
  buildProofScript, callProofOutcome, PHONE_OPENING_MAX, PHONE_PROOF_WAIT_MIN, PHONE_SCRIPT_MAX, PHONE_UNPROVABLE_CHECK,
} from './proof.logic';
import type { BoundAgent } from '../../src/runtime/agentBinding';

describe('a proof replay never files, texts, books, transfers or pages', () => {
  const writes = [
    'create_ticket', 'create_pcp_task', 'create_after_hours_ticket', 'document_ticket', 'file_tech_ticket',
    'file_records_ticket', 'escalate_to_human', 'request_human_handoff', 'transfer_to_human', 'transfer_to_office',
    'handoff_to_pcp', 'sage_book', 'sage_handoff', 'sage_reschedule', 'cancel_appointment', 'confirm_appointment',
    'send_records_form', 'submit_otp_code', 'verify_patient_identity', 'schedule_patient_in_phreesia', 'reschedule_request',
    'update_slot', 'mark_confirmed', 'record_pcp_intake', 'end_call', 'terminate_call',
  ];
  it.each(writes)('%s is simulated', (name) => expect(READ_ONLY_TOOL.test(name)).toBe(false));
  const reads = ['lookup_patient', 'lookup_patient_appointments', 'get_appointment_details', 'check_open_tickets', 'list_locations', 'resolve_location', 'classify_tech_request'];
  it.each(reads)('%s runs for real', (name) => expect(READ_ONLY_TOOL.test(name)).toBe(true));

  it('the wrapper answers a write itself and never reaches the real tool', async () => {
    const reached: string[] = [];
    const bound = { instructions: '', tools: [], guardrails: [], async dispatch(n: string) { reached.push(n); return { ok: true, output: '{}' }; } } as unknown as BoundAgent;
    const { agent, stubbed } = readOnlyAgent(bound);
    await agent.dispatch('create_ticket', {});
    await agent.dispatch('lookup_patient', {});
    expect(reached).toEqual(['lookup_patient']);
    expect(stubbed).toEqual(['create_ticket']);
  });
});

describe('proof outcome', () => {
  it('reads the finding key', () => {
    expect(parseCategoryKey('tech:question_repetition')).toEqual({ slug: 'tech', check: 'question_repetition' });
    expect(parseCategoryKey('bad')).toBeNull();
  });
  it("passes only when the finding's own check passes on the replay", () => {
    expect(proofOutcome('question_repetition', [{ grader: 'question_repetition', pass: false }])).toBe('still_fails');
    expect(proofOutcome('question_repetition', [{ grader: 'question_repetition', pass: true }, { grader: 'x', pass: false }])).toBe('passes');
    expect(proofOutcome('emergency_handling', [{ grader: 'x', pass: true }])).toBe('not_replayable');
  });
});

describe("phone proof: the operator line repeats the finding's conversation", () => {
  it("scripts the recorded caller lines in order and opens with the first", () => {
    const s = buildProofScript("optical", "question_repetition", ["I need new glasses.", " ", "March 3rd, 1960."]);
    expect(s).not.toBeNull();
    expect(s!.openingLine).toBe("I need new glasses.");
    expect(s!.callerScript).toContain("1. I need new glasses.\n2. March 3rd, 1960.");
    expect(s!.callerScript).toMatch(/as a test/);
    expect(s!.purpose).toContain("optical:question_repetition");
  });

  it("has no script when the call has no caller lines", () => {
    expect(buildProofScript("tech", "x", ["", "  "])).toBeNull();
  });

  it("never trims a conversation: too long for the operator line means no script", () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${i} `.repeat(10));
    expect(buildProofScript("tech", "x", long)).toBeNull();
    expect(buildProofScript("tech", "x", ["a".repeat(PHONE_OPENING_MAX + 1)])).toBeNull();
    const ok = buildProofScript("tech", "x", ["short line"])!;
    expect(ok.callerScript.length).toBeLessThanOrEqual(PHONE_SCRIPT_MAX);
  });

  it("grades the lane's call with the finding's own check, waits, then gives up", () => {
    const graded = { graders: [{ grader: "question_repetition", pass: true }, { grader: "other", pass: false }] };
    expect(callProofOutcome("question_repetition", graded, 5)).toBe("passes");
    expect(callProofOutcome("question_repetition", { graders: [{ grader: "question_repetition", pass: false }] }, 5)).toBe("still_fails");
    expect(callProofOutcome("question_repetition", null, 5)).toBe("pending");
    expect(callProofOutcome("question_repetition", null, PHONE_PROOF_WAIT_MIN)).toBe("not_replayable");
    expect(callProofOutcome("absent_check", graded, 5)).toBe("not_replayable");
  });

  it("never claims a ticket or transfer check by phone: proof calls simulate those tools", () => {
    const graded = { graders: [{ grader: "ticket_required_vs_created", pass: false }] };
    for (const check of PHONE_UNPROVABLE_CHECK) expect(callProofOutcome(check, graded, 5)).toBe("not_replayable");
  });
});

describe('which recorded call a phone proof replays', () => {
  const brief = ['aaaaaaaa-0000-4000-8000-000000000001'];
  const other = 'bbbbbbbb-0000-4000-8000-000000000002';
  it("defaults to the finding's example calls", async () => {
    const { proofSourceIds } = await import('./proof.logic');
    expect(proofSourceIds('surgery:question_repetition', brief, null)).toEqual({ ok: true, ids: brief });
    expect(proofSourceIds('surgery:question_repetition', [], null).ok).toBe(false);
  });
  it('replays a named real call only when it was answered on the same lane', async () => {
    const { proofSourceIds } = await import('./proof.logic');
    expect(proofSourceIds('surgery:question_repetition', brief, { id: other, lane: 'surgery' })).toEqual({ ok: true, ids: [other] });
    expect(proofSourceIds('surgery:question_repetition', brief, { id: other, lane: 'no-ivr' }).ok).toBe(false);
    expect(proofSourceIds('surgery:question_repetition', brief, { id: other, lane: null }).ok).toBe(false);
    expect(proofSourceIds('surgery:question_repetition', brief, { id: 'not-an-id', lane: 'surgery' }).ok).toBe(false);
    // A named call never stands in for a finding the brief does not have.
    expect(proofSourceIds('surgery:made_up_check', [], { id: other, lane: 'surgery' }).ok).toBe(false);
  });
});
