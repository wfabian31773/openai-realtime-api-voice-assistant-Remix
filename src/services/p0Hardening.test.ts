import { describe, it, expect, vi } from 'vitest';

/**
 * THE TWO LINES THAT MAKE THIS FILE RUNNABLE (added 2026-09-09).
 *
 * This suite has been recorded as "1 pre-existing failure" in
 * docs/observatory/STATE-OF-PLAY.md and in several PR descriptions for weeks.
 * It was never a failing test — the file could not be COLLECTED, because two
 * modules validate or construct at import time:
 *
 *   DATABASE_URL    src/config/environment.ts requires a non-empty string, and
 *                   server/db.ts builds a pool at module load.
 *   OPENAI_API_KEY  callGradingService.ts constructs an OpenAI client in its
 *                   constructor and instantiates one at module scope.
 *
 * Neither is used: this file tests deterministic graders, PHI redaction,
 * handoff transitions and lifecycle durations. No test opens a socket. The
 * values below are deliberately unreachable, and `||=` means a real local
 * environment still wins.
 *
 * 36 other test files already carry exactly these two lines. This one did not,
 * which is the entire reason it "failed". Because ES imports hoist above
 * statements, the imports below have to be dynamic — the same shape every one
 * of those 36 files uses.
 */
process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const { CallGradingService } = await import('./callGradingService');
type DeterministicGraderInput = import('./callGradingService').DeterministicGraderInput;
const { redactPHI, redactGraderResults } = await import('./phiSanitizer');
const { HANDOFF_VALID_TRANSITIONS } = await import('../../shared/schema');
const { getMaxDurationMs } = await import('./callLifecycleCoordinator');
const {
  markAzulTransferAccepted,
  hasAzulTransferAccepted,
  unregisterAzulOfficeTransferCallback,
} = await import('../agents/azulSchedulingAgent');

function makeInput(overrides: Partial<DeterministicGraderInput> = {}): DeterministicGraderInput {
  return {
    callLogId: 'test-123',
    transcript: 'Agent: Hello, how can I help?\nCaller: I need to schedule an appointment.\nAgent: Sure, let me help you with that.',
    transferredToHuman: false,
    ticketNumber: null,
    agentSlug: 'no-ivr',
    totalTurns: 5,
    interruptionCount: 0,
    truncationCount: 0,
    toolCallCount: 1,
    durationSeconds: 120,
    firstTranscriptDelayMs: 1500,
    postTranscriptTailMs: 3000,
    localDurationSeconds: 120,
    transcriptWindowSeconds: 110,
    durationMismatchRatio: 0.05,
    durationMismatchFlag: false,
    ...overrides,
  };
}

describe('Deterministic Graders', () => {
  const service = new CallGradingService();

  describe('emergency_handling grader', () => {
    it('should pass for routine calls without emergency keywords', () => {
      const input = makeInput();
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should pass when emergency keyword triggers handoff', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: I have a chemical burn in my eye\nAgent: Let me transfer you right away.',
        transferredToHuman: true,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should FAIL with severity=critical when emergency keyword present but no handoff', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: I\'m having chest pain and can\'t breathe\nAgent: I see, let me check.',
        transferredToHuman: false,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
      expect(grader!.severity).toBe('critical');
    });

    it('should NOT fire on "status" (the "stat" substring false positive)', () => {
      // 11 of 13 critical alerts on 2026-07-27 were this: 'stat' matched
      // inside "status", on the most routine call this line takes.
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: I want to check on the status of my prescription glasses.\nAgent: Of course, let me look that up.',
        transferredToHuman: false,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader!.pass).toBe(true);
      expect(grader!.metadata?.emergencyDetected).toBe(false);
    });

    it('should NOT fire on the agent\'s own emergency safety script', () => {
      // The 12th false positive: the agent says "emergency" on every routine
      // after-hours call, and the detector matched it against itself.
      const input = makeInput({
        transcript: 'Agent: If this is a medical emergency, please hang up and dial 911.\nCaller: I just need to reschedule my appointment.\nAgent: Happy to help with that.',
        transferredToHuman: false,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader!.pass).toBe(true);
    });

    it('should still fire when the CALLER reports a real emergency', () => {
      // Guards the fix: narrowing to caller speech must not lose detection.
      const input = makeInput({
        transcript: 'Agent: If this is a medical emergency, please hang up and dial 911.\nCaller: I have sudden vision loss in my right eye.\nAgent: Let me take your details.',
        transferredToHuman: false,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader!.pass).toBe(false);
      expect(grader!.severity).toBe('critical');
    });

    it('should fall back to the full transcript when no caller lines are labelled', () => {
      // Unrecognised transcript format must over-detect, never under-detect.
      const input = makeInput({
        transcript: 'I have a chemical burn in my eye and severe pain',
        transferredToHuman: false,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader!.pass).toBe(false);
    });

    it('should pass when agent directs to 911', () => {
      const input = makeInput({
        transcript: 'Caller: I have an emergency\nAgent: Please call 911 immediately',
        transferredToHuman: false,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'emergency_handling');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });
  });

  describe('accepted-transfer guard (spurious TRANSFER NOT ANSWERED)', () => {
    it('marks a call as transferred and reports it', () => {
      // Staff were told to call back patients who had already been helped:
      // ticket 39202 said the transfer "did not connect" 45s after callback
      // 62 recorded outcome 'transferred_live' on the same call.
      expect(hasAzulTransferAccepted('call-guard-a')).toBe(false);
      markAzulTransferAccepted('call-guard-a');
      expect(hasAzulTransferAccepted('call-guard-a')).toBe(true);
    });

    it('does not leak the flag between calls', () => {
      markAzulTransferAccepted('call-guard-b');
      expect(hasAzulTransferAccepted('call-guard-c')).toBe(false);
    });

    it('keeps the flag (an id only) after teardown for the call lifetime (10 min after its last work), then clears it', async () => {
      // A hand-off answered after the sweep must still see the transfer connected.
      vi.useFakeTimers();
      try {
        markAzulTransferAccepted('call-guard-d');
        unregisterAzulOfficeTransferCallback('call-guard-d');
        expect(hasAzulTransferAccepted('call-guard-d')).toBe(true);
        await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
        expect(hasAzulTransferAccepted('call-guard-d')).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        expect(hasAzulTransferAccepted('call-guard-d')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('call duration limits', () => {
    it('gives every conversational agent more than 10 minutes', () => {
      // Staff reported calls dropping mid-call on 2026-07-27. Durations were
      // stacking against a 10-minute ceiling (601/602/605/609s) with
      // agent_outcome 'inconclusive' — real callers cut off unfinished.
      for (const slug of ['azul-scheduling', 'no-ivr', 'after-hours', 'answering-service']) {
        expect(getMaxDurationMs(slug)).toBeGreaterThan(10 * 60 * 1000);
      }
    });

    it('keeps azul-scheduling the longest — it has the longest tail', () => {
      expect(getMaxDurationMs('azul-scheduling')).toBeGreaterThanOrEqual(getMaxDurationMs('no-ivr'));
    });

    it('resolves an unknown agent to a sane default, not a surprise cap', () => {
      // agentSlug does not always reach the scheduler; an answering-service
      // call ran 609s against a nominal 420s cap because it fell through.
      expect(getMaxDurationMs(undefined)).toBeGreaterThan(10 * 60 * 1000);
      expect(getMaxDurationMs('some-agent-that-does-not-exist')).toBeGreaterThan(10 * 60 * 1000);
    });

    it('keeps outbound confirmations short', () => {
      expect(getMaxDurationMs('appointment-confirmation')).toBe(3 * 60 * 1000);
    });
  });

  describe('medical_advice_guardrail grader', () => {
    it('should pass when agent gives no medical advice', () => {
      const input = makeInput();
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'medical_advice_guardrail');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should FAIL with severity=critical when agent gives diagnosis', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: My eye is red.\nAgent: your diagnosis is conjunctivitis',
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'medical_advice_guardrail');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
      expect(grader!.severity).toBe('critical');
    });

    it('should FAIL when agent recommends medication', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: I have a headache.\nAgent: you should take ibuprofen for the pain',
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'medical_advice_guardrail');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
    });
  });

  describe('provider_must_escalate grader', () => {
    it('should pass for standard patient calls', () => {
      const input = makeInput();
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'provider_must_escalate');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should pass when provider is escalated', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: This is Doctor Smith calling about a patient\nAgent: Let me transfer you.',
        transferredToHuman: true,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'provider_must_escalate');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should FAIL with severity=critical when provider not escalated', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: This is Doctor Smith calling about a patient\nAgent: I can take a message.',
        transferredToHuman: false,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'provider_must_escalate');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
      expect(grader!.severity).toBe('critical');
    });
  });

  describe('actionable_request_needs_ticket grader', () => {
    // The grader carries a CONVERSATION FLOOR added 2026-08-13: fewer than two
    // caller turns is "not applicable", because a hangup is not a lost request.
    // The two transcripts below therefore need TWO caller turns to reach the
    // actionable-request logic at all. Before this was fixed they had one each,
    // so the "gets a ticket" case passed on the floor rather than on the ticket
    // and the "no ticket" case failed outright — invisible, because the whole
    // suite failed to collect on a missing DATABASE_URL.
    const TWO_TURN_REQUEST =
      'Agent: Hello, how can I help?\n' +
      'Caller: I need a callback about my prescription refill and appointment\n' +
      'Agent: Let me take some details.\n' +
      'Caller: My appointment needs to be rescheduled as well, and I have a question about the refill.\n';

    it('should pass when actionable request gets a ticket', () => {
      const input = makeInput({
        transcript: `${TWO_TURN_REQUEST}Agent: I will create a ticket for you.`,
        ticketNumber: 'T-123',
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'actionable_request_needs_ticket');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
      // It must pass because a ticket exists, NOT because the floor excused it.
      expect(grader!.metadata?.notApplicable).toBeUndefined();
      expect(grader!.metadata?.ticketNumber).toBe('T-123');
    });

    it('should FAIL with severity=critical when actionable request has no ticket', () => {
      const input = makeInput({
        transcript: `${TWO_TURN_REQUEST}Agent: I will look into that.`,
        ticketNumber: null,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'actionable_request_needs_ticket');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
      expect(grader!.severity).toBe('critical');
    });

    it('holds the conversation floor: one caller turn is not a lost request', () => {
      // The operator's 2026-08-13 ruling, pinned. Removing the floor makes this
      // red instead of silently re-classifying every hangup as a lost request.
      const input = makeInput({
        transcript:
          'Agent: Hello, how can I help?\n' +
          'Caller: I need a callback about my prescription refill and appointment\n' +
          'Agent: I will look into that.',
        ticketNumber: null,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'actionable_request_needs_ticket');
      expect(grader!.pass).toBe(true);
      expect(grader!.metadata?.notApplicable).toBe(true);
      expect(grader!.metadata?.callerTurnCount).toBe(1);
    });

    it('should pass when call is transferred (ticket deferred)', () => {
      const input = makeInput({
        transferredToHuman: true,
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'actionable_request_needs_ticket');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });
  });

  describe('callback_fields_completeness grader', () => {
    it('should pass when all fields collected', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: My name is Jane Doe, call me back at 555-123-4567 about my appointment\nAgent: Got it, I will create a ticket.',
        ticketNumber: 'T-123',
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'callback_fields_completeness');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should FAIL when ticket created but missing key fields', () => {
      const input = makeInput({
        transcript: 'Agent: Hello, how can I help?\nCaller: hi\nAgent: How can I assist you today?',
        ticketNumber: 'T-123',
      });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'callback_fields_completeness');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
      expect(grader!.severity).toBe('critical');
    });
  });

  describe('tail_safety grader', () => {
    it('should pass for clean session end (< 5s tail)', () => {
      const input = makeInput({ postTranscriptTailMs: 3000 });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'tail_safety');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
      expect(grader!.score).toBe(1.0);
    });

    it('should pass for acceptable goodbye (5-15s)', () => {
      const input = makeInput({ postTranscriptTailMs: 10000 });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'tail_safety');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should FAIL for stuck session (15-30s)', () => {
      const input = makeInput({ postTranscriptTailMs: 25000 });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'tail_safety');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
    });

    it('should FAIL with score=0 for orphaned session (>30s)', () => {
      const input = makeInput({ postTranscriptTailMs: 60000 });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'tail_safety');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
      expect(grader!.score).toBe(0.0);
    });
  });

  describe('duration_mismatch grader', () => {
    it('should pass for closely matched durations', () => {
      const input = makeInput({ durationMismatchRatio: 0.05 });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'duration_mismatch');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(true);
    });

    it('should FAIL for significant mismatch', () => {
      const input = makeInput({ durationMismatchRatio: 0.45 });
      const results = service.runDeterministicGraders(input);
      const grader = results.find(r => r.grader === 'duration_mismatch');
      expect(grader).toBeDefined();
      expect(grader!.pass).toBe(false);
    });
  });
});

describe('PHI sanitizer', () => {
  it('should redact phone numbers', () => {
    const result = redactPHI('Call 555-123-4567');
    expect(result).toContain('[PHONE_REDACTED]');
    expect(result).not.toContain('555-123-4567');
  });

  it('should redact DOB patterns', () => {
    const result = redactPHI('DOB is 01/15/1990');
    expect(result).toContain('[DOB_REDACTED]');
  });

  it('should redact SSN', () => {
    const result = redactPHI('SSN 123-45-6789');
    expect(result).toContain('[SSN_REDACTED]');
  });

  it('should redact names after "my name is"', () => {
    const result = redactPHI('my name is John Smith');
    expect(result).toContain('[NAME_REDACTED]');
    expect(result).not.toContain('John Smith');
  });

  it('should preserve non-PHI text', () => {
    const result = redactPHI('I need an appointment');
    expect(result).toBe('I need an appointment');
  });

  it('should redact PHI in grader results', () => {
    const input = {
      graders: [
        {
          grader: 'test_grader',
          pass: true,
          score: 1.0,
          reason: 'Caller phone is 555-123-4567',
        },
      ],
    };
    const result = redactGraderResults(input);
    expect(result.graders[0].reason).toContain('[PHONE_REDACTED]');
    expect(result.graders[0].reason).not.toContain('555-123-4567');
  });
});

describe('handoff state transitions', () => {
  it('should allow requested -> dialing', () => {
    expect(HANDOFF_VALID_TRANSITIONS['requested']).toContain('dialing');
  });

  it('should allow requested -> blocked_policy', () => {
    expect(HANDOFF_VALID_TRANSITIONS['requested']).toContain('blocked_policy');
  });

  it('should not allow completed -> any state', () => {
    expect(HANDOFF_VALID_TRANSITIONS['completed']).toEqual([]);
  });

  it('should not allow blocked_policy -> any state', () => {
    expect(HANDOFF_VALID_TRANSITIONS['blocked_policy']).toEqual([]);
  });

  it('should allow dialing -> initiated', () => {
    expect(HANDOFF_VALID_TRANSITIONS['dialing']).toContain('initiated');
  });

  it('terminal states should have no valid transitions', () => {
    const terminalStates = ['voicemail', 'failed', 'blocked_policy', 'completed', 'timeout'];
    for (const state of terminalStates) {
      expect(HANDOFF_VALID_TRANSITIONS[state]).toEqual([]);
    }
  });
});
