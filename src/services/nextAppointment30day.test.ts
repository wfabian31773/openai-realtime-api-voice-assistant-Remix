import { describe, expect, it } from 'vitest';
import replay from './__fixtures__/next-appointment-30day.json';
import { nextClaimDates, reconcileNextAppointmentClaims, sayIsoDate } from './nextAppointment';

/**
 * 30-day replay (real calls, redacted to dates): Operations Hub call_logs and
 * tool_call_payloads, 2026-11-15..2026-12-08 PT. The filed texts themselves
 * are PHI and are not committed; each filed case is replayed as the sentence
 * shape VA-95061 used, with the real claimed date and the real tool-output
 * dates.
 */
type Case = { kind: string; day: string; line: string; recordFirsts: string[]; claimed: string; qualified?: boolean };
const cases = replay.cases as Case[];
const filed = cases.filter((c) => c.kind === 'filed');
const spoken = cases.filter((c) => c.kind === 'spoken');
const wrong = (c: Case, date: string) => !c.recordFirsts.includes(date);

describe('30-day replay of next-appointment claims', () => {
  it('filed tickets: 1 wrong "next" before (VA-95061), 0 after, 0 false corrections', () => {
    let before = 0, after = 0, changed = 0, falseCorrections = 0;
    for (const c of filed) {
      const text = `Her next appointment is ${sayIsoDate(c.claimed)}.`;
      if (wrong(c, c.claimed)) before++;
      const fixed = reconcileNextAppointmentClaims(text, { date: c.recordFirsts[0] }, c.day);
      if (fixed.corrected.length) changed++;
      if (fixed.corrected.some((x) => c.recordFirsts.includes(x.claimed))) falseCorrections++;
      const left = nextClaimDates(fixed.text.replace(/ Next appointment on record: [^]*$/, ''), c.day);
      if (left.some((d) => wrong(c, d))) after++;
    }
    expect(filed.length).toBe(5);
    expect({ before, after, changed, falseCorrections }).toEqual({ before: 1, after: 0, changed: 1, falseCorrections: 0 });
  });

  it('spoken: every "next" date the agent said is the first upcoming date of a read on that call (or said "after today/that")', () => {
    expect(spoken.length).toBe(115);
    expect(spoken.filter((c) => wrong(c, c.claimed) && !c.qualified)).toEqual([]);
    expect(spoken.filter((c) => wrong(c, c.claimed) && c.qualified)).toHaveLength(2);
  });

  it('the appointment lists the tools returned were already in date order on every call', () => {
    // Measured in the same pull: the earliest was always first, so the bug was
    // never the sort; it was the model's own choice of "next" in ticket text.
    expect(replay.callsWithAScheduleRead).toBe(6781);
    expect(replay.callsWithAnUnsortedList).toBe(0);
  });
});
