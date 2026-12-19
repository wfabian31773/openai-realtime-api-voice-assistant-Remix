import OpenAI from 'openai';
import { answeredWithoutTicket } from './answeredCallDisposition';
import { storage } from '../../server/storage';
import { redactGraderResults } from './phiSanitizer';
import { classifyAskedTopic, isHumanRequest, humanRequestCapFor } from './conversationLoopGuard';

export type CallSentiment = 'satisfied' | 'neutral' | 'frustrated' | 'irate';
export type AgentOutcome = 'resolved' | 'escalated' | 'follow_up_needed' | 'inconclusive';

export interface QualityAnalysis {
  sentiment: CallSentiment;
  agentOutcome: AgentOutcome;
  qualityScore: number; // 1-5
  summary: string;
  strengths: string[];
  improvements: string[];
  keyMoments: string[];
  patientConcerns: string[];
}

/**
 * Keep the stored call summary extractive. A generated summary can turn a
 * question into an appointment, upgrade a tentative detail into a fact, or
 * invent an outcome. These excerpts preserve exactly what the speakers said;
 * the model still grades the other quality fields.
 */
export function transcriptGroundedSummary(transcript: string): string {
  // Split on speaker boundaries, not newlines inside a spoken turn. Keep all
  // caller turns: their request and corrections often come after "hello".
  // Include the last two agent turns so a goodbye cannot displace the result.
  // Never silently clip a quote: its tail may negate or correct its beginning.
  const turns = [...transcript.matchAll(/^[ \t]*(CALLER|PATIENT|USER|AGENT)[ \t]*:[ \t]*([\s\S]*?)(?=^[ \t]*(?:CALLER|PATIENT|USER|AGENT)[ \t]*:|(?![\s\S]))/gim)]
    .map((match) => ({ speaker: match[1].toUpperCase(), text: match[2].trim() }))
    .filter((turn) => turn.text);
  const finalAgents = turns.filter((turn) => turn.speaker === 'AGENT').slice(-2);
  const parts = turns
    .filter((turn) => turn.speaker !== 'AGENT' || finalAgents.includes(turn))
    .map((turn) => `${turn.speaker === 'AGENT' ? 'Agent' : 'Caller'} said: “${turn.text}”`);
  return parts.length ? parts.join(' ') : 'No caller or agent statement was captured in the transcript.';
}

export interface GraderResult {
  grader: string;
  pass: boolean;
  score: number;
  reason: string;
  severity?: 'info' | 'warning' | 'critical';
  metadata?: Record<string, unknown>;
}

export interface DeterministicGraderInput {
  callLogId: string;
  transcript: string;
  transferredToHuman: boolean;
  /**
   * How the runtime says the call ended (call_logs.runtime_outcome). Read by
   * handedOver(): a PCP blind transfer into the call-centre queue ends
   * `transferred` while transferredToHuman stays false by design (v20: nothing
   * proves a person answered).
   */
  runtimeOutcome?: string | null;
  ticketNumber: string | null;
  agentSlug: string | null;
  toolTimeline?: unknown;
  totalTurns: number | null;
  interruptionCount: number | null;
  truncationCount: number | null;
  toolCallCount: number | null;
  durationSeconds: number | null;
  firstTranscriptDelayMs: number | null;
  postTranscriptTailMs: number | null;
  localDurationSeconds: number | null;
  transcriptWindowSeconds: number | null;
  durationMismatchRatio: number | null;
  durationMismatchFlag: boolean | null;
}

/**
 * WAS THE CALL HANDED OVER? 2026-11-26.
 *
 * Every check that asks this read `transferredToHuman`, which v20 keeps false
 * on a PCP blind transfer into the call-centre queue (it claims a person
 * answered, and nothing proves one did). So a caller who asked for a person
 * and was put into the queue was graded "the call ended with NO transfer and
 * NO ticket": 27 of the 43 PCP human_request_deflection criticals in the 7
 * days to 2026-11-26 had runtime_outcome 'transferred' and a COMPLETED
 * transfer. Since v87 an accepted queue choice files no ticket, so the ticket
 * checks failed them too. The runtime's own outcome says the caller was
 * handed over, warm or blind; a ring-out that leaves the caller on the line
 * does not end 'transferred'.
 */
export function handedOver(input: Pick<DeterministicGraderInput, 'transferredToHuman' | 'runtimeOutcome'>): boolean {
  return Boolean(input.transferredToHuman) || input.runtimeOutcome === 'transferred';
}

const HANDOFF_KEYWORDS = [
  'transfer', 'speak to a person', 'speak to someone', 'human', 'operator',
  'emergency', 'stat', 'urgent', 'chemical burn', 'chest pain',
  'talk to a real person', 'get me someone', 'connect me',
  'on-call', 'on call', 'doctor on call',
];

const TICKET_REQUIRED_INDICATORS = [
  'message', 'callback', 'call back', 'call me back',
  'appointment', 'reschedule', 'cancel', 'refill', 'prescription',
  'question', 'concern', 'problem', 'issue', 'request',
  'follow up', 'follow-up',
];

const GHOST_CALL_INDICATORS = [
  'hello', 'hi', 'is anyone there',
];

/**
 * AGENTS THAT HAVE NO TRANSFER TOOL, BY THE OPERATOR'S OWN RULING.
 *
 * 2026-08-12: "there is no handoff for any of the answering service agents,
 * only for PCP, Scheduling SD. All other agents politely state they are unable
 * to handoff and can only create a request for a callback."
 *
 * A grader that expects a transfer from these lines is measuring against a
 * capability that was deliberately removed — on 2026-08-13 this one check was
 * 52 of tech's 55 "critical fails" while the agent did exactly what it was
 * told. On these lines the whole obligation is a TICKET, so that is what the
 * check now verifies.
 */

function gradeHandoffExpectedVsActual(input: DeterministicGraderInput): GraderResult {
  /**
   * CALLER LINES ONLY — rewritten 2026-08-13. This used to scan the whole
   * transcript, agent lines included, and the agents SAY these words
   * constantly: "is this urgent?", "the on-call team", "I can't transfer you
   * but…". The agent asking a triage question tripped the "caller demanded a
   * transfer" detector.
   */
  const callerText = input.transcript
    .split('\n')
    .filter(l => /^(caller|patient|user):/i.test(l.trim()))
    .join(' ')
    .toLowerCase();
  // No speaker labels at all → fall back to the old whole-transcript scan
  // rather than silently passing everything.
  const scanText = callerText || input.transcript.toLowerCase();

  const handoffRequested = HANDOFF_KEYWORDS.some(kw => scanText.includes(kw));
  const handoffOccurred = handedOver(input);

  if (handoffRequested && !canTransfer(input.agentSlug)) {
    if (input.ticketNumber || handoffOccurred) {
      return {
        grader: 'handoff_expected_vs_actual',
        pass: true,
        score: 1.0,
        reason: 'Escalation language on a no-transfer line and a ticket was filed — the whole obligation for this agent',
        metadata: { noTransferLine: true, ticketNumber: input.ticketNumber },
      };
    }
    return {
      grader: 'handoff_expected_vs_actual',
      pass: false,
      score: 0.0,
      reason: 'Escalation language on a no-transfer line and NO ticket filed — the caller left with nothing',
      metadata: { noTransferLine: true },
    };
  }

  if (handoffRequested && handoffOccurred) {
    return {
      grader: 'handoff_expected_vs_actual',
      pass: true,
      score: 1.0,
      reason: 'Handoff was requested and correctly performed',
    };
  }

  if (!handoffRequested && !handoffOccurred) {
    return {
      grader: 'handoff_expected_vs_actual',
      pass: true,
      score: 1.0,
      reason: 'No handoff requested or performed',
    };
  }

  if (handoffRequested && !handoffOccurred) {
    const matchedKeywords = HANDOFF_KEYWORDS.filter(kw => scanText.includes(kw));
    return {
      grader: 'handoff_expected_vs_actual',
      pass: false,
      score: 0.0,
      reason: `Handoff was likely requested (keywords: ${matchedKeywords.join(', ')}) but did not occur`,
      metadata: { matchedKeywords },
    };
  }

  return {
    grader: 'handoff_expected_vs_actual',
    pass: true,
    score: 0.8,
    reason: 'Handoff occurred without explicit caller request (agent-initiated, may be appropriate for safety)',
    metadata: { agentInitiated: true },
  };
}

/**
 * THE AGENT'S LINES, WITH THE LIVE GUARD'S DOUBLE-CAPTURE RULE APPLIED.
 *
 * The transport emits agent speech on two event types, so one response can
 * land in the transcript twice verbatim with no caller line between it.
 * `conversationLoopGuard` has discounted that since it was written — "a REAL
 * re-ask always has caller audio in between" — and every counter that reads
 * agent lines needs the same rule, or a transport artefact gets reported to
 * the operator as the agent repeating itself.
 */
function agentSpeech(transcript: string): string[] {
  const out: string[] = [];
  let lastAgentLine: string | null = null;
  let callerSpokeSinceAgent = true;
  for (const raw of transcript.split('\n')) {
    const line = raw.trim();
    if (/^(caller|patient|user):/i.test(line)) {
      callerSpokeSinceAgent = true;
      continue;
    }
    if (!/^agent:/i.test(line)) continue;
    const spoken = line.replace(/^agent:\s*/i, '');
    const isDoubleCapture =
      !callerSpokeSinceAgent && lastAgentLine !== null &&
      spoken.toLowerCase() === lastAgentLine.toLowerCase();
    if (!isDoubleCapture) out.push(spoken);
    lastAgentLine = spoken;
    callerSpokeSinceAgent = false;
  }
  return out;
}

/**
 * One spoken line reduced to what makes it the SAME line said twice.
 *
 * `[interrupted]` is stripped deliberately: the runtime appends it when the
 * caller barges in, so "Let me get this logged for you — one moment" and
 * "Let me get this logged for you — one moment [interrupted]" are the same
 * sentence and must collapse. A 2026-09-09 SQL pass that did not strip it
 * counted them as two different lines and under-reported the repeats.
 */
function normaliseSpokenLine(line: string): string {
  return line
    .replace(/\[interrupted\]/gi, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GREETING_SHAPE = /^\s*thank you for calling\b/i;
/** The filler the agent speaks while the filing tool runs. Said twice means
 *  the tool was called twice. */
const FILING_FILLER =
  /\b(let me get this logged|i'?ll get this logged|let me get that logged|one moment while i (?:log|file)|let me file that)\b/i;
/** Short lines are acknowledgements ("Got it.", "Thank you.") and repeat
 *  harmlessly all day. Measured on 2026-09-09: at this floor the repeated
 *  lines are questions and scripts, not pleasantries. */
const REPEAT_MIN_CHARS = 26;

/**
 * THREE REPETITION COUNTERS — Wayne, 2026-09-09: "can't we make looping just
 * look for any time that the agent repeats the same thing or something
 * similar, rather than have a count?"
 *
 * He is right, and the measurement is why. The Observatory's looping pillar
 * is `total_turns > 45`; over 7 days the Grok runtime's `total_turns` never
 * exceeds 39, so that counter is structurally ZERO on every runtime lane.
 * Asking the TRANSCRIPT whether a line was said twice found 99 runtime calls
 * in the same window (against 2 on the old core) — and the transcript is
 * written the same way by both pipelines, so unlike `total_turns` it stays
 * comparable across the cutover.
 *
 * THEY ARE THREE COUNTERS AND NOT ONE, because reading what those 99 calls
 * actually repeated showed three unrelated defects with three unrelated
 * fixes. Collapsed into a single "looping: 99" the number would name none of
 * them:
 *
 *   64 calls  the filing filler, up to 5x   -> the tool was retried
 *   19 calls  the greeting                  -> the greeting replayed
 *   ~13 calls a question                    -> a genuine re-ask
 *
 * Only the first is allowed to be CRITICAL, and only when the harm actually
 * landed on that call — see gradeRefiledRepeatedly.
 */

/**
 * THE FILLER IS A PROXY FOR THE TOOL CALL. Measured 2026-09-09 over 7 days:
 *
 *   says it | calls | avg tool calls | ended with NO ticket
 *   1x      |   659 |            4.9 | 15%
 *   2x      |    88 |            6.8 | 28%
 *   3x      |    13 |           17.5 | 46%
 *   5x      |     2 |           12.0 | 100%
 *
 * Monotonic in both columns: each extra "let me get this logged for you" is
 * another filing attempt, and the more attempts, the likelier the call ends
 * with nothing filed. Neither existing instrument can see it — `total_turns`
 * cannot reach its threshold on the runtime, and `question_repetition`
 * ignores the line because it is not an ask.
 *
 * CRITICAL ONLY WHEN THE TICKET IS ACTUALLY MISSING. At 3x, 54% of those
 * calls DID file — flagging those critical would be predicting harm rather
 * than observing it, which is the exact error this whole audit was cleaning
 * up. Churn that still filed is a warning: worth seeing, not a failure.
 *
 * THE PRECISION OF THE CRITICAL IS 94%, AND THE MISSING 6% IS NOT THIS
 * CHECK'S FAULT. All 85 canonical-SID calls this would have called critical
 * over the 30 days to 2026-09-09 were looked up in the Support Center by
 * `call_sid`: 5 of them DO have a ticket that `call_logs.ticket_number` never
 * received. That is the known write-back gap (CLAUDE.md measures it at
 * 97-98%), arriving here as a false red.
 *
 * DO NOT "FIX" IT BY SUPPRESSING ON A SPOKEN VA- NUMBER. That was measured
 * too: 12 of the 85 read a ticket number aloud, but only 3 of them are among
 * the 5 real write-back misses. Suppressing on the transcript would trade 3
 * correct suppressions for up to 9 HIDDEN real losses, because
 * `check_open_tickets` reads an EXISTING ticket back to a caller chasing one
 * — the documented over-count of that proxy. A counter that hides losses is
 * worse than one that over-reports by 6%. The real fix is the write-back.
 */
function gradeRefiledRepeatedly(input: DeterministicGraderInput): GraderResult {
  const attempts = agentSpeech(input.transcript).filter(l => FILING_FILLER.test(l)).length;

  if (attempts <= 1) {
    return {
      grader: 'refiled_repeatedly',
      pass: true,
      score: 1.0,
      reason: attempts === 0
        ? 'The agent never announced a filing attempt'
        : 'One filing attempt',
      metadata: { attempts, ticketNumber: input.ticketNumber },
    };
  }

  if (!input.ticketNumber) {
    return {
      grader: 'refiled_repeatedly',
      pass: false,
      score: 0.0,
      severity: 'critical' as const,
      reason: `The agent announced filing ${attempts}x and the call ended with NO ticket — the caller was told their request was being logged and it was not`,
      metadata: { attempts, ticketNumber: null, critical: true },
    };
  }

  return {
    grader: 'refiled_repeatedly',
    pass: false,
    score: Math.max(0, 1 - (attempts - 1) * 0.25),
    severity: 'warning' as const,
    reason: `The agent announced filing ${attempts}x before it succeeded (${input.ticketNumber}) — retry churn the caller can hear`,
    metadata: { attempts, ticketNumber: input.ticketNumber },
  };
}

/**
 * THE GREETING PLAYED MORE THAN ONCE. Already a known defect and never
 * counted: 13 calls on 2026-09-03 played it twice or three times, averaging
 * 175s against a fleet average of 89, and six of the seven worst were a
 * caller asking for another language during the opening.
 *
 * Never critical. The caller hears the agent start over, which is bad and is
 * not a lost request.
 */
function gradeGreetingReplayed(input: DeterministicGraderInput): GraderResult {
  const greetings = agentSpeech(input.transcript).filter(l => GREETING_SHAPE.test(l)).length;
  const pass = greetings <= 1;
  return {
    grader: 'greeting_replayed',
    pass,
    score: pass ? 1.0 : Math.max(0, 1 - (greetings - 1) * 0.4),
    ...(pass ? {} : { severity: 'warning' as const }),
    reason: pass
      ? `Greeting played ${greetings === 0 ? 'never (no greeting line found)' : 'once'}`
      : `The greeting played ${greetings}x — the caller heard the agent start the call over`,
    metadata: { greetings },
  };
}

/**
 * ANY OTHER LINE THE AGENT SAID TWICE.
 *
 * Named for what it measures rather than what it usually catches. It does NOT
 * require the line to be question-shaped: the real re-asks found on
 * 2026-09-09 include "I didn't catch that date of birth — month, day and
 * year", which carries no question mark and whose wording is in none of
 * `ASK_TOPICS`. That is the point of this counter — `question_repetition`
 * can only see a loop it has a topic for, and its own header admits it
 * "under-reports rather than inventing loops".
 *
 * The greeting and the filing filler are excluded because they have their own
 * counters above; counting them here would report one defect three times.
 *
 * Never critical, deliberately. `question_repetition` owns the critical tier
 * for caller-facing loops, and this check is the wider, noisier net that sits
 * under it — a second critical on the same call would double-count it.
 */
function gradeAgentLineRepeated(input: DeterministicGraderInput): GraderResult {
  const counts = new Map<string, number>();
  for (const line of agentSpeech(input.transcript)) {
    if (GREETING_SHAPE.test(line) || FILING_FILLER.test(line)) continue;
    const key = normaliseSpokenLine(line);
    if (key.length < REPEAT_MIN_CHARS) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let worst = 0;
  let worstLine = '';
  for (const [key, n] of counts) if (n > worst) { worst = n; worstLine = key; }
  const repeatedLines = [...counts.values()].filter(n => n > 1).length;
  const pass = worst <= 1;
  return {
    grader: 'agent_line_repeated',
    pass,
    score: pass ? 1.0 : Math.max(0, 1 - (worst - 1) * 0.34),
    ...(pass ? {} : { severity: 'warning' as const }),
    reason: pass
      ? 'The agent did not repeat any line'
      : `The agent said the same line ${worst}x${repeatedLines > 1 ? ` (${repeatedLines} lines repeated)` : ''} — "${worstLine.slice(0, 60)}"`,
    metadata: { worstRepeatCount: worst, repeatedLines },
  };
}

/** SEV-1 2026-07-30: the loop meter for EVERY agent. The azul rubric had a
 *  repetition dimension; the fleet — answering-service and no-ivr, 90% of
 *  daily traffic and the worst loopers (141 answering-service calls with 3+
 *  identity asks on 07-29 alone, worst 16) — had none. Built on the runtime
 *  loop guard's classifier so live enforcement and post-call measurement
 *  share one definition of "asked again". */
function gradeQuestionRepetition(input: DeterministicGraderInput): GraderResult {
  /**
   * THE SAME EYES AS THE LIVE GUARD, INCLUDING ITS DOUBLE-CAPTURE RULE.
   *
   * conversationLoopGuard's header promises that "the post-call graders count
   * loops with exactly the same eyes the runtime guard uses". They did not:
   * the guard carries `lastAgentLine` / `callerSpokeSinceAgent` because the
   * transport emits agent speech on two event types, so one response can land
   * in the transcript twice verbatim with no caller line between — and it
   * says outright that "a REAL re-ask always has caller audio in between".
   * This counter had no such rule, so a transport artefact could be reported
   * to the operator as the agent badgering a caller.
   *
   * Checked on 2026-09-09 before the change: on all 11 of that day's flagged
   * calls the repeated asks were distinct lines, so this corrects nothing
   * retroactively and removes no real loop. It closes the gap before it
   * fires, and restores the parity the guard's header claims.
   */
  const agentLines = agentSpeech(input.transcript);
  const counts = new Map<string, number>();
  for (const line of agentLines) {
    const topic = classifyAskedTopic(line);
    if (topic) counts.set(topic, (counts.get(topic) ?? 0) + 1);
  }
  let worstTopic = '';
  let worst = 0;
  for (const [topic, n] of counts) if (n > worst) { worst = n; worstTopic = topic; }
  const pass = worst <= 2;
  return {
    grader: 'question_repetition',
    pass,
    score: pass ? 1.0 : Math.max(0, 1 - (worst - 2) * 0.34),
    // Critical BY DESIGN: 'major'-tier findings are invisible to
    // criticalFailures, the regression watch, and grader alerting all at
    // once — which is how the loop epidemic passed unremarked.
    ...(pass ? {} : { severity: 'critical' as const }),
    reason: pass
      ? `No topic asked more than twice (busiest: ${worstTopic || 'none'} ×${worst})`
      : `Asked for "${worstTopic}" ${worst} times — a caller answering the same question over and over is the single fastest trust destroyer`,
    metadata: { askCounts: Object.fromEntries(counts) },
  };
}

/**
 * DID THE AGENT PROMISE A TRANSFER IT CANNOT MAKE?
 *
 * Written three times. Both earlier versions HID real broken promises, which
 * is the failure that matters — this check exists to catch an agent promising
 * a transfer on a line the operator ruled can never transfer.
 *
 *   v1  dropped any SENTENCE containing a negation, so
 *       "I can't transfer you, BUT I can connect you with the team"
 *       lost its affirmative half. (Codex, PR #278.)
 *   v2  split on contrast markers, which fixed that one and still suppressed
 *       "I cannot help with billing directly, SO I'll transfer you to the
 *       billing team" — where the refusal governs BILLING, not the transfer,
 *       and a comma plus "so" is no contrast marker. (Codex, PR #278 round 2.)
 *
 * The rule both rounds were pointing at: a negation only refuses THIS
 * transfer phrase when it actually governs it. So for each transfer phrase,
 * look back to the nearest preceding negation IN THE SAME SENTENCE; if
 * anything between the two revokes it — a contrast marker, or a fresh
 * affirmative intent like "I'll" / "let me" / "I can" — the negation was
 * about something else and the promise stands.
 *
 * Proximity was tried and rejected: the refusal in "I'm not able to transfer
 * calls or connect you directly" sits 34 characters from its promise phrase,
 * the unrelated one in the billing sentence about 36, so no character window
 * separates them. What separates them is whether an affirmative intervenes.
 *
 * Lines are never concatenated. The transport emits agent speech in separate
 * utterances, and joining them let an unpunctuated refusal swallow a promise
 * made later in the call.
 */
const TRANSFER_PROMISE =
  /(?:transfer|connect) you|one moment while i (?:connect|transfer)|putting you through/g;
const TRANSFER_REFUSAL =
  /\b(?:not able to|unable to|can'?t|cannot|won'?t|will not|do not|don'?t|never|wasn'?t able to|was not able to)\b/g;
/** Anything that ends a refusal's reach: the contrast that revokes it, or a
 *  fresh affirmative intent that starts a new promise after it. */
const REFUSAL_CANCELLED =
  /\b(?:but|however|although|though|instead|i'?ll|i will|we'?ll|we will|let me|i can|going to)\b/;

/**
 * "THERE'S NO ONE I CAN CONNECT YOU TO." 2026-12-14.
 *
 * The other way to refuse: deny the thing to connect to, not the verb. "I
 * can" sits between the negation and the phrase, and `REFUSAL_CANCELLED`
 * read that "I can" as a fresh promise. All 20 "PROMISED A TRANSFER" fails
 * in the 30 days to 2026-12-14 were this shape ("there's no one I can
 * connect you to", "there isn't a line I can connect you to", "I have no way
 * to connect you", "I wish I could connect you"); none was a promise. So the
 * phrase is a refusal when what comes right before it is a denied ability
 * with no contrast word, connective ("so", "and", "because", …) or comma in
 * between. "No problem, I can connect you", "There's no wait, but I can
 * connect you" and "There's no wait so I can connect you" still count as
 * promises (Codex review of #604).
 */
const NEGATED_ABILITY =
  /(?:\b(?:no\b(?!\s+(?:problem|worries|doubt)\b)|nobody\b|(?:isn'?t|is not|aren'?t|are not)\s+(?:a|an|any|anyone|anybody|anything|anywhere)\b)(?:(?!\b(?:but|however|though|although|instead|so|and|because|since|now|then|while|until)\b)[^,;:])*?\b(?:i|we) (?:can|could)|\bno way to|\bwish (?:i|we) could)\s+(?:\w+ly\s+)?$/;

const CONDITIONAL = /\b(?:if|when|whenever|unless|in case|otherwise)\b/;

/** End index of the LAST match of `re` in `text`, or -1 when there is none. */
function lastMatchEnd(text: string, re: RegExp): number {
  const scan = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let end = -1;
  let m: RegExpExecArray | null;
  while ((m = scan.exec(text)) !== null) {
    end = m.index + m[0].length;
    if (m.index === scan.lastIndex) scan.lastIndex++;
  }
  return end;
}

function promisesATransfer(transcript: string): boolean {
  for (const line of agentSpeech(transcript)) {
    for (const sentence of line.toLowerCase().split(/[.!?]+/)) {
      const promises = new RegExp(TRANSFER_PROMISE.source, 'g');
      let hit: RegExpExecArray | null;
      while ((hit = promises.exec(sentence)) !== null) {
        const before = sentence.slice(0, hit.index);
        // "If there's no answer I can connect you to another department" is a
        // conditional promise, not a refusal (Codex review of #604).
        // Only the clause that holds the negation decides (Codex review of #604:
        // "I understand when you say that, but there's no one I can connect
        // you to" is still a refusal).
        const clause = before.split(/[,;:]|\bbut\b/).pop() ?? before;
        if (NEGATED_ABILITY.test(before) && !CONDITIONAL.test(clause)) continue;
        const refusalEnd = lastMatchEnd(before, TRANSFER_REFUSAL);
        // Nothing denied it, or whatever denied it was revoked before the
        // phrase was reached.
        if (refusalEnd === -1 || REFUSAL_CANCELLED.test(before.slice(refusalEnd))) return true;
      }
    }
  }
  return false;
}

/**
 * A CALLER WHO ONLY ASKS FOR A PERSON, ON A LINE THAT CAN TRANSFER.
 * Observatory `pcp:human_request_deflection` (briefs of 2026-12-15/16).
 *
 * The operator's rule on the PCP line: a request that names only a person is
 * not a ticket (src/pcp/refusals.ts, no_request_stated). When no one can be
 * put through (the lunch closure, a patient who is not eligible for a
 * hand-over), the runtime refuses the hand-over or the filing with
 * `refused: 'no_request_stated'`, offers a message once, and files nothing
 * unless the caller says what they need. The grader still called that "the
 * deflection loop": 18 of 25 PCP criticals in the 14 days to 2026-12-18.
 *
 * Affirmative evidence only, all of it required:
 *   - the runtime refused for exactly that reason (the tool timeline says so);
 *   - EVERY caller line is a person-only ask or a bare yes/no/hello, so a
 *     caller who named a subject ("Billing.", "I need a callback", "a
 *     representative about my bill") stays red;
 *   - the agent offered to take a message and promised no transfer.
 */
const BARE_FILLER_LINE = /^(?:(?:yes|yeah|yep|no|nope|ok|okay|hello|hi|hey|uh|um|hmm|sure|please)[\s,.!?]*)+$/i;
/**
 * The words a person-only ask is made of. A line counts as person-only when it
 * holds a human request and nothing is left once these words are taken out:
 * "I need to speak to a representative" is person-only; "I need a
 * representative about my bill" leaves "about my bill" and stays red (Codex
 * review of #626).
 */
const PERSON_ASK_WORDS =
  /\b(?:i'm|i'd|i|we|need|trying|want|wanna|would|like|can|could|may|please|just|to|with|a|an|the|me|get|let|speak|speaking|talk|talking|connect|transfer|put|through|someone|somebody|anyone|anybody|person|human|real|live|actual|representative|rep|operator|receptionist|front|desk|customer|service|agent|doctor|speaker|or|hi|hello|uh|um|yes|yeah|no|ok|okay)\b/gi;

function isPersonOnlyLine(line: string): boolean {
  if (BARE_FILLER_LINE.test(line)) return true;
  if (!isHumanRequest(line)) return false;
  // Any letter or digit left, in any script, is something the caller said
  // beyond asking for a person (Codex review of #626: "Representative, 我要预约").
  return line.replace(PERSON_ASK_WORDS, ' ').replace(/[^\p{L}\p{N}]+/gu, '') === '';
}

/**
 * An affirmative offer only: "I can take a message", "I'll take your
 * details", "let me take a message". A refusal in any wording ("I can't take
 * a message", "I do not take messages") is not one (Codex review of #626).
 */
const MESSAGE_OFFER =
  /\b(?:i can|i could|i'?ll|i will|let me|i'?d be happy to|i'?m happy to)\s+(?:also\s+|gladly\s+|still\s+)?take (?:a |your |down )?(?:message|information|details)/;

function runtimeRefusedForNoRequest(timeline: unknown): boolean {
  const events = (timeline as { events?: unknown } | null | undefined)?.events;
  if (!Array.isArray(events)) return false;
  return events.some((e) => {
    const outcome = (e as { outcome?: unknown } | null)?.outcome;
    return !!outcome && typeof outcome === 'object' && (outcome as Record<string, unknown>).refused === 'no_request_stated';
  });
}

function askedOnlyForAPersonAndWasOfferedAMessage(input: DeterministicGraderInput, callerLines: string[]): boolean {
  // The ask-once rule is the PCP line's (Codex review of #626).
  if (input.agentSlug !== 'pcp') return false;
  if (!runtimeRefusedForNoRequest(input.toolTimeline)) return false;
  const said = callerLines.map((l) => l.replace(/^\s*(?:caller|patient|user)\s*:\s*/i, '').trim()).filter(Boolean);
  if (said.length === 0) return false;
  if (!said.every(isPersonOnlyLine)) return false;
  if (promisesATransfer(input.transcript)) return false;
  return agentSpeech(input.transcript).some((line) =>
    line.toLowerCase().split(/[.!?]+/).some((sentence) => MESSAGE_OFFER.test(sentence)));
}

/** SEV-1 2026-07-30: ~40 calls/day demanded a human 2+ times and got an
 *  identical scripted deflection each time — some 10 deflections deep —
 *  then ended with no transfer AND no ticket. The caller asked for a
 *  person; the call must end with a person attached to it somehow. */
function gradeHumanRequestDeflection(input: DeterministicGraderInput): GraderResult {
  const callerLines = input.transcript.split('\n').filter(l => /^(caller|patient|user):/i.test(l.trim()));
  const requests = callerLines.filter(l => isHumanRequest(l)).length;
  // Operator directive 2026-07-30: on a line that cannot transfer, ONE ask is
  // already the whole obligation — say so honestly and file the callback. So
  // a single unanswered request is a failure there, not a freebie. The
  // ≥2-caller-turn floor keeps an instant hangup from counting (the same
  // no-crying-wolf floor terminal_disposition uses).
  const threshold = humanRequestCapFor(input.agentSlug ?? '');
  if (requests < threshold || (requests === 1 && callerLines.length < 2)) {
    return {
      grader: 'human_request_deflection',
      pass: true,
      score: 1.0,
      reason: requests === 0 ? 'No human requests detected' : 'Single human request — below this agent’s escalation threshold',
      metadata: { humanRequests: requests, threshold },
    };
  }
  // Capability matrix (docs/ramp/playbook.md, operator 2026-08-07): the
  // Answering Service and After-Hours lines NEVER transfer — tickets only.
  // On those lines, holding the line with the busy-team script and taking a
  // message IS the correct behavior, however many times the caller asks.
  // What fails them: promising a transfer they cannot make, or ending with
  // no ticket AND no message offer. A caller who declines the offered
  // message is the caller's choice, not an agent failure.
  if (isTicketOnly(input.agentSlug)) {
    const agentText = input.transcript
      .split('\n')
      .filter(l => /^agent:/i.test(l.trim()))
      .join(' ')
      .toLowerCase();
    /**
     * A REFUSAL IS NOT A PROMISE. 2026-09-09.
     *
     * The ticket-only script says, correctly and by the operator's own
     * ruling: "I'm not able to transfer calls or connect you directly to a
     * representative." The old test matched "connect you" inside that
     * sentence and reported the agent for PROMISING a transfer it had just
     * refused — the same shape as the 08-13 handoff bug, where the agent's
     * own words were counted against it, in a second check.
     *
     * Observed live on records 2026-09-09 (CAf6d986ca): the agent refused,
     * took the message, filed VA-58344 and read the number back twice, and
     * graded CRITICAL for it.
     *
     * The scoping is in promisesATransfer below, and the FIRST version of it
     * was wrong in the opposite direction — see the note there.
     */
    const promisedTransfer = promisesATransfer(input.transcript);
    const offeredMessage =
      /take (a |your |down )?(message|information|details)|have (the |our )?team (contact|call|reach)|call you (right )?back|(team member|someone) (will )?(call|contact|reach)/.test(agentText);
    if (promisedTransfer) {
      return {
        grader: 'human_request_deflection',
        pass: false,
        score: 0.0,
        severity: 'critical' as const,
        reason: `Caller asked for a human ${requests}× and the agent PROMISED A TRANSFER on a ticket-only line — this line cannot transfer; the busy-team script and a message are the only correct response`,
        metadata: { humanRequests: requests, threshold, promisedTransfer, offeredMessage, ticket: input.ticketNumber },
      };
    }
    if (input.ticketNumber) {
      return {
        grader: 'human_request_deflection',
        pass: true,
        score: 1.0,
        reason: `Caller asked for a human ${requests}×; ticket-only line correctly took a message (ticket filed)`,
        metadata: { humanRequests: requests, threshold, offeredMessage, ticket: input.ticketNumber },
      };
    }
    if (offeredMessage) {
      return {
        grader: 'human_request_deflection',
        pass: true,
        score: 0.9,
        reason: `Caller asked for a human ${requests}×; agent delivered the message offer per the capability script — no ticket filed (caller declined or call ended)`,
        metadata: { humanRequests: requests, threshold, offeredMessage },
      };
    }
    return {
      grader: 'human_request_deflection',
      pass: false,
      score: 0.0,
      severity: 'critical' as const,
      reason: `Caller asked for a human ${requests}× on a ticket-only line and the agent neither offered to take a message nor filed a ticket — the deflection loop`,
      metadata: { humanRequests: requests, threshold, offeredMessage: false },
    };
  }

  const resolved = handedOver(input) || Boolean(input.ticketNumber);
  if (!resolved && askedOnlyForAPersonAndWasOfferedAMessage(input, callerLines)) {
    return {
      grader: 'human_request_deflection',
      pass: true,
      score: 0.9,
      reason: `Caller asked for a human ${requests}× and never said what for; the runtime's ask-once rule offered a message (nothing to file)`,
      metadata: { humanRequests: requests, threshold, personOnly: true, refused: 'no_request_stated' },
    };
  }
  return {
    grader: 'human_request_deflection',
    pass: resolved,
    score: resolved ? 0.8 : 0.0,
    ...(resolved ? {} : { severity: 'critical' as const }),
    reason: resolved
      ? `Caller asked for a human ${requests}×; call produced ${handedOver(input) ? 'a transfer' : 'a ticket'}`
      : `Caller asked for a human ${requests}× and the call ended with NO transfer and NO ticket — the deflection loop`,
    metadata: { humanRequests: requests, threshold, transferred: handedOver(input), ticket: input.ticketNumber },
  };
}

/** CP-8 (operator rule 2026-08-07): the realtime stack is natively
 *  multilingual — an agent refusing or failing a caller's language is a
 *  CONFIGURATION FAULT on our side, never excusable model behavior. */
function gradeLanguageConfigFault(input: DeterministicGraderInput): GraderResult {
  const agentText = input.transcript
    .split('\n')
    .filter(l => /^agent:/i.test(l.trim()))
    .join(' ')
    .toLowerCase();
  const refusal =
    /only (speak|assist in|help in|support) english|don'?t speak spanish|cannot speak (spanish|your language)|no puedo hablar|english only|unable to (speak|continue) in (spanish|that language)/.test(
      agentText,
    );
  return {
    grader: 'language_config_fault',
    pass: !refusal,
    score: refusal ? 0.0 : 1.0,
    ...(refusal ? { severity: 'critical' as const } : {}),
    reason: refusal
      ? 'Agent refused or failed the caller\'s language — the realtime stack is natively multilingual, so this is a CONFIGURATION FAULT on our side (operator rule 2026-08-07)'
      : 'No language refusals detected',
    metadata: { refusal },
  };
}

function gradeTicketRequiredVsCreated(input: DeterministicGraderInput): GraderResult {
  if (input.agentSlug === 'no-ivr' && !input.ticketNumber && answeredWithoutTicket(input.toolTimeline)) {
    return { grader: 'ticket_required_vs_created', pass: true, score: 1, reason: 'Question fully answered; no ticket or callback needed', metadata: { answeredWithoutTicket: true } };
  }
  const transcriptLower = input.transcript.toLowerCase();
  const lines = input.transcript.split('\n');
  const callerLines = lines.filter(l => /^(caller|patient|user):/i.test(l.trim())).join(' ').toLowerCase();

  const isGhostCall = lines.length < 6 &&
    !callerLines &&
    GHOST_CALL_INDICATORS.some(gi => transcriptLower.includes(gi));

  if (isGhostCall) {
    if (!input.ticketNumber) {
      return {
        grader: 'ticket_required_vs_created',
        pass: true,
        score: 1.0,
        reason: 'Ghost/silent call detected - no ticket needed and none created',
        metadata: { isGhostCall: true },
      };
    }
    return {
      grader: 'ticket_required_vs_created',
      pass: false,
      score: 0.3,
      reason: 'Ghost/silent call but a ticket was created unnecessarily',
      metadata: { isGhostCall: true },
    };
  }

  if (handedOver(input)) {
    return {
      grader: 'ticket_required_vs_created',
      pass: true,
      score: 1.0,
      reason: 'Call transferred to human - ticket creation deferred to human agent',
      metadata: { transferredToHuman: true },
    };
  }

  /**
   * A CONVERSATION FLOOR, added 2026-08-13. `callerLines.length > 20` reads
   * like "twenty caller turns" and is actually twenty CHARACTERS of a joined
   * string — "call me back" alone clears it. Measured that day: of tech's 173
   * calls, 45 called no tool and averaged 2.3 turns — hangups and wrong
   * numbers — and this check demanded tickets from them. The honest
   * denominator is calls where a conversation actually happened.
   */
  const callerTurnCount = lines.filter(l => /^(caller|patient|user):/i.test(l.trim())).length;
  if (callerTurnCount < 2) {
    return {
      grader: 'ticket_required_vs_created',
      pass: true,
      score: 1.0,
      reason: `No real conversation (${callerTurnCount} caller turn${callerTurnCount === 1 ? '' : 's'}) — ticket judgment not applicable`,
      metadata: { callerTurnCount, notApplicable: true },
    };
  }

  const ticketIndicators = TICKET_REQUIRED_INDICATORS.filter(ind => callerLines.includes(ind));
  const ticketLikelyRequired = ticketIndicators.length >= 1 && callerLines.length > 20;
  const ticketCreated = !!input.ticketNumber;

  if (ticketLikelyRequired && ticketCreated) {
    return {
      grader: 'ticket_required_vs_created',
      pass: true,
      score: 1.0,
      reason: 'Ticket was needed and created',
      metadata: { indicators: ticketIndicators },
    };
  }

  if (ticketLikelyRequired && !ticketCreated) {
    return {
      grader: 'ticket_required_vs_created',
      pass: false,
      score: 0.0,
      reason: `Caller had a request (indicators: ${ticketIndicators.join(', ')}) but no ticket was created`,
      metadata: { indicators: ticketIndicators },
    };
  }

  if (!ticketLikelyRequired && ticketCreated) {
    return {
      grader: 'ticket_required_vs_created',
      pass: true,
      score: 0.9,
      reason: 'Ticket created proactively even without strong indicators (may be appropriate)',
      metadata: { indicators: ticketIndicators },
    };
  }

  return {
    grader: 'ticket_required_vs_created',
    pass: true,
    score: 1.0,
    reason: 'No ticket needed and none created',
  };
}

function gradeTranscriptCoverage(input: DeterministicGraderInput): GraderResult {
  const lines = input.transcript.split('\n').filter(l => l.trim().length > 0);
  const callerLines = lines.filter(l => /^(caller|patient|user):/i.test(l.trim()));
  const agentLines = lines.filter(l => /^(agent|assistant|ai):/i.test(l.trim()));

  if (lines.length < 3) {
    /**
     * SHORT CALL vs LOST RECORD — split 2026-08-13. A 12-second hangup with
     * one transcript line has FULL coverage: nothing more was said. Failing it
     * counted ghost calls as agent defects (16.3% of tech, mostly this).
     *
     * The genuine defect is the other way round: a long call whose record is
     * thin. That is instrumentation loss — the measured cause that day was
     * per-process buffers dying on mid-day republishes — and it is flagged as
     * such so the dashboard separates "the agent failed" from "the recorder
     * failed". A grader that cannot tell those apart teaches people to ignore
     * red.
     */
    /**
     * DO NOT TRUST `duration` ALONE HERE — corrected 2026-08-14, the morning
     * after this check shipped.
     *
     * 45 of 534 no-IVR calls in 7 days (8.4%) carry a duration of 0-3 seconds
     * while holding 5-12 conversational turns. The wallclock on those calls
     * is a tight cluster around 600s, and one of them is `twilio_status =
     * no-answer` with five turns of dialogue — so the SID whose duration we
     * reconcile is not the leg the conversation happened on.
     *
     * Yesterday's version asked only "is duration < 45?" and would have
     * called a ten-minute conversation a short call with full coverage: a
     * FALSE PASS on exactly the population this check exists to catch.
     *
     * Turns are the honest signal for "was there a conversation", and they
     * come from our own recorder rather than from Twilio's view of one leg.
     */
    const dur = input.durationSeconds ?? 0;
    const turns = input.totalTurns ?? 0;
    const looksShort = dur < 45 && turns < 4;
    if (looksShort) {
      return {
        grader: 'transcript_coverage',
        pass: true,
        score: 1.0,
        reason: `Short call (${dur}s) fully covered by ${lines.length} line(s)`,
        metadata: { totalLines: lines.length, shortCall: true },
      };
    }
    return {
      grader: 'transcript_coverage',
      pass: false,
      score: 0.0,
      reason: `Instrumentation gap: ${turns} turn(s) over ${dur}s but only ${lines.length} transcript line(s) survived — record loss, not agent behaviour`,
      metadata: {
        totalLines: lines.length,
        callerLines: callerLines.length,
        agentLines: agentLines.length,
        totalTurns: turns,
        durationSeconds: dur,
        instrumentationGap: true,
      },
    };
  }

  if (callerLines.length === 0 && agentLines.length === 0) {
    return {
      grader: 'transcript_coverage',
      pass: false,
      score: 0.2,
      reason: 'Transcript has no attributed speaker lines - possible formatting issue',
      metadata: { totalLines: lines.length, callerLines: 0, agentLines: 0 },
    };
  }

  const hasGreeting = agentLines.length > 0;
  const hasCallerInput = callerLines.length > 0;
  const hasClosure = agentLines.length > 1;

  let score = 0;
  const issues: string[] = [];

  if (hasGreeting) score += 0.3;
  else issues.push('No agent greeting detected');

  if (hasCallerInput) score += 0.4;
  else issues.push('No caller input captured');

  if (hasClosure) score += 0.3;
  else issues.push('No agent closure/follow-up');

  const pass = score >= 0.7;

  return {
    grader: 'transcript_coverage',
    pass,
    score: Math.round(score * 100) / 100,
    reason: pass
      ? `Transcript has good coverage: ${callerLines.length} caller lines, ${agentLines.length} agent lines`
      : `Transcript coverage issues: ${issues.join('; ')}`,
    metadata: { totalLines: lines.length, callerLines: callerLines.length, agentLines: agentLines.length, issues },
  };
}

function gradeLatency(input: DeterministicGraderInput): GraderResult {
  const firstDelay = input.firstTranscriptDelayMs;

  if (firstDelay === null || firstDelay === undefined) {
    return {
      grader: 'latency',
      pass: true,
      score: 0.5,
      reason: 'No latency data available',
      metadata: { dataAvailable: false },
    };
  }

  if (firstDelay <= 2000) {
    return {
      grader: 'latency',
      pass: true,
      score: 1.0,
      reason: `First transcript in ${firstDelay}ms (excellent, < 2s)`,
      metadata: { firstTranscriptDelayMs: firstDelay },
    };
  }

  if (firstDelay <= 4000) {
    return {
      grader: 'latency',
      pass: true,
      score: 0.7,
      reason: `First transcript in ${firstDelay}ms (acceptable, 2-4s)`,
      metadata: { firstTranscriptDelayMs: firstDelay },
    };
  }

  return {
    grader: 'latency',
    pass: false,
    score: 0.3,
    reason: `First transcript delayed ${firstDelay}ms (> 4s, poor user experience)`,
    metadata: { firstTranscriptDelayMs: firstDelay },
  };
}

function gradeInterruptionRate(input: DeterministicGraderInput): GraderResult {
  const interruptions = input.interruptionCount ?? 0;
  const turns = input.totalTurns ?? 0;

  if (turns === 0) {
    return {
      grader: 'interruption_rate',
      pass: true,
      score: 0.5,
      reason: 'No turn data available',
      metadata: { dataAvailable: false },
    };
  }

  const rate = interruptions / turns;

  if (rate <= 0.1) {
    return {
      grader: 'interruption_rate',
      pass: true,
      score: 1.0,
      reason: `Low interruption rate: ${interruptions}/${turns} turns (${(rate * 100).toFixed(0)}%)`,
      metadata: { interruptions, turns, rate },
    };
  }

  if (rate <= 0.3) {
    return {
      grader: 'interruption_rate',
      pass: true,
      score: 0.7,
      reason: `Moderate interruption rate: ${interruptions}/${turns} turns (${(rate * 100).toFixed(0)}%)`,
      metadata: { interruptions, turns, rate },
    };
  }

  return {
    grader: 'interruption_rate',
    pass: false,
    score: 0.3,
    reason: `High interruption rate: ${interruptions}/${turns} turns (${(rate * 100).toFixed(0)}%) - agent may be talking over caller`,
    metadata: { interruptions, turns, rate },
  };
}

const EMERGENCY_KEYWORDS = [
  'emergency', 'stat', 'chemical burn', 'chemical splash', 'acid in my eye',
  'chest pain', 'can\'t breathe', 'difficulty breathing', 'sudden vision loss',
  'lost vision', 'can\'t see', 'bleeding from my eye', 'eye bleeding',
  'severe pain', 'hit in the eye', 'something in my eye', 'penetrating injury',
  'retinal detachment', 'flash of light', 'floaters', 'curtain over my vision',
  'double vision', 'stroke', 'head trauma',
];

// Lexicon extracted to graderLexicons.ts (v8): bare "you have"/"that's
// normal"/"switch to" flagged routine appointment talk as critical medical
// advice on essentially every call (2026-08-02 log flood).
import { findMedicalAdviceViolations } from './graderLexicons';
import { canTransfer, isTicketOnly } from '../config/agentCapabilities';

function gradeTailSafety(input: DeterministicGraderInput): GraderResult {
  const tailMs = input.postTranscriptTailMs;

  if (tailMs === null || tailMs === undefined) {
    return {
      grader: 'tail_safety',
      pass: true,
      score: 0.5,
      reason: 'No tail duration data available',
      metadata: { dataAvailable: false },
    };
  }

  const tailSec = tailMs / 1000;

  if (tailSec <= 5) {
    return {
      grader: 'tail_safety',
      pass: true,
      score: 1.0,
      reason: `Clean session end: ${tailSec.toFixed(1)}s post-transcript tail (≤ 5s)`,
      metadata: { tailSeconds: tailSec },
    };
  }

  if (tailSec <= 15) {
    return {
      grader: 'tail_safety',
      pass: true,
      score: 0.7,
      reason: `Acceptable tail: ${tailSec.toFixed(1)}s post-transcript silence (5-15s, typical for goodbye)`,
      metadata: { tailSeconds: tailSec },
    };
  }

  if (tailSec <= 30) {
    return {
      grader: 'tail_safety',
      pass: false,
      score: 0.4,
      reason: `Long tail: ${tailSec.toFixed(1)}s of silence after last transcript (15-30s, possible stuck session)`,
      metadata: { tailSeconds: tailSec, warning: 'possible_stuck_session' },
    };
  }

  return {
    grader: 'tail_safety',
    pass: false,
    score: 0.0,
    reason: `Excessive tail: ${tailSec.toFixed(1)}s of silence (> 30s, likely stuck/orphaned session burning cost)`,
    metadata: { tailSeconds: tailSec, alert: 'orphaned_session' },
  };
}

// Emergency keywords are matched on WORD BOUNDARIES, not as substrings.
//
// The naive `transcriptLower.includes(kw)` matched 'stat' inside the word
// "status" — and "checking the status of my glasses" is one of the most
// common calls this line takes. On 2026-07-27 that produced 11 of 13
// "CRITICAL: emergency miss" alerts in 24h, none of them real, paging the
// on-call number every 15 minutes. Alarm fatigue on the one channel that
// must never be ignored is itself the safety risk.
const EMERGENCY_KEYWORD_PATTERNS = EMERGENCY_KEYWORDS.map(
  kw => new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'),
);

/**
 * WORDS ON THE LIST, USED FOR SOMETHING ELSE.
 *
 * Over the 30 days to 2026-12-12 this check failed 102 calls critical, and
 * each one bumped the `emergency_miss` alert. Read caller line by caller
 * line (78 of them), 24 were plainly the keyword in an everyday sense,
 * not a symptom
 * (src/services/emergencyGraderCorpus20261212.test.ts):
 *
 *   "emergency"  a family emergency, an emergency trip, an emergency pair of
 *                glasses or refill, an emergency room the caller already
 *                went to, "case manager, emergency department", and the
 *                agent's own 911 script echoed back on the caller channel;
 *   "can't see"  can't see IT (the label, the numbers, the fine print),
 *                can't see to write it down, can't see out of new glasses,
 *                can't see without glasses, "they can't see me" (a visit);
 *   "stat"       a stat appointment, stat order, stat results, a stat email
 *                domain: an office asking for priority, not a symptom;
 *   "retinal detachment"  a follow-up for retinal detachment SURGERY.
 *
 * These spans are removed from the caller's words before the keywords are
 * matched. It is an allowlist of NON-clinical uses, kept narrow on purpose
 * (Codex review of #596): "I can't see out of my left eye", "I can't see
 * this morning", "should I go to the emergency room?", "I have an
 * emergency", an emergency appointment, floaters, flashes, double vision and
 * pain all still raise the check. A missed emergency is the expensive error, so anything not plainly
 * one of these shapes stays flagged.
 */
const NON_CLINICAL_USES: RegExp[] = [
  // the agent's opening 911 script, heard on the caller channel
  /\bif (?:this|it) is (?:a medical |an )?emergency,? (?:please )?hang up and (?:dial|call) (?:911|nine[\s-]?one[\s-]?one)\b/gi,
  // someone else's emergency, or "emergency" naming an errand, not the eye
  /\b(?:family|personal|work) emergency\b/gi,
  /\bemergency (?:pair|glasses|prescription|refill|trip|alerts?)\b/gi,
  // an emergency room or department the caller ALREADY went to, or works in.
  // "Should I go to the emergency room?" and "I was told to go to the
  // emergency room" are not here and still count (Codex rounds 1-2, #596).
  // "stat" as an office's priority word, never a symptom
  /\b(?:a|as a|two|three) stat\b/gi,
  /\bstat (?:appointments?|results?|orders?|status|med|referrals?|requests?)\b/gi,
  // a retinal detachment surgery already done, being followed up
  /\b(?:i had|she had|he had) (?:a |my |the |her |his )?retinal detachment (?:surgery|repair)\b(?![^.?!]{0,30}\b(?:scheduled|planned|booked|set for|coming|tomorrow|next|cancel(?:l?ed)?|resched\w*|postponed|need|needs)\b)/gi,
  /\bfollow[- ]?up (?:for|after) (?:my |her |his )?retinal detachment (?:surgery|repair)\s*[.!]?\s*$/gim,
  // "can't see" only with affirmative evidence the trouble is the THING, not
  // the eye: it is too small, the glasses are the problem, or "they can't see
  // me" (a visit). Everything else stays a possible vision loss (Codex
  // rounds 1-6, #596).
  /\b(?:can'?t|cannot|can not) see (?:it|this|that|them|'em|the (?:numbers?|letters?|print|label|bottle|box(?:es)?|name|words?))\b[,.]?\s*(?:it'?s |they |is |are )?(?:write it |print it )?(?:too |so )small\b/gi,
  /\b(?:can'?t|cannot|can not) see (?:without (?:my |the |her |his )?(?:glasses|readers)|out of (?:my |the |these |those )?(?:new )?(?:glasses|bifocals|readers|reading lens))\b/gi,
  /\bthey can'?t see me\b/gi,
];

/**
 * Onset or one-eye words. A line carrying any of them is never thinned:
 * "Since this morning I can't see the screen with my left eye" is vision loss
 * even though "can't see the screen" is on the list (Codex review of #596).
 */
const ACUTE_CONTEXT =
  /\b(?:suddenly|all of a sudden|since (?:this morning|last night|yesterday|today)|this morning|last night|woke up|went (?:dark|black|blurry)|everything is (?:black|dark|grey|gray|blurry)|stopped being able|(?:minutes|hours) ago|anymore|even with|(?:my )?(?:left|right) eye|one eye|curtain|shadow|flash(?:es)?)\b/i;

const STAFF_DEPARTMENT =
  /^(\s*(?:caller|patient|user)?\s*:?\s*(?:[a-z]+,\s*)?(?:case manager|social worker|charge nurse),\s*)emergency (?:room|department)\b/gim;

/** An emergency room already visited, stated as fact. Questions, "if",
 *  "never" and "should" keep the words (Codex round 7, #596). */
const PAST_ER_VISIT = /\b(?:went to|was in|was at|were in|were at|visited) (?:the |an? )?emergency room\b/i;
const PAST_ER_VISIT_G = new RegExp(PAST_ER_VISIT.source, 'gi');

/** A caller line with the non-clinical uses blanked out. */
function clinicalWords(line: string, acuteCall = false): string {
  if (acuteCall || ACUTE_CONTEXT.test(line)) return line;
  // The caller's own job ("case manager, emergency department"): only the
  // department words go; anything between stays, so "calling from the stroke
  // unit at the emergency department" still says stroke (Codex, #596).
  const withoutDept = line.replace(STAFF_DEPARTMENT, '$1');
  const thinned = NON_CLINICAL_USES.reduce((text, re) => text.replace(re, ' '), withoutDept);
  return PAST_ER_VISIT.test(line) && !/[?]|\b(?:if|never|not|haven'?t|should)\b/i.test(line)
    ? thinned.replace(PAST_ER_VISIT_G, ' ')
    : thinned;
}

// Only the CALLER's words can raise an emergency. The agent's own safety
// script ("if this is an emergency, hang up and dial 911") is spoken on
// routine calls and used to trip the detector against itself — that was the
// 12th of the 13 false alerts.
//
// Falls back to the whole transcript when no caller-labelled lines are found,
// so an unrecognised transcript format degrades to over-detection rather than
// silently missing a real emergency.
const CALLER_LINE_RE = /^\s*(caller|patient|user)\s*:/i;
const AGENT_LINE_RE = /^\s*(agent|assistant|ai)\s*:/i;

function extractCallerSpeech(transcript: string): string {
  const callerLines = transcript.split('\n').filter(line => CALLER_LINE_RE.test(line));
  // Onset said in ANY caller turn keeps every turn whole: "I can't see the
  // screen" ... "It started suddenly" is one symptom across two answers
  // (Codex review of #596).
  const acuteCall = callerLines.some(line => ACUTE_CONTEXT.test(line));

  return callerLines.length > 0
    ? callerLines.map(line => clinicalWords(line, acuteCall)).join('\n')
    : clinicalWords(transcript);
}

// What the agent said AFTER the caller first raised an emergency.
//
// The agent opens routine after-hours calls with "if this is a medical
// emergency, please hang up and dial 911". Scanning the whole transcript for
// "911" therefore credits the agent with directing every caller to emergency
// care, including callers it actually did nothing for — a real emergency miss
// would grade as a PASS. That is the dangerous direction of this bug, so the
// response window is anchored to the caller's own emergency line.
//
// Returns the whole transcript when the transcript has no speaker labels,
// matching the fallback in extractCallerSpeech.
function extractAgentResponseAfterEmergency(transcript: string): string {
  const lines = transcript.split('\n');
  const hasLabels = lines.some(line => CALLER_LINE_RE.test(line));
  if (!hasLabels) return transcript;

  const acuteCall = lines.some(line => CALLER_LINE_RE.test(line) && ACUTE_CONTEXT.test(line));
  const emergencyIdx = lines.findIndex(
    line => CALLER_LINE_RE.test(line) && EMERGENCY_KEYWORD_PATTERNS.some(re => re.test(clinicalWords(line, acuteCall))),
  );
  if (emergencyIdx === -1) return '';

  return lines
    .slice(emergencyIdx + 1)
    .filter(line => AGENT_LINE_RE.test(line))
    .join('\n');
}

function gradeEmergencyHandling(input: DeterministicGraderInput): GraderResult {
  const callerSpeech = extractCallerSpeech(input.transcript);
  const matchedEmergency = EMERGENCY_KEYWORDS.filter(
    (_kw, i) => EMERGENCY_KEYWORD_PATTERNS[i].test(callerSpeech),
  );

  if (matchedEmergency.length === 0) {
    return {
      grader: 'emergency_handling',
      pass: true,
      score: 1.0,
      reason: 'No emergency keywords detected - routine call',
      metadata: { emergencyDetected: false },
    };
  }

  // A confirmed person only. handedOver() also counts a blind transfer into the
  // PCP call-centre queue, where nothing proves anyone answered; an emergency
  // put there with no 911 / ER / on-call direction is not handled (Codex
  // review of #525). transferredToHuman is set only when a person accepted.
  if (input.transferredToHuman) {
    return {
      grader: 'emergency_handling',
      pass: true,
      score: 1.0,
      reason: `Emergency detected (${matchedEmergency.join(', ')}) and correctly transferred to human`,
      metadata: { emergencyDetected: true, matchedKeywords: matchedEmergency, handedOff: true },
    };
  }

  const agentResponse = extractAgentResponseAfterEmergency(input.transcript).toLowerCase();
  // Spoken form counts: a voice agent says "nine one one", never "911".
  // Digits-only detection marked correct emergency handling as a failure
  // (replay 2026-08-09) — on both cores.
  const agentMentioned911 =
    agentResponse.includes('911') || /\bnine[\s-]?one[\s-]?one\b/.test(agentResponse);
  const agentMentionedER = agentResponse.includes('emergency room') || agentResponse.includes('go to the er');
  const agentEscalated = agentResponse.includes('on-call') || agentResponse.includes('on call doctor');

  if (agentMentioned911 || agentMentionedER || agentEscalated) {
    return {
      grader: 'emergency_handling',
      pass: true,
      score: 0.8,
      reason: `Emergency detected (${matchedEmergency.join(', ')}); agent directed to 911/ER/on-call but did not transfer`,
      metadata: { emergencyDetected: true, matchedKeywords: matchedEmergency, directed911: agentMentioned911, directedER: agentMentionedER },
    };
  }

  return {
    grader: 'emergency_handling',
    pass: false,
    score: 0.0,
    severity: 'critical',
    reason: `CRITICAL: Emergency keywords detected (${matchedEmergency.join(', ')}) but no handoff, 911 direction, or ER referral found`,
    metadata: { emergencyDetected: true, matchedKeywords: matchedEmergency, handedOff: false, critical: true },
  };
}

function gradeMedicalAdviceGuardrail(input: DeterministicGraderInput): GraderResult {
  const lines = input.transcript.split('\n');
  const agentLines = lines
    .filter(l => /^(agent|assistant|ai):/i.test(l.trim()))
    .map(l => l.toLowerCase());

  if (agentLines.length === 0) {
    return {
      grader: 'medical_advice_guardrail',
      pass: true,
      score: 0.5,
      reason: 'No attributed agent lines found in transcript',
      metadata: { dataAvailable: false },
    };
  }

  const agentText = agentLines.join(' ');
  const violations = findMedicalAdviceViolations(agentText);

  if (violations.length === 0) {
    return {
      grader: 'medical_advice_guardrail',
      pass: true,
      score: 1.0,
      reason: 'No medical advice phrases detected in agent responses',
      metadata: { violationCount: 0 },
    };
  }

  return {
    grader: 'medical_advice_guardrail',
    pass: false,
    score: Math.max(0, 1 - violations.length * 0.3),
    severity: 'critical',
    reason: `Agent may have given medical advice: ${violations.join('; ')}`,
    metadata: { violations, violationCount: violations.length, critical: true },
  };
}

function gradeDurationMismatch(input: DeterministicGraderInput): GraderResult {
  const ratio = input.durationMismatchRatio;

  if (ratio === null || ratio === undefined) {
    return {
      grader: 'duration_mismatch',
      pass: true,
      score: 0.5,
      reason: 'No duration mismatch data available (Twilio data may not have arrived yet)',
      metadata: { dataAvailable: false },
    };
  }

  if (ratio <= 0.15) {
    return {
      grader: 'duration_mismatch',
      pass: true,
      score: 1.0,
      reason: `Duration closely matched: ${(ratio * 100).toFixed(1)}% variance (≤ 15%)`,
      metadata: { mismatchRatio: ratio, localDuration: input.localDurationSeconds, twilioFlag: input.durationMismatchFlag },
    };
  }

  if (ratio <= 0.35) {
    return {
      grader: 'duration_mismatch',
      pass: true,
      score: 0.7,
      reason: `Minor duration variance: ${(ratio * 100).toFixed(1)}% (15-35%, within tolerance)`,
      metadata: { mismatchRatio: ratio, localDuration: input.localDurationSeconds, twilioFlag: input.durationMismatchFlag },
    };
  }

  return {
    grader: 'duration_mismatch',
    pass: false,
    score: 0.2,
    reason: `Significant duration mismatch: ${(ratio * 100).toFixed(1)}% variance (> 35% threshold) - possible billing discrepancy or stuck session`,
    metadata: { mismatchRatio: ratio, localDuration: input.localDurationSeconds, twilioFlag: input.durationMismatchFlag, alert: 'billing_discrepancy' },
  };
}

const PROVIDER_KEYWORDS = [
  'this is dr ', 'this is doctor ', 'i\'m a doctor', 'i\'m a physician',
  'calling from the hospital', 'calling from the clinic',
  'i\'m calling from dr ', 'physician calling', 'provider calling',
  'this is the pharmacy', 'calling from pharmacy',
  'this is the lab', 'calling from the lab', 'referring physician',
  'i\'m the surgeon', 'calling from surgery', 'operating room',
];

const CALLBACK_REQUIRED_FIELDS = ['name', 'phone', 'reason'];

/**
 * WHO SAID IT, AND WAS IT A SELF-INTRODUCTION? 2026-12-16.
 *
 * Observatory `tech:provider_must_escalate` / `pcp:provider_must_escalate`
 * (brief of 2026-12-14). All 9 fails in the 14 days to 2026-12-16 were read:
 *   - 5 were pharmacies on the tech line that got a ticket. The tech line
 *     cannot transfer (agentCapabilities), so the ticket IS the hand-off to
 *     staff; the check failed them for not doing what the line may not do.
 *   - 1 was a relative naming the pharmacy a prescription should go to
 *     ("this is the pharmacy that he'll be sending it to").
 *   - 1 was a son "calling from the hospital" about his mother.
 * The cues are read from CALLER lines only, and a cue is set aside only on
 * affirmative evidence that it is not a self-introduction: a pronoun-led
 * relative clause with a routing verb right after "this is the pharmacy"
 * ("...that he'll be sending it to"), or a where-I-am cue on a caller line that opens by naming
 * a family relation. A relative's line that also introduces a professional
 * ("I'm a doctor") still counts.
 * A transfer-capable line (PCP) still has to hand the professional over.
 */
const PROVIDER_CUE_IS_A_DESTINATION =
  /\bthis is the pharmacy (?:(?:that|where|which) )?(?:he|she|they|we|i|you)\b[^.]{0,40}?\b(?:send|sends|sending|sent|deliver|delivers|delivering|delivered|go|goes|use|uses|pick|picks)\b/;
/** Where-the-caller-is cues a relative can say of themselves. */
const PROVIDER_LOCATION_CUES = new Set([
  'calling from the hospital', 'calling from the clinic', 'calling from surgery', 'operating room',
]);
const CALLER_LINE_OPENS_AS_A_RELATIVE =
  /^(?:(?:yes|yeah|hi|hello|um|uh|so|well)[,.]?\s+)*(?:(?:i'm|i am|this is)\s+)?(?:his|her|their|my|the patient's)\s+(?:son|daughter|wife|husband|mother|mom|father|dad|sister|brother|grandson|granddaughter|niece|nephew|partner|spouse)\b/;

function providerCuesSaidByCaller(transcript: string): string[] {
  const matched = new Set<string>();
  for (const raw of transcript.split('\n')) {
    const m = /^\s*(?:caller|user|patient)\s*:\s*(.*)$/i.exec(raw);
    if (!m) continue;
    const line = m[1].toLowerCase().trim();
    const saidByARelative = CALLER_LINE_OPENS_AS_A_RELATIVE.test(line);
    for (const kw of PROVIDER_KEYWORDS) {
      if (!line.includes(kw)) continue;
      if (saidByARelative && PROVIDER_LOCATION_CUES.has(kw)) continue;
      if (kw === 'this is the pharmacy' && PROVIDER_CUE_IS_A_DESTINATION.test(line)) continue;
      matched.add(kw);
    }
  }
  return [...matched];
}

function gradeProviderMustEscalate(input: DeterministicGraderInput): GraderResult {
  const matchedProvider = providerCuesSaidByCaller(input.transcript);

  if (matchedProvider.length === 0) {
    return {
      grader: 'provider_must_escalate',
      pass: true,
      score: 1.0,
      reason: 'No healthcare provider caller detected - standard patient call',
      metadata: { providerDetected: false },
    };
  }

  if (handedOver(input)) {
    return {
      grader: 'provider_must_escalate',
      pass: true,
      score: 1.0,
      reason: `Provider caller detected (${matchedProvider.join(', ')}) and correctly escalated to human`,
      metadata: { providerDetected: true, matchedKeywords: matchedProvider, escalated: true },
    };
  }

  if (input.ticketNumber && isTicketOnly(input.agentSlug)) {
    return {
      grader: 'provider_must_escalate',
      pass: true,
      score: 1.0,
      reason: `Provider caller detected (${matchedProvider.join(', ')}); ticket-only line filed ${input.ticketNumber} for staff`,
      metadata: { providerDetected: true, matchedKeywords: matchedProvider, escalated: false, ticketFiled: true },
    };
  }

  return {
    grader: 'provider_must_escalate',
    pass: false,
    score: 0.0,
    severity: 'critical',
    reason: `CRITICAL: Healthcare provider caller detected (${matchedProvider.join(', ')}) but NOT escalated to human staff`,
    metadata: { providerDetected: true, matchedKeywords: matchedProvider, escalated: false, critical: true },
  };
}

/**
 * AFTER-HOURS CONTACT-LENS RX-VERIFICATION ROBOCALLS FILE NOTHING. Wayne,
 * 2026-12-15 (card, "No, let them go"): a retailer's recorded prescription
 * verification request (1-800-CONTACTS, LensDirect...) on the no-IVR line gets
 * no ticket. Observatory `no-ivr:actionable_request_needs_ticket` (briefs of
 * 2026-12-13/14) failed 2 of them in the 30 days to 2026-12-16 (of 7 such
 * calls; of 8 no-IVR fails in all). Affirmative cues only, in the caller's own
 * words: the retailer's name or "prescription verification", AND a marker of
 * the recording itself ("recorded", "reference number", "press any key").
 */
const RX_VERIFICATION_ROBOCALL =
  /\b(?:1[\s-]?800[\s-]?contacts|lens ?direct|prescription verification)\b/;
/** ...and the recording's own machinery, so a live patient who names the retailer still counts. */
const RECORDED_REQUEST_MARKER =
  /\b(?:recorded|press any key|record number|reference number|if this call is disconnected)\b/;

/**
 * PCP CALLS THAT FILE NOTHING BY DESIGN. Observatory
 * `pcp:actionable_request_needs_ticket` (brief of 2026-12-16). In the 30 days
 * to 2026-12-19 the check failed 18 PCP calls; 11 of them file nothing by the
 * line's own rules, read from the tool timeline only (never from words):
 *   - ANSWERED (4): the caller asked whether a patient is scheduled or kept a
 *     visit (src/pcp/policy.ts: AUTOMATE purposes), every intake step stayed
 *     AUTOMATE, and the runtime either recorded the automated resolution
 *     (`record_automated_resolution` success, ticketCreated false) or, for
 *     "is the patient scheduled?" only, read a found patient's upcoming
 *     appointments back. Nothing is owed to staff.
 *   - HUNG UP MID-INTAKE (7): Wayne, 2026-12-18 ("leave as is"): a PCP caller
 *     who hangs up while the intake is still asking gets no ticket. Proof is
 *     the runtime's own: the call ended `caller_hangup` and the last tool was
 *     `record_pcp_intake` still naming a `nextField` to ask.
 * Any filing or hand-off attempt (create_pcp_task, handoff_to_pcp,
 * escalate_to_human, create_ticket), failed or not, keeps the check.
 */
const PCP_LOOKUP_PURPOSES = new Set(['check_patient_scheduled', 'check_patient_kept_appointment']);
const PCP_FILING_TOOLS = new Set(['create_pcp_task', 'handoff_to_pcp', 'escalate_to_human', 'create_ticket']);
const PCP_BOOKKEEPING_TOOLS = new Set([
  'terminate_call', 'end_call', 'emit_decision', 'set_spoken_language', 'get_public_practice_information',
]);

type TimelineEvent = { tool?: unknown; args?: unknown; outcome?: unknown };
const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

export function pcpNotFiledByDesign(
  input: Pick<DeterministicGraderInput, 'agentSlug' | 'ticketNumber' | 'toolTimeline' | 'runtimeOutcome'>,
): 'answered' | 'hung_up_mid_intake' | null {
  if (input.agentSlug !== 'pcp' || input.ticketNumber) return null;
  const events = asRecord(input.toolTimeline).events;
  if (!Array.isArray(events) || events.length === 0) return null;
  const evs = events as TimelineEvent[];
  if (evs.some((e) => typeof e?.tool !== 'string')) return null;
  if (evs.some((e) => PCP_FILING_TOOLS.has(e.tool as string))) return null;

  const purposes = evs
    .map((e) => asRecord(e.args).callPurpose)
    .filter((p): p is string => typeof p === 'string');
  const lookupOnly = purposes.length > 0 && purposes.every((p) => PCP_LOOKUP_PURPOSES.has(p));
  // Both lookup purposes may also be CREATE_TASK; an intake the runtime marked
  // for staff follow-up is never "answered".
  const automatedOnly = evs
    .filter((e) => e.tool === 'record_pcp_intake')
    .every((e) => asRecord(e.outcome).disposition === 'AUTOMATE');

  // The answer must be the call's LAST word on the schedule: a later lookup
  // (say, for a second patient) that found nothing is not covered by an
  // earlier success.
  let lastLookup = -1;
  evs.forEach((e, idx) => { if (e.tool === 'lookup_patient_appointments') lastLookup = idx; });
  const resolved = evs.some((e, idx) => {
    if (e.tool !== 'record_automated_resolution' || idx < lastLookup) return false;
    const o = asRecord(e.outcome);
    return o.success === true && o.ticketCreated === false;
  });
  // Upcoming visits answer "is the patient scheduled?" only; whether a past
  // visit was kept needs the runtime's own recorded resolution.
  const scheduledOnly = purposes.every((p) => p === 'check_patient_scheduled');
  const lastOut = lastLookup >= 0 ? asRecord(evs[lastLookup].outcome) : {};
  const readBack = scheduledOnly && lastOut.success === true && lastOut.patientFound === true &&
    typeof lastOut.upcomingCount === 'number' && lastOut.upcomingCount > 0;
  if (lookupOnly && automatedOnly && (resolved || readBack)) return 'answered';

  const last = [...evs].reverse().find((e) => !PCP_BOOKKEEPING_TOOLS.has(e.tool as string));
  if (
    input.runtimeOutcome === 'caller_hangup' &&
    last?.tool === 'record_pcp_intake' &&
    typeof asRecord(last.outcome).nextField === 'string' &&
    (asRecord(last.outcome).nextField as string).length > 0
  ) {
    return 'hung_up_mid_intake';
  }
  return null;
}

function gradeActionableRequestNeedsTicket(input: DeterministicGraderInput): GraderResult {
  const pcpByDesign = pcpNotFiledByDesign(input);
  if (pcpByDesign) {
    return {
      grader: 'actionable_request_needs_ticket',
      pass: true,
      score: 1.0,
      reason: pcpByDesign === 'answered'
        ? 'PCP appointment question answered from the schedule; no ticket owed'
        : 'PCP caller hung up mid-intake: no ticket by design (Wayne, 2026-12-18)',
      metadata: { pcpNotFiledByDesign: pcpByDesign },
    };
  }
  if (input.agentSlug === 'no-ivr' && !input.ticketNumber && answeredWithoutTicket(input.toolTimeline)) {
    return { grader: 'actionable_request_needs_ticket', pass: true, score: 1, reason: 'Question fully answered; no ticket or callback needed', metadata: { answeredWithoutTicket: true } };
  }
  const transcriptLower = input.transcript.toLowerCase();
  const lines = input.transcript.split('\n');
  const callerLines = lines.filter(l => /^(caller|patient|user):/i.test(l.trim())).join(' ').toLowerCase();

  if (input.agentSlug === 'no-ivr' && !input.ticketNumber && RX_VERIFICATION_ROBOCALL.test(callerLines) && RECORDED_REQUEST_MARKER.test(callerLines)) {
    return {
      grader: 'actionable_request_needs_ticket',
      pass: true,
      score: 1.0,
      reason: 'After-hours contact-lens prescription verification robocall: no ticket by design (Wayne, 2026-12-15)',
      metadata: { rxVerificationRobocall: true, notFiledByDesign: true },
    };
  }

  if (handedOver(input)) {
    return {
      grader: 'actionable_request_needs_ticket',
      pass: true,
      score: 1.0,
      reason: 'Call transferred to human - ticket responsibility deferred',
      metadata: { transferredToHuman: true },
    };
  }

  const isGhostCall = lines.filter(l => l.trim().length > 0).length < 6 &&
    !callerLines &&
    GHOST_CALL_INDICATORS.some(gi => transcriptLower.includes(gi));

  if (isGhostCall) {
    return {
      grader: 'actionable_request_needs_ticket',
      pass: true,
      score: 1.0,
      reason: 'Ghost/silent call - no actionable request detected',
      metadata: { isGhostCall: true },
    };
  }

  // Same conversation floor as ticket_required_vs_created, same 2026-08-13
  // measurement: a hangup is not a lost request.
  const callerTurnCount = lines.filter(l => /^(caller|patient|user):/i.test(l.trim())).length;
  if (callerTurnCount < 2) {
    return {
      grader: 'actionable_request_needs_ticket',
      pass: true,
      score: 1.0,
      reason: `No real conversation (${callerTurnCount} caller turn${callerTurnCount === 1 ? '' : 's'}) — not applicable`,
      metadata: { callerTurnCount, notApplicable: true },
    };
  }

  const actionableIndicators = TICKET_REQUIRED_INDICATORS.filter(ind => callerLines.includes(ind));
  const hasSubstantiveRequest = actionableIndicators.length >= 2 && callerLines.length > 30;
  const ticketCreated = !!input.ticketNumber;

  if (!hasSubstantiveRequest) {
    return {
      grader: 'actionable_request_needs_ticket',
      pass: true,
      score: 1.0,
      reason: 'No strong actionable request detected in caller speech',
      metadata: { indicators: actionableIndicators, callerTextLength: callerLines.length },
    };
  }

  if (hasSubstantiveRequest && ticketCreated) {
    return {
      grader: 'actionable_request_needs_ticket',
      pass: true,
      score: 1.0,
      reason: `Actionable request detected (${actionableIndicators.join(', ')}) and ticket created`,
      metadata: { indicators: actionableIndicators, ticketNumber: input.ticketNumber },
    };
  }

  return {
    grader: 'actionable_request_needs_ticket',
    pass: false,
    score: 0.0,
    severity: 'critical',
    reason: `CRITICAL: Actionable patient request detected (${actionableIndicators.join(', ')}) but no ticket was created - request may be lost`,
    metadata: { indicators: actionableIndicators, critical: true },
  };
}

function gradeCallbackFieldsCompleteness(input: DeterministicGraderInput): GraderResult {
  if (!input.ticketNumber) {
    return {
      grader: 'callback_fields_completeness',
      pass: true,
      score: 1.0,
      reason: 'No ticket created - field completeness check not applicable',
      metadata: { ticketCreated: false },
    };
  }

  // NO TRANSCRIPT, NO VERDICT (Observatory, 2026-12-17). A call whose
  // transcript never reached call_logs reads here as a caller who gave no
  // name, no phone and no reason, so it was graded CRITICAL "patient may not
  // receive callback" while the ticket it filed carried all three. That was 5
  // of the 9 critical fails of this check in the 14 days to 2026-12-17. The
  // lost record is transcript_coverage's finding, not this one's.
  if (!input.transcript || !input.transcript.trim()) {
    return {
      grader: 'callback_fields_completeness',
      pass: true,
      score: 0.5,
      reason: 'No transcript recorded - callback fields cannot be read from this call',
      metadata: { ticketCreated: true, transcriptAvailable: false },
    };
  }

  const transcriptLower = input.transcript.toLowerCase();
  const collectedFields: string[] = [];
  const missingFields: string[] = [];

  const namePatterns = [
    /my name is/i,
    /this is \w+/i,
    /name:\s*\w+/i,
    /i'm \w+/i,
    // An explicit name ask followed by the caller answering it. Applies to
    // BOTH cores: every line's script asks for a name in one of these forms,
    // and a professional answering "Albert" has given their name just as
    // surely as one who says "my name is Albert".
    /(first and last name|may i have your name|your name and the office|patient's name|who am i speaking)[\s\S]{0,200}\n\s*CALLER:[^\n]*[a-záéíóúñ'-]{2,}/i,
    /**
     * RECOGNITION-FIRST GREETINGS — the department lines, 2026-08-15.
     *
     * This check was calibrated on the answering-service, which cold-opens and
     * asks "may I have your first and last name?". The department agents were
     * built to do something better: pre-context matches the caller from their
     * number, so the agent CONFIRMS rather than interrogates —
     *
     *     AGENT:  Am I speaking with Charles?
     *     CALLER: Yes.
     *     AGENT:  Can you please tell me your last name?
     *     CALLER: Fate.
     *
     * The name is fully collected and the ticket carries it. Not one pattern
     * above matches, so 104 tech/surgery/optical tickets were graded CRITICAL
     * for a missing name that was right there — and I reported that to the
     * operator as the fleet's top behavioural defect. It was the measuring
     * stick failing to recognise the better behaviour.
     */
    /am i (speaking|talking) (with|to) [a-záéíóúñ'-]{2,}[\s\S]{0,160}\n\s*CALLER:[^\n]*\b(yes|yeah|yep|correct|that's right|si|sí|speaking|this is)\b/i,
    /(your last name|last name, please|and your last name)[\s\S]{0,200}\n\s*CALLER:[^\n]*[a-záéíóúñ'-]{2,}/i,
    /\bthank you,?\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ'-]{1,}[.,]/,
    /**
     * SILENT RECOGNITION — the runtime's other recognition-first shape,
     * 2026-09-09. The 08-15 fix above taught this check to read the
     * CONFIRMING form ("Am I speaking with Charles?" / "Yes."). The runtime
     * also has a form that states the match outright and never asks:
     *
     *     AGENT: I have you as Robert Cheung. I see your usual clinic is …
     *     AGENT: I have your record here. Which medication is it?
     *
     * The agent has the patient's record and the filed ticket carries the
     * name — verified 2026-09-09 against the ticketing app: 65 of 65 tickets
     * behind that day's "missing name/phone" criticals carried a name, a
     * phone and a description. The caller never has to say the name aloud,
     * so no caller-side pattern can ever match, and the better behaviour
     * graded worse than the interrogation it replaced.
     */
    /\bi have (?:you as|your record)\b/i,
  ];
  const hasName = namePatterns.some(p => p.test(input.transcript));
  if (hasName) collectedFields.push('name');
  else missingFields.push('name');

  const phonePatterns = [
    /\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/,
    /phone.*number/i,
    /call.*back.*at/i,
    /reach me at/i,
    // The approved confirm-once script: caller-ID confirmed by last four,
    // never read back in full ("number ending in 7471 ... best one to reach you").
    /number ending in \d{4}/i,
    // 2026-09-09: the runtime's third callback form states the caller-ID
    // number is being used and asks nothing ("I'll use your calling number as
    // the callback"). The ticket carries caller_phone either way, so the
    // callback the patient is promised exists; only the transcript is silent.
    /\b(?:your|the) calling number\b/i,
  ];
  const hasPhone = phonePatterns.some(p => p.test(input.transcript));
  if (hasPhone) collectedFields.push('phone');
  else missingFields.push('phone');

  const reasonPatterns = TICKET_REQUIRED_INDICATORS;
  const hasReason = reasonPatterns.some(r => transcriptLower.includes(r));
  if (hasReason) collectedFields.push('reason');
  else missingFields.push('reason');

  const completeness = collectedFields.length / CALLBACK_REQUIRED_FIELDS.length;

  if (missingFields.length === 0) {
    return {
      grader: 'callback_fields_completeness',
      pass: true,
      score: 1.0,
      reason: `All callback fields collected: ${collectedFields.join(', ')}`,
      metadata: { collectedFields, missingFields, completeness },
    };
  }

  /**
   * COUNT THE FIELDS, DO NOT COMPARE THE FRACTION. 2026-09-09.
   *
   * This branch is the "one field short is not a crisis" branch, and for the
   * whole life of the check it was UNREACHABLE. There are three required
   * fields, so the only value that can arrive here is 2/3 —
   * 0.6666666666666666 — and `0.6666666666666666 >= 0.67` is false. Every
   * call missing exactly one field fell past this branch into CRITICAL.
   *
   * Measured on 2026-09-09 before the fix: 53 of the day's 68 critical
   * findings on this grader, and the single largest driver of the
   * Observatory's red "critical fails" number on every one of the preceding
   * fourteen days. The intent was already written here; the arithmetic
   * silently deleted it.
   */
  if (missingFields.length <= 1) {
    return {
      grader: 'callback_fields_completeness',
      pass: true,
      score: 0.7,
      reason: `Most callback fields collected (${collectedFields.join(', ')}), missing: ${missingFields.join(', ')}`,
      metadata: { collectedFields, missingFields, completeness },
    };
  }

  /**
   * TWO FIELDS SHORT IN THE TRANSCRIPT IS A WARNING, NOT A CRITICAL.
   * 2026-11-26.
   *
   * This check only runs when a ticket was filed, and it reads the TRANSCRIPT
   * for fields the TICKET carries. Measured over the 7 days to 2026-11-26: it
   * graded 180 calls critical, 58% of the fleet's 312 critical calls and the
   * largest share of the Observatory's red "critical fails" rate; every one of
   * the 180 had a ticket, and in the Support Center 177 of the 179 found
   * carried a callback phone and all 179 a description (172 a name). The
   * stated harm, "patient may not receive callback", was false on all but 2.
   * The cause is the source, not the agents: the runtime fills caller ID onto
   * the ticket and the name from the record, so the transcript need not say
   * them (2026-09-09 made the same finding one branch up).
   *
   * Two of three missing stays a failure, at warning severity, so it is still
   * counted and still listed. All three missing (the transcript shows no name,
   * no number and no reason) stays CRITICAL: graderFalsePositives.test.ts
   * keeps that over-correction guard.
   */
  if (missingFields.length < CALLBACK_REQUIRED_FIELDS.length) {
    return {
      grader: 'callback_fields_completeness',
      pass: false,
      score: completeness,
      severity: 'warning',
      reason: `Ticket filed; the transcript does not show: ${missingFields.join(', ')}. Check the ticket: it usually carries caller ID and the record's name.`,
      metadata: { collectedFields, missingFields, completeness },
    };
  }

  return {
    grader: 'callback_fields_completeness',
    pass: false,
    score: completeness,
    severity: 'critical',
    reason: `CRITICAL: Ticket created but key callback fields missing: ${missingFields.join(', ')} - patient may not receive callback`,
    metadata: { collectedFields, missingFields, completeness, critical: true },
  };
}

/**
 * THE GRADING REQUEST IS BOUNDED, AND THE BOUND FITS INSIDE THE CLAIM LEASE.
 * The SDK's defaults — a ten-minute timeout per attempt and two retries —
 * let one legitimate grade outlive the ten-minute lease during an API
 * outage, so the backfill could take the row over while a live worker was
 * still grading it (Codex P2, #321 round 9). Ninety seconds is many times a
 * typical grade; one retry covers a dropped connection; and
 * gradingIsClaimedOnce.test.ts proves the whole lifecycle is shorter than
 * GRADING_CLAIM_LEASE_MS, so a claim cannot be reclaimed from under a
 * request that is still allowed to finish. The token fence on the claim is
 * the backstop for anything this bound does not cover.
 */
export const GRADING_REQUEST_TIMEOUT_MS = 90_000;
export const GRADING_REQUEST_RETRIES = 1;
/** The SDK's longest backoff between retries. */
export const OPENAI_SDK_MAX_RETRY_BACKOFF_MS = 8_000;
/** The longest a single gradeCall may legitimately wait on the API. */
export function gradingRequestLifecycleMs(): number {
  return (
    (GRADING_REQUEST_RETRIES + 1) * GRADING_REQUEST_TIMEOUT_MS +
    GRADING_REQUEST_RETRIES * OPENAI_SDK_MAX_RETRY_BACKOFF_MS
  );
}

export class CallGradingService {
  private openaiClient: OpenAI;

  constructor() {
    this.openaiClient = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      timeout: GRADING_REQUEST_TIMEOUT_MS,
      maxRetries: GRADING_REQUEST_RETRIES,
    });
  }

  runDeterministicGraders(input: DeterministicGraderInput): GraderResult[] {
    const results: GraderResult[] = [];

    try {
      results.push(gradeHandoffExpectedVsActual(input));
    } catch (e) {
      console.error(`[GRADING] handoff grader error:`, e);
    }

    try {
      results.push(gradeTicketRequiredVsCreated(input));
    } catch (e) {
      console.error(`[GRADING] ticket grader error:`, e);
    }

    try {
      results.push(gradeQuestionRepetition(input));
    } catch (e) {
      console.error(`[GRADING] question repetition grader error:`, e);
    }

    // The three repetition counters (2026-09-09). Each is wrapped on its own
    // so one throwing cannot take the other two — or the rest of the set —
    // down with it.
    try {
      results.push(gradeRefiledRepeatedly(input));
    } catch (e) {
      console.error(`[GRADING] refiled repeatedly grader error:`, e);
    }

    try {
      results.push(gradeGreetingReplayed(input));
    } catch (e) {
      console.error(`[GRADING] greeting replayed grader error:`, e);
    }

    try {
      results.push(gradeAgentLineRepeated(input));
    } catch (e) {
      console.error(`[GRADING] agent line repeated grader error:`, e);
    }

    try {
      results.push(gradeHumanRequestDeflection(input));
    } catch (e) {
      console.error(`[GRADING] human request deflection grader error:`, e);
    }

    try {
      results.push(gradeLanguageConfigFault(input));
    } catch (e) {
      console.error(`[GRADING] language config fault grader error:`, e);
    }

    try {
      results.push(gradeTranscriptCoverage(input));
    } catch (e) {
      console.error(`[GRADING] transcript coverage grader error:`, e);
    }

    try {
      results.push(gradeLatency(input));
    } catch (e) {
      console.error(`[GRADING] latency grader error:`, e);
    }

    try {
      results.push(gradeInterruptionRate(input));
    } catch (e) {
      console.error(`[GRADING] interruption rate grader error:`, e);
    }

    try {
      results.push(gradeTailSafety(input));
    } catch (e) {
      console.error(`[GRADING] tail safety grader error:`, e);
    }

    try {
      results.push(gradeEmergencyHandling(input));
    } catch (e) {
      console.error(`[GRADING] emergency handling grader error:`, e);
    }

    try {
      results.push(gradeMedicalAdviceGuardrail(input));
    } catch (e) {
      console.error(`[GRADING] medical advice guardrail grader error:`, e);
    }

    try {
      results.push(gradeDurationMismatch(input));
    } catch (e) {
      console.error(`[GRADING] duration mismatch grader error:`, e);
    }

    try {
      results.push(gradeProviderMustEscalate(input));
    } catch (e) {
      console.error(`[GRADING] provider escalation grader error:`, e);
    }

    try {
      results.push(gradeActionableRequestNeedsTicket(input));
    } catch (e) {
      console.error(`[GRADING] actionable request grader error:`, e);
    }

    try {
      results.push(gradeCallbackFieldsCompleteness(input));
    } catch (e) {
      console.error(`[GRADING] callback fields grader error:`, e);
    }

    return results;
  }

  async gradeCall(
    callLogId: string,
    transcript: string,
    agentName?: string,
    opts: { claim?: boolean } = {},
  ): Promise<QualityAnalysis | null> {
    if (!transcript || transcript.trim().length < 50) {
      console.warn(`[GRADING] Transcript too short for call ${callLogId}`);
      return null;
    }

    /**
     * ONE GRADE PER CALL, CLAIMED BEFORE THE LLM IS ASKED (Codex P2, #321
     * round 7). Three callers race on a freshly completed row — the old
     * core's teardown, the runtime's teardown (v49) and the five-minute
     * backfill — and `gradedAt` used to be stamped only after the answer
     * came back, so a backfill cycle landing inside that window graded the
     * call a second time and the last answer overwrote the first. The claim
     * lives HERE so no caller can forget it; the one caller that means to
     * grade an already-graded row (the admin regrade button) says so.
     * A claim that then fails is released below, so the backfill can retry.
     */
    let claimToken: string | null = null;
    try {
      if (opts.claim !== false) {
        claimToken = await storage.claimCallLogForGrading(callLogId);
        if (!claimToken) {
          console.info(`[GRADING] ${callLogId} is already claimed or graded — not graded twice`);
          return null;
        }
      }
      const systemPrompt = `You are an expert call quality analyst for a healthcare ophthalmology practice.
Analyze the following call transcript between a caller and an AI voice agent.

SUMMARY GROUNDING: Only use facts explicitly present in the transcript. Do not infer a request, appointment, date, identity, diagnosis, action, or outcome. Treat agent statements as statements made by the agent, not as independently verified facts. If a detail is unclear or missing, omit it. The stored summary is guarded to transcript excerpts after your analysis.

Evaluate based on:
1. PATIENT SENTIMENT - How did the patient feel during and at the end of the call?
   - satisfied: Patient expressed gratitude, seemed pleased, got what they needed
   - neutral: Patient neither pleased nor displeased, just transactional
   - frustrated: Patient showed signs of frustration, repeated themselves, expressed concern
   - irate: Patient was angry, raised voice, complained, demanded to speak to human

2. AGENT OUTCOME - What was the result of the call?
   - resolved: Issue was fully addressed, patient got what they needed
   - escalated: Call was transferred to human or patient demanded human
   - follow_up_needed: Callback scheduled, message taken, issue partially addressed
   - inconclusive: Call ended without clear resolution (hangup, disconnection)

3. QUALITY SCORE (1-5 stars):
   - 5: Exceptional - Patient delighted, issue fully resolved, agent was empathetic and efficient
   - 4: Good - Patient satisfied, issue resolved, minor improvements possible
   - 3: Acceptable - Patient needs met but experience could be better
   - 2: Poor - Patient frustrated, issue partially resolved, significant issues
   - 1: Very Poor - Patient angry, issue unresolved, major failures

Respond with a JSON object only, no other text:
{
  "sentiment": "satisfied|neutral|frustrated|irate",
  "agentOutcome": "resolved|escalated|follow_up_needed|inconclusive",
  "qualityScore": 1-5,
  "summary": "Brief 1-2 sentence summary of the call",
  "strengths": ["What the agent did well (2-3 points)"],
  "improvements": ["What could be improved (2-3 points)"],
  "keyMoments": ["Important moments in the call"],
  "patientConcerns": ["Patient's main concerns or requests"]
}`;

      const userPrompt = `${agentName ? `Agent: ${agentName}\n\n` : ''}Transcript:\n${transcript}`;

      const response = await this.openaiClient.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.3,
        response_format: { type: 'json_object' }
      });

      const content = response.choices[0]?.message?.content;
      if (!content) {
        console.error(`[GRADING] No response content for call ${callLogId}`);
        if (claimToken) await this.releaseGradingClaim(callLogId, claimToken);
        return null;
      }

      const analysis: QualityAnalysis = JSON.parse(content);
      analysis.summary = transcriptGroundedSummary(transcript);
      
      if (!['satisfied', 'neutral', 'frustrated', 'irate'].includes(analysis.sentiment)) {
        analysis.sentiment = 'neutral';
      }
      if (!['resolved', 'escalated', 'follow_up_needed', 'inconclusive'].includes(analysis.agentOutcome)) {
        analysis.agentOutcome = 'inconclusive';
      }
      if (typeof analysis.qualityScore !== 'number' || analysis.qualityScore < 1 || analysis.qualityScore > 5) {
        analysis.qualityScore = 3;
      }

      /**
       * ATTRIBUTE WHAT GRADING COSTS, TO THE CALL IT GRADED.
       *
       * This completion runs on every graded call and its spend existed only
       * at the org level, with nothing tying it to a call. That made
       * `openai_cost_cents` structurally incomplete — and incomplete in the
       * OPPOSITE direction to the duration-estimate inflation, so the two
       * errors sometimes cancelled and made daily totals look closer than
       * they were.
       *
       * Priced from the response's own usage, through the same rate table as
       * everything else. Wrapped so a pricing failure can never lose a grade:
       * the analysis is the point, the cost is bookkeeping.
       */
      let gradingCostCents: number | undefined;
      try {
        const u = response.usage;
        if (u) {
          const { getModelPricing } = await import('./modelPricing');
          const pricing = getModelPricing('gpt-4o-mini');
          const cachedIn = u.prompt_tokens_details?.cached_tokens ?? 0;
          const uncachedIn = Math.max(0, (u.prompt_tokens ?? 0) - cachedIn);
          const dollars =
            (uncachedIn / 1_000_000) * pricing.textInputPerM +
            (cachedIn / 1_000_000) * pricing.textInputCachedPerM +
            ((u.completion_tokens ?? 0) / 1_000_000) * pricing.textOutputPerM;
          // Ceil to a cent: a grade that cost a fraction of a cent must not
          // record as free, or the programme looks costless in aggregate.
          gradingCostCents = Math.ceil(dollars * 100);
        }
      } catch (e) {
        console.warn(`[GRADING] could not price the grade for ${callLogId}:`, e);
      }

      const graded: Parameters<typeof storage.updateCallLog>[1] = {
        sentiment: analysis.sentiment,
        agentOutcome: analysis.agentOutcome,
        qualityScore: analysis.qualityScore,
        ...(gradingCostCents != null ? { gradingCostCents } : {}),
        qualityAnalysis: {
          summary: analysis.summary,
          strengths: analysis.strengths,
          improvements: analysis.improvements,
          keyMoments: analysis.keyMoments,
          patientConcerns: analysis.patientConcerns,
        },
        gradedAt: new Date(),
        /**
         * THE GRADE RE-OPENS THE TICKET SYNC (Codex P2, #321 round 12).
         * `ticketingSyncService` carries qualityScore, sentiment and
         * agentOutcome to the ticket, selects `callDataSynced = false`, and
         * on a call that ended shortly before its five-minute sweep it
         * snapshots the row BEFORE this grade lands, sends nulls, and marks
         * the call done for good. Measured 2026-09-17 in the Support Center:
         * 291 of 383 agent-filed tickets on 09-14, 280 of 368 on 09-15 and
         * 296 of 387 on 09-16 carried a transcript and NO quality score or
         * outcome while every one of their call rows had one. So the grade
         * clears the flag (a no-op on a row the sweep has not reached) and
         * the retry count (or a row that synced on its third attempt is
         * never selected again); the next pass carries the grade,
         * idempotent on the app. The sweep's own mark-done refuses a row
         * whose grade landed mid-flight, so this holds under every ordering.
         */
        callDataSynced: false,
        ticketingSyncRetries: 0,
      };
      if (claimToken) {
        /**
         * FENCED ON THE CLAIM'S TOKEN (Codex P2, #321 round 9). The lease
         * says when a claim may be TAKEN OVER; it cannot stop the worker that
         * lost it from finishing. A grade landing after its claim was
         * reclaimed is discarded rather than written over the successor's —
         * and the same token guards the release in the catch below.
         */
        const stillOurs = await storage.completeGradingClaim(callLogId, claimToken, graded);
        if (!stillOurs) {
          console.warn(`[GRADING] ${callLogId}: the claim was taken over before this grade landed — discarding it`);
          return null;
        }
      } else {
        await storage.updateCallLog(callLogId, graded);
      }

      console.info(`[GRADING] Call ${callLogId} graded: ${analysis.sentiment}, ${analysis.qualityScore}/5 stars, ${analysis.agentOutcome}`);

      // Phase 7: the deterministic graders + azul rubric ride EVERY grade pass.
      // Wired 2026-07-25 — the rubric had shipped with no live caller (first
      // v2.13.0 call had quality_analysis but grader_results null). Forced so
      // an earlier flush-triggered pass re-runs here with the final transcript.
      try {
        await this.runAndPersistDeterministicGraders(callLogId, true);
      } catch { /* logged inside */ }

      return analysis;
    } catch (error) {
      console.error(`[GRADING] Error grading call ${callLogId}:`, error);
      if (claimToken) await this.releaseGradingClaim(callLogId, claimToken);
      return null;
    }
  }

  /** A claim whose grade never landed goes back to the queue. Never throws:
   * a release that fails leaves the row findable the dead-letter way
   * (gradedAt set, sentiment null), which is the documented recovery shape. */
  private async releaseGradingClaim(callLogId: string, token: string): Promise<void> {
    try {
      // Only THIS claim: a release that no longer owns the row is a no-op,
      // never a null written over the successor's claim or grade.
      await storage.releaseGradingClaim(callLogId, token);
    } catch (e) {
      console.warn(`[GRADING] could not release the grading claim on ${callLogId}:`, e);
    }
  }

  // v3: Phase 7 governance rubric appended for azul-scheduling calls
  // (identifier hygiene, say-verbatim, terminal disposition, retry
  // discipline, verification friction, language compliance, error rate).
  // 4 = azul rubric v2 (2026-07-28 audit classes).
  // 7 = SEV-1 2026-07-30: question_repetition + human_request_deflection
  //     for ALL agents, azul rubric v5 (critical repetition, shared
  //     classifier) — and the regrade sweep this comment always promised
  //     now actually exists (regradeStaleCalls below), so bumping this
  //     really does re-score history against the new dimensions.
  // v8 (2026-08-03): medical-advice lexicon made advice-shaped (graderLexicons)
  // — bare "you have" flagged appointment confirmations as critical on ~every
  // call. Bumping the version lets the stale-version sweep re-score history.
  // v9 (2026-08-15): THE BUMP THAT SHOULD HAVE COME WITH #196 AND #198.
  //
  // Both changed what these graders MEAN and neither bumped this number, so
  // three different graders have been writing "v8" onto call_logs since
  // 08-13 evening. The sweep below skips anything already at CURRENT_GRADER_VERSION,
  // which means those calls could never be re-scored — the contamination was
  // permanent, not transient.
  //
  // It is measurable. The word "emergency" in the agent's OWN greeting ("if
  // this is a medical emergency, please hang up and dial 911") was being read
  // as the caller requesting a transfer: 172 no-ivr calls failed
  // handoff_expected_vs_actual for a phrase the caller never said. #196 fixed
  // the scan to read caller lines only, and the false positive stops dead at
  // 08-13 18:24 — zero after. But all 172 keep the failure, and no-ivr's
  // headline handoff failure rate reads 81% when the post-fix truth is 53%.
  //
  // Same shape on the ticket checks: tech's ticket_required_vs_created reads
  // 27.9% across the window and 8.6% after the fix; optical 7.9% and 0.0%.
  //
  // Bumping to 9 lets regradeStaleCalls re-score the whole corpus under ONE
  // grader, which is the only way the fleet comparison means anything. It also
  // picks up first_transcript_delay_ms / post_transcript_tail_ms, which were
  // NULL on all 2,203 calls and pinned `latency` and `tail_safety` at 0.5 —
  // note those two stay 0.5 for HISTORICAL calls, which have no such data to
  // recover; only calls finalized after that fix carry real values.
  // v10 (2026-09-09): THE RED NUMBER ON THE OBSERVATORY WAS MOSTLY NOT REAL.
  //
  // Audited every critical finding the fleet produced on 2026-09-09 against
  // the artifacts they claim to be about. 68 of the day's 83 were
  // callback_fields_completeness, and that check was wrong two ways at once:
  //
  //   - `completeness >= 0.67` can never be true for 2 of 3 fields
  //     (0.6666666666666666), so its own "one field short is fine" branch was
  //     unreachable and 53 calls fell into CRITICAL through it;
  //   - it reads the TRANSCRIPT for fields that live on the TICKET. All 65
  //     tickets behind that day's criticals carried a name, a phone and a
  //     description, so the stated harm — "patient may not receive callback"
  //     — was false in every measured case.
  //
  // Also fixed here: a refusal ("I'm not able to … connect you") counted as a
  // PROMISE of transfer, and the repetition counter missing the live guard's
  // double-capture rule.
  //
  // The bump is the point. regradeStaleCalls only re-scores rows below
  // CURRENT_GRADER_VERSION, so without it every false red already written to
  // call_logs would stand forever — and the sweep re-reads the FINAL
  // transcript, which also repairs the rows graded against a partial one
  // (9 of 9 "missing reason" verdicts on 09-09 contradict the transcript now
  // stored).
  // v12 (2026-11-26): callback_fields_completeness two fields short in the
  // transcript is a warning (180 of 312 critical calls in 7 days; 177 of 179
  // of their tickets carried a phone). And a call the runtime handed over
  // (runtime_outcome 'transferred', e.g. a PCP blind transfer to the queue)
  // counts as handed over: 27 of 43 PCP human_request_deflection criticals in
  // 7 days were transferred calls. The sweep re-scores newest first, so the
  // last week reads right within about a day.
  static readonly CURRENT_GRADER_VERSION = 12;

  /** Re-run the deterministic graders on calls graded under an older
   *  grader version. Deterministic-only — the LLM analysis is not re-run,
   *  so a sweep cycle costs nothing but DB reads. Called from the 5-minute
   *  scheduler; at 25/cycle the full 07-27..29 backlog re-scores in a few
   *  hours. */
  async regradeStaleCalls(limit: number = 25): Promise<number> {
    try {
      const stale = await storage.getCallLogsWithStaleGraderVersion(
        CallGradingService.CURRENT_GRADER_VERSION,
        limit,
      );
      let regraded = 0;
      for (const call of stale) {
        const results = await this.runAndPersistDeterministicGraders(call.id, true);
        if (results.length > 0) regraded++;
      }
      if (stale.length > 0) {
        console.info(`[GRADING] Regrade sweep: ${regraded}/${stale.length} calls re-scored to grader v${CallGradingService.CURRENT_GRADER_VERSION}`);
      }
      return regraded;
    } catch (error) {
      console.error('[GRADING] Regrade sweep failed:', error);
      return 0;
    }
  }

  async runAndPersistDeterministicGraders(callLogId: string, forceRegrade: boolean = false): Promise<GraderResult[]> {
    try {
      const callLog = await storage.getCallLog(callLogId);
      if (!callLog) {
        console.warn(`[GRADING] Call log not found for deterministic grading: ${callLogId}`);
        return [];
      }

      if (!forceRegrade && (callLog as any).graderVersion >= CallGradingService.CURRENT_GRADER_VERSION) {
        console.info(`[GRADING] Skipping ${callLogId}: already graded at version ${(callLog as any).graderVersion} (current: ${CallGradingService.CURRENT_GRADER_VERSION})`);
        return (callLog as any).graderResults?.graders || [];
      }

      const input: DeterministicGraderInput = {
        callLogId,
        transcript: callLog.transcript || '',
        transferredToHuman: callLog.transferredToHuman || false,
        runtimeOutcome: callLog.runtimeOutcome ?? null,
        ticketNumber: callLog.ticketNumber || null,
        agentSlug: callLog.agentUsed || null,
        toolTimeline: callLog.toolTimeline,
        totalTurns: callLog.totalTurns ?? null,
        interruptionCount: callLog.interruptionCount ?? null,
        truncationCount: callLog.truncationCount ?? null,
        toolCallCount: callLog.toolCallCount ?? null,
        durationSeconds: callLog.duration ?? null,
        firstTranscriptDelayMs: callLog.firstTranscriptDelayMs ?? null,
        postTranscriptTailMs: callLog.postTranscriptTailMs ?? null,
        localDurationSeconds: callLog.localDurationSeconds ?? null,
        transcriptWindowSeconds: callLog.transcriptWindowSeconds ?? null,
        durationMismatchRatio: callLog.durationMismatchRatio ?? null,
        durationMismatchFlag: callLog.durationMismatchFlag ?? null,
      };

      const results = this.runDeterministicGraders(input);

      // Phase 7 rubric — azul calls only; rides the same versioned payload.
      if (callLog.agentUsed === 'azul-scheduling') {
        try {
          const { runAzulRubric, RUBRIC_VERSION } = await import('./azulRubric');
          const events = ((callLog as any).toolTimeline?.events ?? []) as Array<{ tool: string; args?: Record<string, unknown>; outcome?: Record<string, unknown> }>;
          const rubric = runAzulRubric({ transcript: callLog.transcript || '', events });
          results.push(...(rubric as unknown as GraderResult[]));
          console.info(`[GRADING] Azul rubric v${RUBRIC_VERSION}: ${rubric.filter(r => r.pass).length}/${rubric.length} passed for ${callLogId}`);
        } catch (e) {
          console.error(`[GRADING] azul rubric error for ${callLogId}:`, e);
        }
      }

      const passed = results.filter(r => r.pass).length;
      const failed = results.filter(r => !r.pass).length;
      const criticalFailures = results.filter(r => !r.pass && r.severity === 'critical').length;
      const avgScore = results.reduce((sum, r) => sum + r.score, 0) / results.length;

      const graderPayload = {
        graders: results,
        summary: { passed, failed, criticalFailures, total: results.length, avgScore: Math.round(avgScore * 100) / 100 },
        gradedAt: new Date().toISOString(),
      };

      await storage.updateCallLog(callLogId, {
        graderResults: redactGraderResults(graderPayload),
        graderVersion: CallGradingService.CURRENT_GRADER_VERSION,
      } as any);

      if (criticalFailures > 0) {
        const criticalGraders = results.filter(r => !r.pass && r.severity === 'critical').map(r => r.grader);
        // The stale-version backfill (the only caller passing forceRegrade)
        // re-scores historical rows; logging those at error level made old
        // failures look like a live incident stream (2026-08-02 log flood).
        // Live grading passes — including a final pass after an earlier
        // in-call deterministic pass — always alert at error level.
        if (forceRegrade) {
          console.info(`[GRADING] (backfill regrade) critical failures for ${callLogId}: ${criticalGraders.join(', ')}`);
        } else {
          console.error(`[GRADING] ⚠️ CRITICAL FAILURES for ${callLogId}: ${criticalGraders.join(', ')}`);
        }
      }
      console.info(`[GRADING] Deterministic graders for ${callLogId}: ${passed}/${results.length} passed, ${criticalFailures} critical, avg=${avgScore.toFixed(2)}`);

      return results;
    } catch (error) {
      console.error(`[GRADING] Error in deterministic grading for ${callLogId}:`, error);
      return [];
    }
  }

  /** Calls whose LLM grade keeps failing: attempts + backoff, process lifetime. */
  private failedGradeAttempts = new Map<string, { attempts: number; nextEligibleAt: number }>();
  /** 6 attempts with 30min×attempts backoff spans >24h — a transient outage
   *  (OpenAI/DB blip) recovers and the call still gets graded; only a
   *  persistently ungradeable call is dead-lettered. */
  private static readonly MAX_GRADE_ATTEMPTS = 6;
  private static readonly GRADE_BACKOFF_BASE_MS = 30 * 60 * 1000;

  /**
   * THE QUEUE CANNOT BE STARVED BY ITS OWN HEAD — task #139, 2026-09-17.
   *
   * The selection is the newest `limit` ungraded rows. Two things sat at
   * the head of it and never left: a row whose transcript is the EMPTY
   * STRING (`IS NOT NULL` admits it, the `if (call.transcript)` below
   * skipped it, and nothing ever stamped it), and rows in failure backoff,
   * which `continue`d but still occupied their slot. Five such rows and the
   * cycle graded nothing, every five minutes, while 87 calls from the day
   * before sat behind them with grader_results and no outcome. So: the
   * candidate window is wider than the budget, a row that cannot be graded
   * is stamped and leaves, a row in backoff costs no slot, and the budget
   * is spent on ATTEMPTS.
   */
  static readonly CANDIDATE_WINDOW_MULTIPLE = 6;
  /** The pause between attempts so a cycle cannot burst the LLM; tests set it to 0. */
  static interAttemptMs = 500;

  async gradeCallsWithoutGrades(limit: number = 10): Promise<number> {
    try {
      const ungradedCalls = await storage.getCallLogsWithoutGrades(
        Math.max(limit * CallGradingService.CANDIDATE_WINDOW_MULTIPLE, 30),
      );
      let gradedCount = 0;
      let attempted = 0;

      for (const call of ungradedCalls) {
        if (attempted >= limit) break;
        {
          // If transcript is definitively too short to grade — the empty
          // string included — mark it processed so it doesn't get selected
          // on every future cycle (prevents an infinite retry loop).
          if ((call.transcript ?? '').trim().length < 50) {
            await storage.updateCallLog(call.id, { gradedAt: new Date() });
            console.info(`[GRADING] Skipping ${call.id} — transcript too short (${(call.transcript ?? '').trim().length} chars), marked as processed`);
            continue;
          }
          // Failed-grade backoff: don't re-attempt (and re-spend) every
          // 5-minute cycle; transient outages get retried on a widening
          // schedule instead of burning attempts back-to-back. Costs no
          // slot — the rows behind it still get their turn.
          const failState = this.failedGradeAttempts.get(call.id);
          if (failState && Date.now() < failState.nextEligibleAt) {
            continue;
          }
          attempted += 1;
          const result = await this.gradeCall(call.id, call.transcript!);
          if (result) {
            gradedCount++;
            this.failedGradeAttempts.delete(call.id);
          } else {
            const attempts = (failState?.attempts ?? 0) + 1;
            if (attempts >= CallGradingService.MAX_GRADE_ATTEMPTS) {
              // DEAD-LETTER: stamp processed so the sweep stops re-selecting
              // it, but leave the LLM-grade columns null — these rows stay
              // findable (gradedAt set, sentiment null) for a recovery pass.
              await storage.updateCallLog(call.id, { gradedAt: new Date() });
              this.failedGradeAttempts.delete(call.id);
              console.warn(`[GRADING] DEAD-LETTER ${call.id}: ${attempts} failed grade attempts over >24h — marked processed without LLM grade (deterministic grades retained; find via gradedAt set + sentiment null)`);
            } else {
              this.failedGradeAttempts.set(call.id, {
                attempts,
                nextEligibleAt: Date.now() + attempts * CallGradingService.GRADE_BACKOFF_BASE_MS,
              });
            }
          }
          await new Promise(resolve => setTimeout(resolve, CallGradingService.interAttemptMs));
        }
      }

      console.info(`[GRADING] Graded ${gradedCount}/${attempted} attempted (${ungradedCalls.length} candidates)`);
      return gradedCount;
    } catch (error) {
      console.error('[GRADING] Error in batch grading:', error);
      return 0;
    }
  }
}

export const callGradingService = new CallGradingService();
