import { describe, it, expect } from 'vitest';
import { sageToolCategories } from './dailyBrief.logic';

/**
 * Observatory-Fix: sage:tool_errors
 *
 * THE CORPUS: the 13 rows that made `sage:tool_errors` on the 2026-12-11 and
 * 2026-12-12 briefs, read from 5Star `sage_tool_calls` by call_sid. Every one
 * has outcome `report_rejected` — the scheduling core refusing a report the
 * model sent out of turn — and none is a service error. Seven of the 12-12
 * eleven are one outbound call (CAc105530b…) where the model kept reporting
 * a confirmation while slots were still being offered.
 *
 * Counts only; no call content.
 */
const DEC_12 = [
  { tool: 'report_confirmation', calls: 20, errors: 0, rejected: 7 }, // CAc105530b x6, CA1d522258
  { tool: 'report_caller_confirmation', calls: 150, errors: 0, rejected: 2 }, // CAcb839cd4, CAf5bf2ac6
  { tool: 'report_consent', calls: 39, errors: 0, rejected: 1 }, // CAda64cfff
  { tool: 'report_identity_response', calls: 3, errors: 0, rejected: 1 }, // CAc105530b
];
const DEC_11 = [
  { tool: 'report_caller_confirmation', calls: 25, errors: 0, rejected: 1 }, // CA992c5109
  { tool: 'report_identity_response', calls: 3, errors: 0, rejected: 1 }, // CA9cfd8faf
];

describe('a report the core refused is not a tool error', () => {
  it('12-12: zero tool errors, eleven refused reports', () => {
    const cats = sageToolCategories(DEC_12);
    expect(cats.find((c) => c.key === 'sage:tool_errors')).toBeUndefined();
    const r = cats.find((c) => c.key === 'sage:report_rejected')!;
    expect(r.fails).toBe(11);
    expect(r.sampleReasons[0]).toBe('report_confirmation: 7/20');
  });

  it('12-11: zero tool errors, two refused reports', () => {
    const cats = sageToolCategories(DEC_11);
    expect(cats.map((c) => c.key)).toEqual(['sage:report_rejected']);
    expect(cats[0].fails).toBe(2);
  });

  it('a real service error still lands in sage:tool_errors (2026-12-04 NextGen timeout shape)', () => {
    const cats = sageToolCategories([
      { tool: 'eyecare_book_drs_appointment', calls: 4, errors: 1, rejected: 0 },
      { tool: 'report_preference', calls: 30, errors: 0, rejected: 3 },
    ]);
    const e = cats.find((c) => c.key === 'sage:tool_errors')!;
    expect(e.fails).toBe(1);
    expect(e.sampleReasons).toEqual(['eyecare_book_drs_appointment: 1/4']);
    expect(cats.find((c) => c.key === 'sage:report_rejected')!.fails).toBe(3);
  });

  it('nine tools with one error each cannot hide a tool with many refused reports (Codex #595)', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ tool: `eyecare_t${i}`, calls: 5, errors: 1, rejected: 0 }));
    rows.push({ tool: 'report_confirmation', calls: 400, errors: 0, rejected: 300 });
    const cats = sageToolCategories(rows);
    const e = cats.find((c) => c.key === 'sage:tool_errors')!;
    expect(e.fails).toBe(9);
    expect(e.sampleReasons).toHaveLength(8);
    expect(cats.find((c) => c.key === 'sage:report_rejected')!.fails).toBe(300);
  });

  it('clean tools count in the denominator (Codex #595 round 2)', () => {
    const cats = sageToolCategories([
      { tool: 'report_confirmation', calls: 20, errors: 0, rejected: 7 },
      { tool: 'report_dob', calls: 180, errors: 0, rejected: 0 },
    ]);
    expect(cats[0].totalGraded).toBe(200);
  });

  it('a clean day has no SAGE tool category at all', () => {
    expect(sageToolCategories([{ tool: 'report_dob', calls: 50, errors: 0, rejected: 0 }])).toEqual([]);
  });
});
