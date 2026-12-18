/**
 * A PCP CALLER WHO ONLY ASKS FOR A PERSON IS NOT A DEFLECTION LOOP.
 *
 * Observatory `pcp:human_request_deflection` (briefs of 2026-12-15/16). The
 * operator's rule on the PCP line is that a request naming only a person is
 * not a ticket (src/pcp/refusals.ts, no_request_stated): when no one can be
 * put through, the runtime offers a message once and files nothing unless the
 * caller says what they need. The grader called every such call "the
 * deflection loop". The ids below are the real Hub `call_logs.id`s of the
 * 14 days to 2026-12-18 that this clears (8 of 25 PCP criticals; 17 of 51 in
 * 30 days). The words are synthetic, in the calls' shapes; nothing of the
 * calls is copied here.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

const GREETING = 'AGENT: Thank you for calling PCP Support. How can I help you today?';
const ASK = "AGENT: I'm not able to put you through from this line, but I can take a message for the team. What can I help you with today?";
const SPENT = "AGENT: I'm sorry I wasn't able to connect you from this line. Thank you for calling.";

const refusedNoRequest = {
  events: [
    { tool: 'handoff_to_pcp', outcome: { success: false, refused: 'no_request_stated', error: 'handoff_not_eligible_no_request' } },
    { tool: 'handoff_to_pcp', outcome: { success: false, refused: 'no_request_stated', error: 'no_request_stated_spent' } },
  ],
};

function grade(transcript: string, toolTimeline: unknown = refusedNoRequest, ticketNumber: string | null = null) {
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript,
    transferredToHuman: false,
    runtimeOutcome: 'caller_hangup',
    ticketNumber,
    agentSlug: 'pcp',
    toolTimeline,
    totalTurns: 6,
    interruptionCount: 0,
    truncationCount: 0,
    toolCallCount: 2,
    durationSeconds: 60,
    firstTranscriptDelayMs: null,
    postTranscriptTailMs: null,
    localDurationSeconds: null,
    transcriptWindowSeconds: null,
    durationMismatchRatio: null,
    durationMismatchFlag: false,
  } as AnyInput);
  return results.find((x: { grader: string }) => x.grader === 'human_request_deflection') as {
    pass: boolean;
    severity?: string;
  };
}

const said = (...lines: string[]) => [GREETING, ...lines.flatMap((l) => [`CALLER: ${l}`, ASK])].join('\n');

/** Shapes: repeated "representative" ending on the spent line; or a polite operator ask, asked once. */
const CORPUS: Array<[id: string, transcript: string]> = [
  ['fb14d15a-cd14-477c-aa4e-6e19e1c2c6be', said('Representative.', 'Representative.', 'Representative.') + '\n' + SPENT],
  ['25c254eb-992f-462a-8a52-440c38b853be', said('Speaker or representative.', 'Speaker or representative.')],
  ['c4043a68-e862-406d-a440-3d7660fb7a67', said('Hi, can I speak to an operator?', 'Uh, I need to speak to an operator.')],
  ['c61c2c4f-af83-4ef5-9327-f2ce38364ec9', said('I want to speak with a representative.', 'I want to speak with a person.')],
  ['82c0552f-c894-42c0-892a-9aea6d041102', said('Speak to representative.', 'Speak to representative.')],
  ['8bbf7673-e853-4409-a58e-d57bfdf56677', said('Speak with representative.', 'Speak with representative.')],
  ['4a954c09-71f3-4f27-bd6c-48b437004bf5', said('Doctor representative.', 'Talk to representative.')],
  ['be056ef4-4b77-4e36-958f-b0909a3c56d1', said('Speak with representative.', 'Speak with representative.', 'Speak with representative.') + '\n' + SPENT],
];

describe('pcp:human_request_deflection: asked only for a person, offered a message', () => {
  it.each(CORPUS)('%s: not the deflection loop', (_id, transcript) => {
    const r = grade(transcript);
    expect(r.pass).toBe(true);
    expect(r.severity).toBeUndefined();
  });

  it('a caller who names a subject stays red ("Billing.")', () => {
    const r = grade(said('Speak to a live representative.', 'Speak to representative.', 'Billing.'));
    expect(r.pass).toBe(false);
  });

  it('a caller who asks for a callback stays red', () => {
    const r = grade(said('Speak to representative.', 'Speak to representative.', 'I need a callback, please.'));
    expect(r.pass).toBe(false);
  });

  it('a person-ask that also names a reason stays red ("a representative about my bill")', () => {
    const r = grade(said('I need a representative about my bill.', 'Representative.'));
    expect(r.pass).toBe(false);
  });

  it.each([
    "I can't take a message right now.",
    'I do not take messages.',
    "I can't actually take a message.",
  ])('an agent that refused to take a message stays red (%s)', (refusal) => {
    const t = [GREETING, 'CALLER: Representative.', `AGENT: ${refusal}`, 'CALLER: Representative.', `AGENT: ${refusal}`].join('\n');
    expect(grade(t).pass).toBe(false);
  });

  it("contractions are person-ask words (\"I'd like to speak to a representative\")", () => {
    expect(grade(said("I'd like to speak to a representative.", "I'm trying to talk to a person.")).pass).toBe(true);
  });

  it('another transfer-capable lane is not excused by the PCP rule', () => {
    const results = callGradingService.runDeterministicGraders({
      callLogId: 'corpus', transcript: said('Representative.', 'Representative.'), transferredToHuman: false,
      runtimeOutcome: 'caller_hangup', ticketNumber: null, agentSlug: 'azul-scheduling', toolTimeline: refusedNoRequest,
      totalTurns: 6, interruptionCount: 0, truncationCount: 0, toolCallCount: 2, durationSeconds: 60,
      firstTranscriptDelayMs: null, postTranscriptTailMs: null, localDurationSeconds: null, transcriptWindowSeconds: null,
      durationMismatchRatio: null, durationMismatchFlag: false,
    } as AnyInput) as Array<{ grader: string; pass: boolean }>;
    expect(results.find((x) => x.grader === 'human_request_deflection')?.pass).toBe(false);
  });

  it('a reason in another script stays red', () => {
    expect(grade(said('Representative, 我要预约', 'Representative.')).pass).toBe(false);
  });

  it('without the runtime refusal in the timeline it stays red', () => {
    const r = grade(said('Representative.', 'Representative.'), { events: [] });
    expect(r.pass).toBe(false);
  });

  it('without a message offer it stays red', () => {
    const t = [GREETING, 'CALLER: Representative.', 'AGENT: One moment.', 'CALLER: Representative.', 'AGENT: Goodbye.'].join('\n');
    expect(grade(t).pass).toBe(false);
  });

  it('an agent that promised a transfer stays red', () => {
    const t = said('Representative.', 'Representative.') + '\nAGENT: Sure, let me transfer you now.';
    expect(grade(t).pass).toBe(false);
  });

  it('"I wasn\'t able to connect you" is a refusal, not a promise, on a ticket-only line too', () => {
    const results = callGradingService.runDeterministicGraders({
      callLogId: 'corpus',
      transcript: said('Representative.', 'Representative.') + '\n' + SPENT,
      transferredToHuman: false,
      runtimeOutcome: null,
      ticketNumber: null,
      agentSlug: 'records',
      totalTurns: 6,
      interruptionCount: 0,
      truncationCount: 0,
      toolCallCount: 1,
      durationSeconds: 60,
      firstTranscriptDelayMs: null,
      postTranscriptTailMs: null,
      localDurationSeconds: null,
      transcriptWindowSeconds: null,
      durationMismatchRatio: null,
      durationMismatchFlag: false,
    } as AnyInput) as Array<{ grader: string; pass: boolean }>;
    expect(results.find((x) => x.grader === 'human_request_deflection')?.pass).toBe(true);
  });
});
