/**
 * PCP CALLS THAT FILE NOTHING BY DESIGN ARE NOT LOST REQUESTS.
 *
 * Observatory `pcp:actionable_request_needs_ticket` (brief of 2026-12-16).
 * In the 30 days to 2026-12-19 the check failed 18 PCP calls. 11 of them file
 * nothing by the line's own rules: an appointment question answered from the
 * schedule (4), or a caller who hung up while the intake was still asking
 * (7; Wayne, 2026-12-18: no ticket). The ids are the real Hub `call_logs.id`s;
 * the tool timelines carry the calls' shapes; every word is synthetic.
 * Transcripts never enter git.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

const intake = (callPurpose: string | null, nextField: string | null, disposition = 'CREATE_TASK') => ({
  tool: 'record_pcp_intake',
  args: callPurpose ? { callPurpose } : {},
  outcome: { nextField, disposition, mayTerminate: nextField === null },
});
const lookup = (patientFound: boolean, upcomingCount: number) => ({
  tool: 'lookup_patient_appointments',
  args: {},
  outcome: { success: true, patientFound, upcomingCount },
});
const resolution = { tool: 'record_automated_resolution', args: {}, outcome: { success: true, ticketCreated: false } };
const end = { tool: 'terminate_call', args: {}, outcome: { success: true } };

/** A synthetic professional caller with a substantive request, so the check would otherwise fire. */
const TRANSCRIPT = [
  'AGENT: Thank you for calling PCP Support. How can I help you today?',
  "CALLER: Hi, I have a question about a patient's follow-up appointment, it's a request from our office.",
  'AGENT: And who am I speaking with, and where are you calling from?',
  'CALLER: This is Sam from Example Medical Group, about the appointment.',
  'AGENT: And may I please have the patient\'s date of birth, starting with the month?',
  'CALLER: January first, nineteen fifty.',
].join('\n');

function grade(toolTimeline: unknown, runtimeOutcome: string, ticketNumber: string | null = null) {
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript: TRANSCRIPT,
    transferredToHuman: false,
    runtimeOutcome,
    ticketNumber,
    agentSlug: 'pcp',
    toolTimeline,
    totalTurns: 6,
    interruptionCount: 0,
    truncationCount: 0,
    toolCallCount: 3,
    durationSeconds: 60,
    firstTranscriptDelayMs: null,
    postTranscriptTailMs: null,
    localDurationSeconds: null,
    transcriptWindowSeconds: null,
    durationMismatchRatio: null,
    durationMismatchFlag: false,
  } as AnyInput);
  return results.find((x: { grader: string }) => x.grader === 'actionable_request_needs_ticket') as {
    pass: boolean;
    severity?: string;
  };
}

const ANSWERED: Array<[id: string, events: unknown[], outcome: string]> = [
  ['4dcbf4ee-1e53-4e2c-a3e6-2f2b2a6e145b', [intake('check_patient_scheduled', null, 'AUTOMATE'), lookup(true, 1), resolution, end], 'caller_hangup'],
  ['e3c8d816-b094-4c1c-9163-0f7c5b38e9d0', [intake('check_patient_scheduled', 'patientDob', 'AUTOMATE'), intake(null, null, 'AUTOMATE'), lookup(true, 0), resolution, end], 'agent_ended'],
  ['0e6ddea0-7b6e-4ec1-865c-02cd49e21f9f', [intake('check_patient_scheduled', 'patientDob', 'AUTOMATE'), lookup(false, 0), lookup(true, 0), resolution, end], 'agent_ended'],
  ['9bc9eda4-32b1-41db-a9e5-fe83bcb560ff', [intake('check_patient_scheduled', 'callerName', 'AUTOMATE'), intake(null, 'patientDob', 'AUTOMATE'), lookup(true, 3)], 'caller_hangup'],
];

const HUNG_UP_MID_INTAKE: Array<[id: string, events: unknown[]]> = [
  ['ff17d1f4-04d9-4fdd-a452-331f554233b5', [intake('cancel_appointment', 'callerName'), intake('service_inquiry', 'patientDob')]],
  ['f3c880bc-129a-42e5-9bcf-e9bdcc78c307', [intake('patient_medical_records_request', 'callerRole')]],
  ['756d4eb2-ecd6-4c6f-a764-10884216152f', [intake('patient_medical_records_request', 'callerName')]],
  ['aa669566-43e0-42dd-8e8c-0b5509b1c1eb', [intake('patient_medical_records_request', 'callerName'), intake(null, 'recordsDeliveryDestination')]],
  ['971e98d2-2e93-4e3a-82d5-7b53d3017bc6', [intake('cancel_appointment', 'callerOrganization')]],
  ['2368691c-a187-479f-8083-89f65af59628', [intake('cancel_appointment', 'callerOrganization')]],
  ['d2970cda-4d23-40c6-b18a-cb727051538f', [intake('patient_medical_records_request', 'callerOrganization')]],
];

describe('pcp:actionable_request_needs_ticket: answered from the schedule', () => {
  it.each(ANSWERED)('%s: no ticket owed', (_id, events, outcome) => {
    const r = grade({ events }, outcome);
    expect(r.pass).toBe(true);
    expect(r.severity).toBeUndefined();
  });
});

describe('pcp:actionable_request_needs_ticket: hung up mid-intake (Wayne, 2026-12-18)', () => {
  it.each(HUNG_UP_MID_INTAKE)('%s: no ticket by design', (_id, events) => {
    const r = grade({ events }, 'caller_hangup');
    expect(r.pass).toBe(true);
  });
});

describe('what still fails', () => {
  it('a lookup that found nothing upcoming, with no recorded resolution (c711ffb9 shape)', () => {
    const r = grade({ events: [intake('check_patient_kept_appointment', 'patientDob', 'AUTOMATE'), lookup(true, 0)] }, 'caller_hangup');
    expect(r.pass).toBe(false);
  });
  it('a hand-off attempt, even mid-intake (6cf5b654 shape)', () => {
    const r = grade({ events: [{ tool: 'handoff_to_pcp', args: {}, outcome: { success: false } }, intake('cancel_appointment', 'patientFirstName')] }, 'caller_hangup');
    expect(r.pass).toBe(false);
  });
  it('a failed filing attempt (create_pcp_task refused)', () => {
    const r = grade({ events: [intake('schedule_appointment', null), { tool: 'create_pcp_task', args: {}, outcome: { success: false } }] }, 'caller_hangup');
    expect(r.pass).toBe(false);
  });
  it('an intake the caller finished, ended by the agent, not by a hang-up', () => {
    const r = grade({ events: [intake('cancel_appointment', 'callerOrganization')] }, 'agent_ended');
    expect(r.pass).toBe(false);
  });
  it('a lookup purpose mixed with a request purpose is not "answered"', () => {
    const r = grade({ events: [intake('check_patient_scheduled', null, 'AUTOMATE'), intake('reschedule_appointment', null), lookup(true, 2), resolution] }, 'agent_ended');
    expect(r.pass).toBe(false);
  });
  it('a kept-visit question read back with no recorded resolution (54943085 shape: Codex r1)', () => {
    const r = grade({ events: [intake('check_patient_kept_appointment', 'callerName', 'AUTOMATE'), lookup(true, 1), intake('check_patient_kept_appointment', null, 'AUTOMATE'), end] }, 'agent_ended');
    expect(r.pass).toBe(false);
  });
  it('a lookup purpose the runtime marked CREATE_TASK (Codex r1)', () => {
    const r = grade({ events: [intake('check_patient_scheduled', null, 'CREATE_TASK'), lookup(true, 2)] }, 'agent_ended');
    expect(r.pass).toBe(false);
  });
  it('a later lookup that found nothing is not covered by an earlier success (Codex r2)', () => {
    const r = grade({ events: [intake('check_patient_scheduled', null, 'AUTOMATE'), lookup(true, 2), lookup(false, 0)] }, 'caller_hangup');
    expect(r.pass).toBe(false);
  });
  it('a resolution recorded before a later lookup does not cover it (Codex r2)', () => {
    const r = grade({ events: [intake('check_patient_scheduled', null, 'AUTOMATE'), lookup(true, 1), resolution, lookup(false, 0)] }, 'caller_hangup');
    expect(r.pass).toBe(false);
  });
  it('another lane is untouched', () => {
    const results = callGradingService.runDeterministicGraders({
      callLogId: 'x', transcript: TRANSCRIPT, transferredToHuman: false, runtimeOutcome: 'caller_hangup', ticketNumber: null,
      agentSlug: 'optical', toolTimeline: { events: [intake('check_patient_scheduled', 'patientDob')] }, totalTurns: 6,
      interruptionCount: 0, truncationCount: 0, toolCallCount: 1, durationSeconds: 60, firstTranscriptDelayMs: null,
      postTranscriptTailMs: null, localDurationSeconds: null, transcriptWindowSeconds: null, durationMismatchRatio: null,
      durationMismatchFlag: false,
    } as AnyInput);
    expect(results.find((x: { grader: string }) => x.grader === 'actionable_request_needs_ticket')?.pass).toBe(false);
  });
});
