/** v312 — card numbers in every form a caller or the transcript can produce. Synthetic fixture (public test card), no PHI. */
import { describe, it, expect } from 'vitest';
import fixture from './fixtures/card-forms-v312.json';
import { redactCardNumbers } from './billingTaxonomy';

describe('card forms fixture', () => {
  for (const c of fixture.cases) {
    it(`${c.id} ${c.form}: ${c.expectRedacted ? 'removed' : 'left alone'}`, () => {
      const r = redactCardNumbers(c.text);
      expect(r.removed).toBe(c.expectRedacted);
      if (c.expectRedacted) expect(/(\p{Nd}[\s.\-–—,]{0,3}){13,}/u.test(r.value)).toBe(false);
      else expect(r.value).toBe(c.text);
    });
  }
});
