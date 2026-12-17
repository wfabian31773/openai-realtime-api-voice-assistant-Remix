/**
 * A TICKET WITH NO TRANSCRIPT IS NOT A TICKET WITH NO NAME.
 *
 * Observatory `tech:callback_fields_completeness` (brief of 2026-12-14). In the
 * 14 days to 2026-12-17 this check failed 9 calls CRITICAL; 5 of them had no
 * transcript in call_logs at all (record loss), so the check read "no name, no
 * phone, no reason" off an empty string while the filed ticket carried them.
 * The ids below are those real Hub `call_logs.id`s; nothing of the calls is
 * copied here.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

function grade(agentSlug: string, transcript: string, ticketNumber: string | null) {
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript,
    transferredToHuman: false,
    runtimeOutcome: null,
    ticketNumber,
    agentSlug,
    totalTurns: null,
    interruptionCount: null,
    truncationCount: null,
    toolCallCount: 6,
    durationSeconds: 180,
    firstTranscriptDelayMs: null,
    postTranscriptTailMs: null,
    localDurationSeconds: null,
    transcriptWindowSeconds: null,
    durationMismatchRatio: null,
    durationMismatchFlag: false,
  } as AnyInput);
  return results.find((x: { grader: string }) => x.grader === 'callback_fields_completeness') as {
    pass: boolean;
    severity?: string;
  };
}

const NO_TRANSCRIPT: Array<[id: string, agentSlug: string]> = [
  ['e69a8e29-99b0-4317-adca-df9f9a25b7b8', 'tech'],
  ['2fa54d26-7cfe-4afa-941a-b79060a48909', 'optical'],
  ['cccddf7c-ef70-484f-b0f5-fb05e981866b', 'tech'],
  ['b2c3626b-4bbe-40ff-82dc-80f39500ea49', 'tech'],
  ['44d554e7-2b6c-4405-9fc7-bcb4df211ab9', 'tech'],
];

describe('callback_fields_completeness does not judge a call with no transcript', () => {
  it.each(NO_TRANSCRIPT)('%s (%s): no critical for a lost transcript', (_id, agentSlug) => {
    const r = grade(agentSlug, '', 'VA-00001');
    expect(r.pass).toBe(true);
    expect(r.severity).toBeUndefined();
  });

  it('whitespace only is no transcript either', () => {
    expect(grade('tech', '  \n ', 'VA-00002').pass).toBe(true);
  });

  it('a recorded call whose caller never gave a name, number or reason still fails', () => {
    const transcript = [
      'AGENT: Thank you for calling Azul Vision. How can I help you today?',
      'CALLER: Hello?',
      'AGENT: I am here. How can I help?',
      'CALLER: Okay.',
    ].join('\n');
    const r = grade('tech', transcript, 'VA-00003');
    expect(r.pass).toBe(false);
  });

  it('no ticket is still not applicable', () => {
    expect(grade('tech', '', null).pass).toBe(true);
  });
});
