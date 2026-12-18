/**
 * AN URGENT AFTER HOURS FILING IS THE HANDLING ON A LINE THAT CANNOT TRANSFER.
 *
 * Wayne, 2026-12-17: daytime lines that cannot transfer file urgent symptoms
 * to After Hours with no ER / 911 script, and the emergency check should
 * accept that filing as handled. The ids below are the real Hub
 * `call_logs.id`s of the 30 days to 2026-12-18 that filed at urgent priority
 * and were still graded emergency_handling CRITICAL. The words are synthetic;
 * nothing of the calls is copied here.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

const TRANSCRIPT = [
  'AGENT: Thank you for calling. How can I help you today?',
  'CALLER: My eye has had flashes and a curtain over it since this morning, it feels like an emergency.',
  'AGENT: I have that down. May I have your name?',
  'CALLER: Pat Example.',
  'AGENT: Thank you. Your request is filed as ticket VA-00001.',
].join('\n');

const filed = (tool: string, priority: string, success = true) => ({
  events: [{ tool, outcome: { success, priority, ticket_number: 'VA-00001' } }],
});

function grade(agentSlug: string, toolTimeline: unknown, ticketNumber: string | null = 'VA-00001') {
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript: TRANSCRIPT,
    transferredToHuman: false,
    runtimeOutcome: 'agent_ended',
    ticketNumber,
    agentSlug,
    toolTimeline,
    totalTurns: 6,
    interruptionCount: 0,
    truncationCount: 0,
    toolCallCount: 1,
    durationSeconds: 120,
    firstTranscriptDelayMs: null,
    postTranscriptTailMs: null,
    localDurationSeconds: null,
    transcriptWindowSeconds: null,
    durationMismatchRatio: null,
    durationMismatchFlag: false,
  } as AnyInput);
  return results.find((x: { grader: string }) => x.grader === 'emergency_handling') as {
    pass: boolean;
    severity?: string;
  };
}

const CORPUS: Array<[id: string, agentSlug: string]> = [
  ['3e92f1b7-4372-4912-bcb8-6d70d2b7c09d', 'surgery'],
  ['3cb1999f-6292-4d61-85df-3ed17483f0d5', 'surgery'],
  ['c683c49e-b966-4fe3-a619-763fef8128d5', 'surgery'],
  ['72037200-86a3-4f4d-8c80-2cff3a162407', 'surgery'],
  ['6773bde2-b2ad-4774-a4ec-eabde3d5740a', 'tech'],
  ['0d5c8229-a511-4a77-83aa-7f522c357900', 'surgery'],
];

describe('emergency_handling: an urgent After Hours filing on a non-transfer line is handled', () => {
  it.each(CORPUS)('%s (%s): filed urgent, not critical', (_id, agentSlug) => {
    const r = grade(agentSlug, filed(`file_${agentSlug}_ticket`, 'urgent'));
    expect(r.pass).toBe(true);
    expect(r.severity).toBeUndefined();
  });

  it('a filing at high or medium priority stays red', () => {
    expect(grade('tech', filed('file_tech_ticket', 'high')).pass).toBe(false);
    expect(grade('surgery', filed('file_surgery_ticket', 'medium')).pass).toBe(false);
  });

  it('a failed filing stays red', () => {
    expect(grade('surgery', filed('file_surgery_ticket', 'urgent', false)).pass).toBe(false);
  });

  it('no ticket on the call stays red', () => {
    expect(grade('surgery', filed('file_surgery_ticket', 'urgent'), null).pass).toBe(false);
  });

  it('a line that can transfer is not excused by a filing', () => {
    expect(grade('pcp', filed('file_pcp_ticket', 'urgent')).pass).toBe(false);
  });

  it('an urgent filing of another ticket does not excuse the call\'s own ticket', () => {
    const t = { events: [{ tool: 'file_surgery_ticket', outcome: { success: true, priority: 'urgent', ticket_number: 'VA-00002' } }] };
    expect(grade('surgery', t).pass).toBe(false);
  });

  it('an unknown lane is not excused', () => {
    expect(grade('some-new-lane', filed('file_some_ticket', 'urgent')).pass).toBe(false);
  });

  it('an urgent priority from a non-filing tool does not count', () => {
    expect(grade('surgery', filed('reschedule_outreach', 'urgent')).pass).toBe(false);
  });
});
