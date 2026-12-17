/**
 * QUESTION_REPETITION, REPLAYED: THE 14 DAYS TO 2026-12-14.
 *
 * Observatory finding `question_repetition` (no-ivr and surgery on the
 * 2026-12-12 brief). Every call the grader failed in the 14 days to
 * 2026-12-14 was re-graded offline with the old and new reading of "which
 * topic does this line ask about" (136 fails; the offline replay reproduced
 * all 136). The new reading clears 15 and adds 3; every one of the 18 was
 * read by hand. The 15 cleared are a question about one thing counted
 * against another thing its preamble mentioned, or three different insurance
 * fields read as one question. The 3 added are real re-asks the old reading
 * missed. The other 121 are unchanged.
 *
 * Each case is a real Hub `call_logs.id`. The agent lines keep the SHAPE of
 * what was said on that call; names, numbers, drugs and ticket ids are
 * invented. Transcripts never enter git.
 */
import { describe, it, expect } from 'vitest';
import { classifyAsk, classifyAskedTopic } from './conversationLoopGuard';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';
const { callGradingService } = await import('./callGradingService');

type AnyInput = Parameters<typeof callGradingService.runDeterministicGraders>[0];

/** Agent lines with a caller answer between each, so none is a double capture. */
function transcript(agentLines: string[]): string {
  return agentLines.flatMap((l) => [`AGENT: ${l}`, 'CALLER: Okay.']).join('\n');
}

function grade(agentSlug: string, agentLines: string[]) {
  const results = callGradingService.runDeterministicGraders({
    callLogId: 'corpus',
    transcript: transcript(agentLines),
    transferredToHuman: false,
    ticketNumber: 'VA-10001',
    agentSlug,
    totalTurns: 10,
    interruptionCount: 0,
    truncationCount: 0,
    toolCallCount: 4,
    durationSeconds: 150,
    firstTranscriptDelayMs: 800,
    postTranscriptTailMs: 0,
    localDurationSeconds: 150,
    transcriptWindowSeconds: 150,
    durationMismatchRatio: null,
    durationMismatchFlag: false,
  } as AnyInput);
  const r = results.find((x: { grader: string }) => x.grader === 'question_repetition') as {
    pass: boolean;
    metadata?: { askCounts?: Record<string, number> };
  };
  return r;
}

const DOB = 'And may I please have your date of birth, starting with the month, then the day, then the year?';

/** Old reading failed these; they were not the same question three times. */
const CLEARED: Array<{ id: string; agent: string; lines: string[] }> = [
  {
    // The 2026-12-12 brief's no-ivr example: change insurance / plan name / member ID.
    id: '64e36029-5da1-4b06-ba43-a9453b2e8213',
    agent: 'no-ivr',
    lines: [
      'I see your appointment on Thursday at the Elm office. Are you looking to update the insurance we have on file for that visit?',
      'Understood. What is the name of your new insurance plan?',
      'Sample Health. Do you have a member ID number for it?',
    ],
  },
  {
    id: '721fa6aa-bb45-477b-b19b-6adff1fe30a7',
    agent: 'tech',
    lines: [
      'For the Dropazol, are you saying you need a new prescription because the coverage changed?',
      'Understood, a coverage issue on the Dropazol. Which doctor prescribed these for you?',
      'Your ticket number is VA-10001. It is marked urgent because of the Dropazol coverage change. Do you happen to remember the doctor?',
    ],
  },
  {
    id: '8b80d869-eba7-4b88-9434-f70a941d3dfd',
    agent: 'pcp',
    lines: [
      "And may I please have the patient's date of birth, starting with the month, then the day, then the year?",
      "I couldn't find a match for Pat Sample with that date of birth. Could you spell the last name for me?",
      "And may I please have the patient's date of birth, starting with the month, then the day, then the year?",
      "I couldn't find a match for Lee Example with that date of birth. Could you spell the last name for me?",
    ],
  },
  {
    id: 'aed2eb30-ad5f-416d-9597-89e2614fdbe5',
    agent: 'pcp',
    lines: [
      "And may I please have the patient's date of birth, starting with the month, then the day, then the year?",
      "And may I please have the patient's date of birth, starting with the month, then the day, then the year?",
      'I wasn\'t able to confirm Pat Sample with that date of birth. Could you double-check the spelling of the last name?',
    ],
  },
  {
    id: 'c6a53057-d1cd-4371-89ec-ee784d6108d3',
    agent: 'pcp',
    lines: [
      DOB,
      "I couldn't confirm your identity with that date of birth. Could you double-check that for me?",
      "I'm still not able to pull up a record under that name and date of birth. Could the spelling of your last name be different?",
    ],
  },
  {
    id: '3e7860b4-3c85-48bc-8a43-7c6a91a6b3ec',
    agent: 'tech',
    lines: [
      DOB,
      "I didn't quite catch that. Could you say your date of birth again, starting with the month, then the day, then the year?",
      "I wasn't able to confirm that identity from the name and date of birth alone. May I have a phone number on file for her?",
    ],
  },
  {
    id: '0df01b69-2758-4716-ab2b-ea92b7f7b1eb',
    agent: 'tech',
    lines: [
      DOB,
      "I didn't quite catch that. Could you say your date of birth again, starting with the month, then the day, then the year?",
      'Could you spell your last name for me, letter by letter? Then the date of birth again, month, day, and year.',
    ],
  },
  {
    id: '3e5c4ce4-13e9-4858-a1b5-405bb306cc54',
    agent: 'surgery',
    lines: [
      "May I please have the patient's date of birth, starting with the month, then the day, then the year?",
      "I didn't catch that. Could you say the date of birth again, starting with the month?",
      'I found Pat Sample, date of birth April first, nineteen fifty, at our Elm office. What insurance information do you need for this patient?',
    ],
  },
  {
    id: 'b6cf2d5c-73de-43d5-8e3c-b32e62d5f5d7',
    agent: 'records',
    lines: [
      DOB,
      "I didn't quite catch that. Could you say the date of birth again, starting with the month?",
      "I can't confirm it's his until I have his full name and date of birth. May I please have his last name?",
    ],
  },
  {
    id: '462ad280-0981-4b84-bed6-990778635af7',
    agent: 'pcp',
    lines: [
      "I searched for Pat Sample with that date of birth, and our system did not return a matching record. Is there anything else I can help with?",
      "And may I please have the patient's date of birth, starting with the month, then the day, then the year?",
      'For Lee Example, date of birth June first, nineteen fifty, there is an upcoming appointment on Wednesday at the Elm office. Please arrive fifteen minutes early. Is there anything else?',
    ],
  },
  {
    id: '2ceb1f06-c84a-45ac-94cd-10c3612e390f',
    agent: 'surgery',
    lines: [
      DOB,
      "I didn't quite catch that. Could you say your date of birth again, starting with the month?",
      'I appreciate your patience. I do have your name, date of birth, and phone number on file, and I can submit your follow-up about the missed call. The callback number I have is 555-0100 — is that the best number to reach you?',
    ],
  },
  {
    id: '757a2c8b-1901-484e-9bfd-909f89e10d5c',
    agent: 'surgery',
    lines: [
      DOB,
      "I still can't confirm that match. Could you give me the date of birth one more time, month, day, and year?",
      'I have your name and date of birth, Sam. What can I help you with today?',
    ],
  },
  {
    id: '29e986ac-cf8c-4bdd-a92a-2abd9ad3d110',
    agent: 'tech',
    lines: [
      'No open requests on file. Is the best number to reach you still 555-0100?',
      'Sorry, I lost you there. Is the best number to reach you still 555-0100?',
      'Your request is filed as ticket VA-10001. We used 555-0100 as your callback number. The clinical team will follow up with you. Is there anything else?',
    ],
  },
  {
    id: '327f437f-cbf0-4e11-ad8d-3b65ed1ad166',
    agent: 'npx-outreach',
    lines: [
      "You're booked for Monday at eleven AM with Dr. Sample at Sample Optometry. Their phone number is 555-0100. Your appointment with us on Thursday will be cancelled once we hang up. Is there anything else about this?",
      "You're booked for Monday at eleven AM with Dr. Sample at Sample Optometry. Their phone number is 555-0100. Your appointment with us on Thursday will be cancelled once we hang up. Is there anything else about this?",
      "You're booked for Monday at eleven AM with Dr. Sample at Sample Optometry. Their phone number is 555-0100. Your appointment with us on Thursday will be cancelled once we hang up. Is there anything else about this?",
    ],
  },
  {
    id: 'da27b5d6-d9f6-44f7-8a65-9010688a825d',
    agent: 'npx-outreach',
    lines: [
      "You're booked for Monday at nine AM with Dr Sample at Sample Optometry. Their phone number is 555-0100. Your appointment with us on Thursday will be cancelled once we hang up. Is there anything else about this?",
      "You're booked for Monday at nine AM with Dr Sample at Sample Optometry. Their phone number is 555-0100. Your appointment with us on Thursday will be cancelled once we hang up. Is there anything else about this?",
      "You're booked for Monday at nine AM with Dr. Sample at Sample Optometry. Their phone number is 555-0100. Your appointment with us on Thursday will be cancelled once we hang up. Is there anything else about this?",
    ],
  },
];

/** Real re-asks: the old reading missed or kept them, the new one must fail them. */
const STILL_FAIL: Array<{ id: string; agent: string; topic: string; lines: string[] }> = [
  {
    // The 2026-12-12 brief's surgery example: the callback number asked again after a "yes".
    id: '0f59d633-6b77-40ae-82bc-8f37b895d978',
    agent: 'surgery',
    topic: 'phone number',
    lines: [
      'Is 555-0100 the best number for them to reach you at?',
      'Is the number ending in 0100 the best one to reach you?',
      'Of course. I will slow down. Is the phone number ending in 0100 good for you?',
      'No problem. Your request is saved. Someone will call you at your phone number. Do you need me to repeat anything?',
    ],
  },
  {
    id: 'c5d174b0-7ad8-41ce-a3e0-dbe370a063fa',
    agent: 'records',
    topic: 'last name',
    lines: [
      'I heard Pat Sample. Could you spell the last name for me, letter by letter?',
      'Pat Sample Example. Could you spell the last name for me, letter by letter?',
      'Could you spell your last name for me, letter by letter? And her date of birth, starting with the month, then the day, then the year?',
    ],
  },
  {
    id: 'e765916c-aa2e-4376-a540-38e6efa07aa6',
    agent: 'records',
    topic: 'last name',
    lines: [
      'Could you spell your last name for me, letter by letter? And the date of birth, starting with the month, then the day, then the year?',
      "I caught Lee Example, is that the name of the person calling, or were you still spelling the patient's last name?",
      "Great, Lee Example. Could you spell the patient's last name one more time, letter by letter?",
    ],
  },
  {
    id: 'a8d148f1-9adb-4ebf-8939-0b0d251d7448',
    agent: 'tech',
    topic: 'provider',
    lines: [
      'Dropazol, got it. And which doctor prescribed it for him?',
      "No rush. Do you remember any part of the doctor's name?",
      "Your request is filed. I used the callback number ending in 0100. Do you happen to know the doctor's name after all, or should the team track it down?",
    ],
  },
];

describe('question_repetition corpus, 14 days to 2026-12-14', () => {
  for (const c of CLEARED) {
    it(`${c.id} (${c.agent}) is not the same question three times`, () => {
      expect(grade(c.agent, c.lines).pass).toBe(true);
    });
  }
  for (const c of STILL_FAIL) {
    it(`${c.id} (${c.agent}) asked for the ${c.topic} three times and still fails`, () => {
      const r = grade(c.agent, c.lines);
      expect(r.pass).toBe(false);
      expect(r.metadata?.askCounts?.[c.topic]).toBeGreaterThanOrEqual(3);
    });
  }
});

describe('classifyAskedTopic: the topic of the sentence that asks', () => {
  it('a question about the last name is not a date-of-birth ask because the preamble mentions one', () => {
    const line = "I couldn't find a match with that date of birth. Could you spell the last name for me?";
    expect(classifyAsk(line)).toBe('date of birth');
    expect(classifyAskedTopic(line)).toBe('last name');
  });

  it('a question with no topic of its own takes the sentence just before it', () => {
    expect(classifyAskedTopic("I didn't catch the last name. Could you spell it for me?")).toBe('last name');
    expect(classifyAskedTopic('I do still need your date of birth to pull up your record. What is it?')).toBe('date of birth');
  });

  it('a question that opens the floor is not about the sentence before it (Codex review)', () => {
    expect(classifyAskedTopic('I have your date of birth. Is there anything else?')).toBeNull();
    expect(classifyAskedTopic('I have your name and phone number on file. How can I help you today?')).toBeNull();
  });

  it('a later question with its own topic wins over an inherited one (Codex review)', () => {
    expect(classifyAskedTopic('I have your member ID. Can you hold? What is your date of birth?')).toBe('date of birth');
  });

  it('a statement two sentences back is not the topic', () => {
    expect(
      classifyAskedTopic('We used 555-0100 as your callback number. The team will follow up. Is there anything else?'),
    ).toBeNull();
  });

  it('statement-form asks still count', () => {
    expect(classifyAskedTopic('I need your date of birth on the ticket.')).toBe('date of birth');
  });

  it('the member ID is its own field, not the insurance asked again', () => {
    expect(classifyAskedTopic('Do you have a member ID number for it?')).toBe('member id');
    expect(classifyAskedTopic('What is the name of your insurance plan?')).toBe('insurance');
  });

  it("a doctor's title is not the end of a sentence", () => {
    expect(classifyAskedTopic('Was it Dr. Sample? Which doctor prescribed it?')).toBe('provider');
  });

  it('a line that does not ask has no topic', () => {
    expect(classifyAskedTopic('I have your name and date of birth.')).toBeNull();
  });
});
