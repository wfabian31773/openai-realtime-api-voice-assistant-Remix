/**
 * v305 — 30 DAYS OF REAL CALLS THROUGH THE BILLING AND RESEARCH LINES.
 *
 * The corpus (fixtures/billing-research-replay-30d-*.json) is counts and ids
 * only. These tests pin what the replay found, and replay synthetic calls
 * shaped like each bucket through the code, so a change to the classifiers
 * that moves a whole bucket fails here.
 */
import { describe, it, expect } from 'vitest';
import corpus from './fixtures/billing-research-replay-30d-2026-11-09_2026-12-09.json';
import { classifyBillingRequest } from './billingTaxonomy';
import { classifyResearchRequest, isSideEffectReport } from './researchTaxonomy';

type Bucket = { line: string; old: { filed: boolean; dept: number | null; urgent: boolean }; new: { dept: number; reason: number; urgent: boolean; kind?: string }; n: number };
const billing = corpus.billing.buckets as Bucket[];
const research = corpus.research.buckets as Bucket[];
const sum = (bs: Bucket[], f: (b: Bucket) => boolean = () => true) => bs.filter(f).reduce((a, b) => a + b.n, 0);

describe('the corpus adds up', () => {
  it('every call is in exactly one bucket', () => {
    expect(sum(billing)).toBe(corpus.billing.calls);
    expect(sum(research)).toBe(corpus.research.calls);
  });
});

describe('billing: where the same words go on the Billing line', () => {
  it('a bill always files in Billing (4), on one of the nine reasons', () => {
    for (const b of billing.filter((b) => b.new.kind === 'bill')) {
      expect(b.new.dept).toBe(4);
      expect([65, 66, 68, 69, 70, 72, 79, 82, 548]).toContain(b.new.reason);
    }
  });
  it('a price never files in Billing', () => {
    for (const b of billing.filter((b) => b.new.kind === 'price')) expect([1, 2, 3, 9]).toContain(b.new.dept);
  });
  it('bills that landed elsewhere or filed nothing now reach Billing', () => {
    const bills = billing.filter((b) => b.new.kind === 'bill');
    expect(sum(bills, (b) => b.old.dept === 4)).toBeLessThan(sum(bills) / 4);
  });

  const SHAPES: Array<[string, number, number]> = [
    ['Patient received a statement for a visit and says she already paid the copay at the front desk.', 4, -1],
    ['Patient is requesting a refund for glasses that were never delivered.', 4, 69],
    ['Caller wants to know how much a multifocal lens upgrade costs for cataract surgery.', 2, 533],
    ['Caller wants to know the cost of new glasses since insurance does not cover them.', 1, 536],
    ['Patient says her eye drops are too expensive and cannot afford the copay.', 3, 210],
    ['Patient asking about the cost of a comprehensive eye exam.', 9, 179],
  ];
  for (const [text, dept, reason] of SHAPES) {
    it(`a call shaped like the corpus files in ${dept}${reason > 0 ? `/${reason}` : ''}: "${text.slice(0, 40)}…"`, () => {
      const c = classifyBillingRequest(text);
      expect(c.departmentId).toBe(dept);
      if (reason > 0) expect(c.requestReasonId).toBe(reason);
    });
  }
});

describe('research: where the same words go on the Research line', () => {
  it('every research call files in Research (11) or, for an urgent eye symptom, After Hours (8)', () => {
    for (const b of research) expect([11, 8]).toContain(b.new.dept);
    for (const b of research.filter((b) => b.new.dept === 11)) {
      expect(b.new.reason === 541 || (b.new.reason >= 219 && b.new.reason <= 230)).toBe(true);
    }
  });
  it('a side effect is urgent; a schedule change is not', () => {
    expect(isSideEffectReport('Since the study injection my eye is red and swollen')).toBe(true);
    expect(classifyResearchRequest('wants to change her clinical trial appointment time').classification.requestReasonId).toBe(223);
    expect(isSideEffectReport('wants to change her clinical trial appointment time')).toBe(false);
  });
});

describe('the after-hours billing pair', () => {
  it('moves only toward a more specific Billing reason', () => {
    for (const p of corpus.afterHoursBillingPair) if (p.old !== p.new) expect(p.old).toBe(548);
  });
});
