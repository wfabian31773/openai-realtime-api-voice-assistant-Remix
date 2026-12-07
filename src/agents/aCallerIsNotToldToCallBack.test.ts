/**
 * NOBODY IS TOLD TO CALL BACK.
 *
 * CLAUDE.md (Wayne, binding): "Nobody is told to call back: take the request
 * and route it." This is a ratchet. Every line in the fleet's source that tells
 * a caller to call back is listed below with why it is allowed. A new one
 * fails until it is either removed or reviewed and added here with a reason.
 *
 * Lines marked RULING NEEDED are ones Wayne has not ruled on; they are listed,
 * not endorsed.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';

/**
 * A request to call back, including a bare imperative ("Call back after 5",
 * "Call back at this number"); a keyword list entry such as 'call back' is not one.
 */
const CALL_BACK =
  'please call (us )?back\\b' +
  '|(^\\s*|[.!?:>]\\s+|["\'`]|\\b(you can|you may|you should|they should|just)\\s+)call (us )?back(\\s+[a-z$]|\\s*[.!"`]|\\s*$)' +
  '|call (us )?back (later|tomorrow|during|when|in the morning)' +
  '|(please )?try (calling )?again later';

/**
 * Each reviewed line, by file and by its exact wording, with why it is allowed.
 * A line is allowed only if its file is listed AND it contains the listed
 * wording, so new caller-facing text cannot take a reviewed line's place.
 */
const REVIEWED: Array<[file: string, wording: string, why: string]> = [
  ['src/agents/appointmentConfirmationAgent.ts', 'Please call us back at [OFFICE_NUMBER] to confirm.', 'outbound voicemail, not an inbound caller'],
  ['src/agents/npxOutreachAgent.ts', 'Please call us back at this number when you have a moment.', 'outbound voicemail, not an inbound caller'],
  ['src/agents/siAssistantAgent.ts', 'Please call us back at this number when you have a moment.', 'outbound voicemail, not an inbound caller'],
  ['src/agents/pcpAgent.ts', "'Please call back to complete this request.',", 'ticket narrative addressed to staff, not spoken to the caller'],
  ['src/middleware/rateLimiter.ts', "'Too many requests, please try again later.'", 'HTTP 429 body, not a caller'],
  ['src/middleware/rateLimiter.ts', "'Too many API requests, please try again later.'", 'HTTP 429 body, not a caller'],
  ['src/runtime/operatorInboundWebhook.ts', "operator line is unavailable right now. Please try again later. Goodbye.", "Wayne's own operator test line when it is down"],
  ['src/tools/siAssistantTools.ts', "I wasn't able to save that message. Please call us back at ${spoken}.", 'the message could not be saved, so nothing was taken to route'],
  ['src/runtime/requestSweep.ts', 'Call back on ${input.callerPhone}. Call reference', 'ticket narrative addressed to staff, not spoken to the caller'],
  ['src/tools/medicalRecordsTools.ts', "Call back on ${r.phone}. Call reference", 'ticket narrative addressed to staff, not spoken to the caller'],
  ['src/tools/siAssistantTools.ts', 'they should call us back at ${spoken}. Do not say the message was taken.', 'the model instruction for the unsaved-message line above'],
  ['src/voiceAgentRoutes.ts', 'calling to confirm your upcoming appointment. Please call us back at ${callbackNumber}', 'outbound confirmation voicemail'],
  ['src/voiceAgentRoutes.ts', 'We did not receive your selection. Please call back and try again. Goodbye.', 'RULING NEEDED: IVR with no key pressed'],
  ['src/voiceAgentRoutes.ts', 'If you still need assistance, or your call is urgent, please call us back.', 'RULING NEEDED: the line after an assistant disconnect'],
  ['src/runtime/voiceWebhook.ts', '"Please call us back when you can. Goodbye."', 'RULING NEEDED: a caller the line cannot hear at all'],
  ['src/agents/afterHoursAgent.ts', "I'm having difficulty understanding you. Please call back or dial 911", 'RULING NEEDED: a caller who cannot be understood after several tries'],
  ['src/agents/answeringServiceAgent.ts', '"I\'m having trouble hearing you. Please call back if you need assistance."', 'RULING NEEDED: second unclear response'],
  ['src/agents/noIvrAgent.ts', '"I\'m having trouble hearing you. If you need assistance, please call back."', 'RULING NEEDED: second unclear response (legacy body; the Grok body has none)'],
];

/**
 * The reviewed entry a found line matches, or undefined. The line must contain
 * the reviewed wording, and nothing else on it may ask for a call back.
 */
function reviewedEntryFor(line: string) {
  const m = /^([^:]+):\d+:(.*)$/.exec(line);
  if (!m) return undefined;
  const [, file, text] = m;
  const entry = REVIEWED.find(([f, wording]) => f === file && text.includes(wording));
  if (!entry) return undefined;
  return new RegExp(CALL_BACK, 'i').test(text.replace(entry[1], ' ')) ? undefined : entry;
}

function callBackLines(): string[] {
  let out = '';
  try {
    out = execFileSync('git', ['grep', '-n', '-i', '-E', CALL_BACK, '--', 'src', 'server', ':!*.test.ts'], {
      encoding: 'utf8',
    });
  } catch (e: any) {
    if (e.status !== 1) throw e; // 1 = no match; anything else is a failed scan
  }
  return out
    .split('\n')
    .filter(Boolean)
    .filter((l) => !/^[^:]+:\d+:\s*(\/\/|\*|\/\*)/.test(l));
}

describe('a caller is not told to call back', () => {
  const lines = callBackLines();

  it('finds the lines it should (the check is not vacuous)', () => {
    expect(lines.length).toBeGreaterThan(0);
  });

  it('a reviewed line with a new call-back appended is not reviewed', () => {
    const [file, wording] = REVIEWED[0];
    expect(reviewedEntryFor(`${file}:1:${wording}`)).toBeDefined();
    expect(reviewedEntryFor(`${file}:1:${wording} Or call back tomorrow.`)).toBeUndefined();
  });

  it('catches bare imperatives, not keyword lists', () => {
    const re = new RegExp(CALL_BACK, 'i');
    for (const s of ['"Call back"', 'Call back', 'Call back.', '"Call back!"', 'Call back after 5.', "'Call back at this number.'", 'We are closed. Call back tomorrow.', 'please call back.', 'You can call us back at 555.']) {
      expect(re.test(s), s).toBe(true);
    }
    for (const s of ["keywords: ['call back', 'call me']", 'staff WILL call back TODAY', 'need a call back from one of them']) {
      expect(re.test(s), s).toBe(false);
    }
  });

  it('every call-back line is a reviewed line, matched by file and wording', () => {
    const unreviewed = lines.filter((l) => !reviewedEntryFor(l));
    expect(unreviewed, 'a line tells a caller to call back: take the request and route it instead').toEqual([]);
  });

  it('each reviewed line appears exactly once', () => {
    const uses = REVIEWED.map((entry) => lines.filter((l) => reviewedEntryFor(l) === entry).length);
    const wrong = REVIEWED.flatMap(([f, w], i) => (uses[i] === 1 ? [] : [`${f}: ${w} (found ${uses[i]})`]));
    expect(wrong, 'a reviewed line is gone or repeated: remove it here, or review the copy').toEqual([]);
  });
});
