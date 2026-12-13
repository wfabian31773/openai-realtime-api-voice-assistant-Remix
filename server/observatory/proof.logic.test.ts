import { describe, it, expect } from 'vitest';
import { READ_ONLY_TOOL, parseCategoryKey, proofOutcome, readOnlyAgent } from './proof.logic';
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
