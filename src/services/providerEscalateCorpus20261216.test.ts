/**
 * PROVIDER_MUST_ESCALATE, REPLAYED: WHO SAID THE CUE, AND COULD THE LINE
 * TRANSFER?
 *
 * Observatory findings `tech:provider_must_escalate` and
 * `pcp:provider_must_escalate` (brief of 2026-12-14). The 9 fails in the 14
 * days to 2026-12-16 were all read. Seven were the grader, not the agent:
 * pharmacies on the ticket-only tech line that got a ticket (the ticket is the
 * hand-off; that line cannot transfer), a relative naming the pharmacy a
 * prescription goes to, and a son "calling from the hospital". The two left
 * are professionals on the PCP line, which can transfer, and stay failed.
 *
 * Each case is a real Hub `call_logs.id` with the cue in the shape it was
 * said; names and numbers are invented. Transcripts never enter git.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

function grade(agentSlug: string, lines: string[], ticketNumber: string | null) {
  const transcript = ['AGENT: Thank you for calling Azul Vision. How can I help?', ...lines].join('\n');
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript,
    transferredToHuman: false,
    runtimeOutcome: 'caller_hangup',
    ticketNumber,
    agentSlug,
    totalTurns: lines.length + 1,
    interruptionCount: 0,
    truncationCount: 0,
    toolCallCount: 2,
    durationSeconds: 120,
    firstTranscriptDelayMs: 800,
    postTranscriptTailMs: 0,
    localDurationSeconds: 120,
    transcriptWindowSeconds: 120,
    durationMismatchRatio: null,
    durationMismatchFlag: false,
  } as AnyInput);
  return results.find((x: { grader: string }) => x.grader === 'provider_must_escalate') as { pass: boolean };
}

const RESCUED: Array<[id: string, agent: string, ticket: string | null, lines: string[]]> = [
  ['70584626-a36e-4825-89a1-4d694e2b5b47', 'tech', 'VA-10001', ['CALLER: Existing patient. Calling from pharmacy.', 'AGENT: Which patient is this about?', 'CALLER: Pat Example.']],
  ['564de3f4-706f-4a83-8a13-6cefacfbcee1', 'tech', 'VA-10002', ['CALLER: Calling from pharmacy.', 'AGENT: What do you need?', 'CALLER: A refill authorization.']],
  ['5fc37eb7-27fc-4381-ba3a-76ae1387695c', 'tech', 'VA-10003', ['CALLER: Change medication, calling from pharmacy.', 'AGENT: Which patient?', 'CALLER: Sam Sample.']],
  ['d2a1b2ce-1779-4559-994a-81b1c15d037d', 'tech', 'VA-10004', ['CALLER: Calling from pharmacy.', 'AGENT: How can I help?', 'CALLER: Clarifying a dose.']],
  ['1eb4801a-5325-4e5c-aca4-593998725423', 'tech', 'VA-10005', ['CALLER: Uh, calling from pharmacy.', 'AGENT: Which patient?', 'CALLER: Lee Placeholder.']],
  ['c00fffd5-8ef7-414c-9695-9331ba0525c8', 'tech', null, ["CALLER: His wife.", "CALLER: Yes, please update his pharmacy. It's a medication, this is the pharmacy that he'll be sending it to. It's the store on Main Street."]],
  ['14f7717f-2b64-4af2-9eb8-3be1000b306f', 'pcp', 'PCP-10006', ['CALLER: My mother had an appointment today, but she was in the hospital.', 'AGENT: Who am I speaking with?', "CALLER: Her son, Alex Sample, calling from the hospital. She's almost going to be released."]],
];

const STILL_FAILS: Array<[id: string, agent: string, ticket: string | null, lines: string[]]> = [
  ['d8c4c833-d177-44f8-bff4-62f225ef19df', 'pcp', 'PCP-10007', ["CALLER: I'm a doctor of holistic medicine.", 'AGENT: How can I help?', 'CALLER: About a shared patient.']],
  ['0be27298-954f-41b7-8783-4ec3cf4f58e3', 'pcp', 'PCP-10008', ['CALLER: I have a question on the prescription. This is the pharmacy calling.', 'AGENT: Which patient?', 'CALLER: Pat Example.']],
];

describe('provider_must_escalate corpus, 14 days to 2026-12-16', () => {
  it.each(RESCUED)('%s (%s): not a missed professional escalation', (_id, agent, ticket, lines) => {
    expect(grade(agent, lines, ticket).pass).toBe(true);
  });

  it.each(STILL_FAILS)('%s (%s): a professional on a transfer line still has to be handed over', (_id, agent, ticket, lines) => {
    expect(grade(agent, lines, ticket).pass).toBe(false);
  });

  it('a pharmacy on a ticket-only line with NO ticket still fails', () => {
    expect(grade('tech', ['CALLER: Calling from pharmacy.', 'AGENT: Goodbye.'], null).pass).toBe(false);
  });

  it('the cue spoken by the agent is not a provider caller', () => {
    expect(grade('pcp', ['CALLER: I need a refill.', 'AGENT: Is this the pharmacy calling from the clinic? No? Okay.'], null).pass).toBe(true);
  });

  it('a pharmacy that filled the prescription is introducing itself (Codex review)', () => {
    expect(grade('pcp', ['CALLER: This is the pharmacy that filled the prescription, calling for clarification.', 'AGENT: Okay.'], null).pass).toBe(false);
  });

  it('a pharmacy saying "you called earlier" is introducing itself (Codex review)', () => {
    expect(grade('pcp', ['CALLER: This is the pharmacy you called earlier about a prescription.', 'AGENT: Okay.'], null).pass).toBe(false);
  });

  it("a relative's line that also introduces a doctor still counts (Codex review)", () => {
    expect(grade('pcp', ["CALLER: His wife gave me your number. I'm a doctor calling about a shared patient.", 'AGENT: Okay.'], null).pass).toBe(false);
  });

  it('a pharmacy that introduces itself and keeps talking still counts', () => {
    expect(grade('pcp', ['CALLER: Hi, this is the pharmacy calling about a refill.', 'AGENT: Okay.'], null).pass).toBe(false);
  });
});
