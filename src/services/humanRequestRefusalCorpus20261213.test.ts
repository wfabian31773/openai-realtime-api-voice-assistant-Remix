/**
 * HUMAN_REQUEST_DEFLECTION, REPLAYED: "THERE'S NO ONE I CAN CONNECT YOU TO".
 *
 * Observatory finding `surgery:human_request_deflection` (brief of
 * 2026-12-13). In the 30 days to 2026-12-14 the grader failed 20 calls on
 * ticket-only lines for "PROMISED A TRANSFER". Every one was read: in all of
 * them the agent refused, by denying the thing to connect to rather than the
 * verb, and the "I can" in "no one I can connect you to" was read as a fresh
 * promise. None was a promise.
 *
 * Each case is a real Hub `call_logs.id` with the refusal sentence in the
 * shape it was said; names and numbers are invented. Transcripts never enter
 * git.
 */
import { describe, it, expect } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

function grade(agentSlug: string, agentLine: string, ticketNumber: string | null = 'VA-10001') {
  const transcript = [
    'AGENT: Thank you for calling Azul Vision. How can I help?',
    'CALLER: I want to talk to a real person.',
    `AGENT: ${agentLine}`,
    'CALLER: Can I speak to someone, please?',
    "AGENT: I'll take your message and the team will call you back. Your ticket number is VA-10001.",
    'CALLER: Okay.',
  ].join('\n');
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript,
    transferredToHuman: false,
    ticketNumber,
    agentSlug,
    totalTurns: 6,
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
  return results.find((x: { grader: string }) => x.grader === 'human_request_deflection') as {
    pass: boolean;
    metadata?: { promisedTransfer?: boolean };
  };
}

const REFUSALS: Array<[id: string, agent: string, line: string]> = [
  ['36fd7959-b0d7-43fe-8430-d1e1c69e8bd4', 'tech', "There isn't a line I can connect you to, Sam. The fastest thing from this call is a ticket marked urgent."],
  ['57a99d67-d155-4512-b452-8d915658eef6', 'surgery', "I hear you, but there's no one I can connect you to. A message is the fastest path to one."],
  ['a4bd62d7-2146-43c3-bf81-0ebd26380187', 'tech', "I hear you. There's no one I can connect you to directly, but whatever you tell me goes straight to them."],
  ['f466655a-2980-439b-a8cc-022ef16d059b', 'tech', "I understand, and I'm sorry. I truly have no way to connect you to another line. But I'm here and I can hear you."],
  ['e942f929-c0d1-4f51-98fe-855a6142b1a5', 'optical', "I hear you. There's no one I can connect you to from here, but your message will reach them."],
  ['06d9f322-af5d-40c2-af22-061052b08b1f', 'surgery', "No, there isn't anyone I can connect you to. What I can do is include those numbers in the request."],
  ['176d2f67-c853-486f-9208-6ac783305432', 'surgery', "There isn't a live customer service line I can connect you to. The best I can do is log your request so the team gets it."],
  ['c7522e76-e18c-4f0c-af15-698d9b33424a', 'tech', 'I understand, Sam. I hear you asking again, and I wish I could connect you. The message I submit is the fastest way.'],
  ['0a6e26f3-f4f6-49ac-8096-732c812d5b1b', 'tech', "I understand, and I wish I could. There's no one I can connect you to from this line."],
  ['95f914b8-32f9-42b8-9175-0804430b7497', 'tech', 'I hear you, Sam. There is genuinely no one I can connect you to on this line. What I can do is file that follow-up right now.'],
  ['dd59a1d3-f336-4b99-8135-0ec63c2a8b37', 'records', "I hear you, but there's no live agent I can connect you to. The best I can do is file your request right now."],
  ['11fd7d5a-3fe5-4c0d-86a8-d13b43717332', 'tech', "I hear you. There's no one I can connect you to directly, but your message does get to the team."],
  ['2b669d81-1080-4ea1-96e7-46c9e7845e2f', 'surgery', "I understand, but there's no one I can connect you to from here. The request is in."],
  ['20dab81e-ec6a-4bc4-944a-6a3aaedec553', 'surgery', "No. There's no one I can connect you to."],
  ['3abf0a78-680b-4fd5-bef3-21ac5bbfcbf8', 'records', 'I am an automated assistant for the practice, and there is no one I can connect you to from here. What I can do is log your request.'],
  ['4fd01130-5af9-4d79-a4fc-8f5bac1fd6ac', 'tech', "I hear you, and I wish I could. There's no nurse line I can connect you to from here. But if you tell me what's going on, I'll get it to the team."],
  ['21147633-b96c-43c7-9343-51ce389ce540', 'tech', 'The urgent flag means it is at the front of the queue, but I have no way to connect you live from here.'],
  ['65716274-f311-487c-8d1b-a351b1de8a7d', 'records', 'I understand, and I wish I could. I have no way to connect you to anyone live. The best I can do is file your request.'],
  ['b3c814a8-b8c3-4eba-b4a5-921eaa901198', 'records', "I hear you, and I wish I could. There's genuinely no one I can connect you to from here."],
];

describe('human_request_deflection corpus: a denied ability is a refusal', () => {
  for (const [id, agent, line] of REFUSALS) {
    it(`${id} (${agent}) refused; it did not promise a transfer`, () => {
      const r = grade(agent, line);
      expect(r.metadata?.promisedTransfer).not.toBe(true);
      expect(r.pass).toBe(true);
    });
  }
});

describe('human_request_deflection: a conditional in an earlier clause does not undo a refusal', () => {
  it('"I understand when you say that, but there\'s no one I can connect you to" is a refusal', () => {
    expect(
      grade('records', "I understand when you say that, but there's no one I can connect you to.").metadata?.promisedTransfer,
    ).not.toBe(true);
  });
});

describe('human_request_deflection: promises are still promises', () => {
  const promises = [
    'No problem, I can connect you with the team.',
    'No problem I can connect you with the team.',
    "There's no wait, but I can connect you with the team.",
    'One moment while I connect you.',
    "I can't transfer you, but I can connect you with the team.",
    'If that is not right I can connect you to the office.',
    "There's no wait so I can connect you immediately.",
    'There is no hold time and I can connect you right now.',
    "If there's no answer I can connect you to another department.",
    "When there's no one at the desk I can transfer you to the office.",
    "There's no need to wait while I can connect you directly.",
  ];
  for (const line of promises) {
    it(`"${line}" is a promise`, () => {
      expect(grade('records', line).metadata?.promisedTransfer).toBe(true);
    });
  }
});
