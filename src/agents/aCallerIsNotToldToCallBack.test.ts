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
import { execSync } from 'node:child_process';

const CALL_BACK =
  'please call (us )?back|call (us )?back (later|tomorrow|during|when|in the morning)|(please )?try (calling )?again later';

/** file -> [how many call-back lines it may hold, why]. */
const REVIEWED: Record<string, [number, string]> = {
  'src/agents/appointmentConfirmationAgent.ts': [1, 'outbound voicemail, not an inbound caller'],
  'src/agents/npxOutreachAgent.ts': [1, 'outbound voicemail, not an inbound caller'],
  'src/agents/siAssistantAgent.ts': [1, 'outbound voicemail, not an inbound caller'],
  'src/agents/pcpAgent.ts': [1, 'ticket narrative addressed to staff, not spoken to the caller'],
  'src/middleware/rateLimiter.ts': [2, 'HTTP 429 bodies, not a caller'],
  'src/runtime/operatorInboundWebhook.ts': [1, "Wayne's own operator test line when it is down"],
  'src/tools/siAssistantTools.ts': [1, 'the message could not be saved, so nothing was taken to route'],
  'src/voiceAgentRoutes.ts': [3, 'outbound confirmation voicemail; RULING NEEDED: IVR with no key pressed, and the line after an assistant disconnect'],
  'src/runtime/voiceWebhook.ts': [1, 'RULING NEEDED: a caller the line cannot hear at all'],
  'src/agents/afterHoursAgent.ts': [1, 'RULING NEEDED: a caller who cannot be understood after several tries'],
  'src/agents/answeringServiceAgent.ts': [1, 'RULING NEEDED: second unclear response'],
  'src/agents/noIvrAgent.ts': [1, 'RULING NEEDED: second unclear response (legacy body; the Grok body has none since v265)'],
};

function callBackLines(): string[] {
  const out = execSync(
    `git grep -n -i -E "${CALL_BACK}" -- src server ':!*.test.ts' || true`,
    { encoding: 'utf8' },
  );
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

  it('every call-back line is in a reviewed file, and no file gained one', () => {
    const byFile = new Map<string, number>();
    for (const l of lines) {
      const file = l.split(':')[0];
      byFile.set(file, (byFile.get(file) ?? 0) + 1);
    }
    const unreviewed = [...byFile.keys()].filter((f) => !(f in REVIEWED));
    expect(unreviewed, 'a new line tells a caller to call back: take the request and route it instead').toEqual([]);
    const grew = [...byFile.entries()].filter(([f, n]) => f in REVIEWED && n > REVIEWED[f][0]).map(([f]) => f);
    expect(grew, 'a reviewed file gained a call-back line').toEqual([]);
  });

  it('a reviewed entry that no longer exists is removed from the list', () => {
    const files = new Set(lines.map((l) => l.split(':')[0]));
    expect(Object.keys(REVIEWED).filter((f) => !files.has(f))).toEqual([]);
  });
});
