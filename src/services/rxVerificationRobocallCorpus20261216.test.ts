/**
 * AFTER-HOURS RX-VERIFICATION ROBOCALLS, REPLAYED.
 *
 * Observatory `no-ivr:actionable_request_needs_ticket` (briefs of 2026-12-13
 * and 2026-12-14). Wayne ruled 2026-12-15 that a contact-lens retailer's
 * recorded prescription verification request on the no-IVR line gets no
 * ticket. The grader still failed them as "request may be lost": 2 in the 30
 * days to 2026-12-16. Each case is a real Hub `call_logs.id` with the
 * recording in the shape it was said; names and numbers are invented.
 * Transcripts never enter git.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

function grade(agentSlug: string, callerLines: string[], ticketNumber: string | null = null) {
  const transcript = [
    'AGENT: Thank you for calling Azul Vision. Our offices are currently closed. How may I assist you?',
    ...callerLines.flatMap((c) => [`CALLER: ${c}`, 'AGENT: I caught that. Anything else?']),
  ].join('\n');
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript,
    transferredToHuman: false,
    runtimeOutcome: 'caller_hangup',
    ticketNumber,
    agentSlug,
    totalTurns: callerLines.length * 2 + 1,
    interruptionCount: 0,
    truncationCount: 0,
    toolCallCount: 0,
    durationSeconds: 60,
    firstTranscriptDelayMs: 800,
    postTranscriptTailMs: 0,
    localDurationSeconds: 60,
    transcriptWindowSeconds: 60,
    durationMismatchRatio: null,
    durationMismatchFlag: false,
  } as AnyInput);
  return results.find((x: { grader: string }) => x.grader === 'actionable_request_needs_ticket') as { pass: boolean };
}

const ROBOCALLS: Array<[id: string, callerLines: string[]]> = [
  ['db9c8ab5-568e-4476-bc0b-44ba340d3db3', [
    'Leave a voicemail.',
    'Hello, this is 1-800-CONTACTS with a recorded prescription verification request for Pat Example, record number 1 2 3 4 5 6 7 8. If this call is disconnected, please contact us to let us know. Prescription left eye, one box, request to refill.',
  ]],
  ['03089896-d049-47df-bcc4-16a209697294', [
    'Info at lensdirect dot com with detailed information and reference number one two three four five. I am calling in regards to Sam Sample, request for a prescription refill, please send a message back.',
    'Press any key to repeat this message.',
  ]],
];

describe('no-IVR Rx-verification robocalls file nothing by design', () => {
  it.each(ROBOCALLS)('%s passes actionable_request_needs_ticket', (_id, callerLines) => {
    expect(grade('no-ivr', callerLines).pass).toBe(true);
  });

  it('a patient asking for a refill after hours with no ticket still fails', () => {
    expect(grade('no-ivr', ['I need a refill on my eye drops.', 'Please have the doctor send the prescription request to my pharmacy.']).pass).toBe(false);
  });

  it('a live patient who names the retailer still needs a ticket (Codex review)', () => {
    expect(grade('no-ivr', ['I ordered from LensDirect and I need a prescription refill.', 'Please have the doctor send the prescription request over.']).pass).toBe(false);
  });

  it('a live patient following up on a "prescription verification request" still needs a ticket (Codex review)', () => {
    expect(grade('no-ivr', ['I need a refill.', 'Please follow up on my prescription verification request.']).pass).toBe(false);
  });

  it('the same recording on a daytime lane is not covered by the ruling', () => {
    expect(grade('tech', ROBOCALLS[0][1]).pass).toBe(false);
  });
});
