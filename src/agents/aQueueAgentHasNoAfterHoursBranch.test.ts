/**
 * A QUEUE AGENT HAS NO AFTER-HOURS BRANCH.
 *
 * CLAUDE.md (Wayne, binding): "After hours, everything goes to the after-hours
 * (no-IVR) agent; do not build after-hours behaviour into a queue agent."
 * That was prose; this reads the queue agents' code (comments stripped) and
 * fails on any clock-of-day or after-hours logic in them.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const QUEUE_AGENTS = ['opticalAgent', 'surgeryAgent', 'recordsAgent', 'techAgent', 'pcpAgent'];

/** The source with block and line comments removed, so a comment naming the rule is not a breach. */
function code(mod: string): string {
  return readFileSync(new URL(`./${mod}.ts`, import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/**
 * Clock-of-day behaviour: a time check, or a prompt line that changes what the
 * agent does when the office is closed. Filing to the After Hours DEPARTMENT is
 * routing, not after-hours behaviour, so the department's name is not matched.
 */
const AFTER_HOURS =
  /\bis(After|Business|Office)Hours\b|\bafterHours[A-Z]\w*\(|\bbusinessHours\b|\bisOpenNow\b|\bofficeIsClosed\b|\.get(UTC)?Hours\s*\(|(if|when|while) (it is |it's )?(after hours|the office is closed|we are closed)/i;

describe('queue agents carry no after-hours behaviour', () => {
  it.each(QUEUE_AGENTS)('%s', (mod) => {
    const hit = code(mod).split('\n').find((l) => AFTER_HOURS.test(l));
    expect(hit, `${mod} has after-hours logic; it belongs in the no-IVR agent`).toBeUndefined();
  });

  it('the check is not vacuous: it catches an after-hours branch', () => {
    expect(AFTER_HOURS.test('if (isAfterHours(now)) return closedPrompt;')).toBe(true);
    expect(AFTER_HOURS.test("instructions: 'If it is after hours, tell them we are closed.'")).toBe(true);
    expect(AFTER_HOURS.test('const closed = new Date().getHours() >= 17;')).toBe(true);
    expect(AFTER_HOURS.test('const closed = new Date().getUTCHours() >= 1;')).toBe(true);
    expect(AFTER_HOURS.test('const closed = new Date().getHours () >= 17;')).toBe(true);
  });

  it('filing to the After Hours department is routing, not after-hours behaviour', () => {
    expect(AFTER_HOURS.test("departmentName: 'After Hours (urgent symptom)'")).toBe(false);
  });
});
