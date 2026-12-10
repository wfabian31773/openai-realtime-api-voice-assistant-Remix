/**
 * v297 30-DAY REPLAY (Wayne, 2026-12-08: about 30 days of real calls, before
 * and after, ids and counts only).
 *
 * fixtures/spanish-to-ocs-30d-2026-11-09_2026-12-08.json holds EVERY voice
 * ticket created Nov 9 - Dec 8 2026 PT (10,523), bucketed by line and by the
 * filing main actually made (department, type, reason, priority, surgeon or
 * not), with the call language the fixed code reads (the call's
 * set_spoken_language tag from Operations Hub; a transcript share before
 * tool payloads were logged). See the fixture's _about for the sources.
 * This runs the shipped rule over every bucket and pins the outcome.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OCS_HUB_DEPARTMENT_ID,
  OCS_OTHER_REASON_ID,
  OCS_OTHER_REQUEST_TYPE_ID,
  SPANISH_OUTREACH_REQUEST_TYPE_ID,
  SPANISH_OUTREACH_SCHEDULING_REASON_ID,
  routeSpanishSchedulingToOcs,
} from './spanishSchedulingToOcs';

interface Bucket {
  line: string; dept: number; type: number | null; reason: number | null; priority: string;
  askSpent: boolean; noProvider: boolean; lang: 'es' | 'other' | 'none'; n: number;
}
const fx = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'spanish-to-ocs-30d-2026-11-09_2026-12-08.json'), 'utf8'),
) as { tickets: number; buckets: Bucket[]; movedTicketIds: Record<string, string[]> };

/** Lines whose filings pass the two chokepoints (createTicketDurable, submitSimplifiedTicket). PCP and NPX outreach do not. */
const WIRED = new Set(['optical', 'surgery', 'tech', 'records', 'no-ivr']);

function after(b: Bucket) {
  const filing = {
    departmentId: b.dept,
    ...(b.type != null ? { requestTypeId: b.type } : {}),
    ...(b.reason != null ? { requestReasonId: b.reason } : {}),
    priority: b.priority,
    ...(b.askSpent ? { routingAskExhausted: true } : {}),
    ...(b.noProvider ? {} : { providerId: 1 }),
  };
  const lang = b.lang === 'es' ? 'es' : b.lang === 'other' ? 'en' : undefined;
  return WIRED.has(b.line) ? routeSpanishSchedulingToOcs(filing, lang) : { params: filing, rule: null };
}

const results = fx.buckets.map((b) => ({ b, r: after(b) }));
const moved = results.filter(({ r }) => r.rule !== null);
const sum = (xs: { b: Bucket }[]) => xs.reduce((n, x) => n + x.b.n, 0);

describe('30-day replay, Nov 9 - Dec 8 2026', () => {
  it('covers every voice ticket in the window', () => {
    expect(sum(results)).toBe(10523);
    expect(fx.tickets).toBe(10523);
    expect(sum(results.filter(({ b }) => b.lang === 'es'))).toBe(1782);
  });

  it('moves 701 Spanish filings: 413 scheduling (370 at v297, +43 R-030 at v315) to 15/57/299, +288 catch-alls (decision 1) to 15/75/545', () => {
    const per: Record<string, number> = {};
    for (const { b, r } of moved) {
      const k = `${b.line}:${b.dept}->15:${r.rule}`;
      per[k] = (per[k] ?? 0) + b.n;
      expect(r.params.departmentId).toBe(OCS_HUB_DEPARTMENT_ID);
      if (r.rule === 'OTHER') {
        expect([r.params.requestTypeId, r.params.requestReasonId]).toEqual([OCS_OTHER_REQUEST_TYPE_ID, OCS_OTHER_REASON_ID]);
      } else {
        expect(r.params.requestTypeId).toBe(SPANISH_OUTREACH_REQUEST_TYPE_ID);
        expect(r.params.requestReasonId).toBe(SPANISH_OUTREACH_SCHEDULING_REASON_ID);
      }
    }
    expect(per).toEqual({
      'optical:9->15:R-028': 198,
      'optical:9->15:R-038': 8,
      'surgery:9->15:R-028': 47,
      'surgery:9->15:R-038': 1,
      'surgery:2->15:R-038': 46,
      'no-ivr:9->15:R-028': 48,
      'no-ivr:9->15:R-038': 1,
      'records:9->15:R-028': 10,
      'records:9->15:R-038': 1,
      'tech:9->15:R-028': 10,
      // v315: a Spanish cancel or confirm that files (R-030).
      'no-ivr:9->15:R-030': 26,
      'optical:9->15:R-030': 7,
      'records:9->15:R-030': 8,
      'surgery:9->15:R-030': 2,
      // v315 decision 1: the four catch-alls, by the filed department. The
      // buckets carry no text, so the text guards (symptom, results or
      // medication, eyewear) are not applied here: an upper bound. The
      // 30-day replay on real text is in the PR.
      'optical:1->15:OTHER': 198,
      'optical:3->15:OTHER': 26,
      'records:1->15:OTHER': 1,
      'records:3->15:OTHER': 1,
      'records:9->15:OTHER': 1,
      'surgery:1->15:OTHER': 10,
      'surgery:2->15:OTHER': 3,
      'surgery:3->15:OTHER': 6,
      'surgery:9->15:OTHER': 21,
      'tech:3->15:OTHER': 21,
    });
    expect(sum(moved)).toBe(701);
    // The ids behind those counts are in the fixture, line by line.
    const ids = Object.fromEntries(Object.entries(fx.movedTicketIds).map(([k, v]) => [k, v.length]));
    // (v297's R-028/R-038 ids; the v315 R-030 buckets are counts only.)
    expect(ids).toEqual({ 'no-ivr': 49, optical: 206, records: 11, surgery: 94, tech: 10 });
  });

  it('moves no English, other-language or untagged call (0 of 8,741)', () => {
    const nonEs = results.filter(({ b }) => b.lang !== 'es');
    expect(sum(nonEs)).toBe(8741);
    expect(nonEs.filter(({ r }) => r.rule !== null)).toEqual([]);
  });

  it('moves no urgent filing: urgent wins over language', () => {
    expect(moved.filter(({ b }) => b.priority === 'urgent' || (b.dept === 8 && b.type === 34))).toEqual([]);
    const spanishUrgent = results.filter(({ b }) => b.lang === 'es' && b.priority === 'urgent');
    expect(sum(spanishUrgent)).toBe(33);
    expect(spanishUrgent.every(({ b, r }) => r.params.departmentId === b.dept && r.rule === null)).toBe(true);
  });

  it('leaves records, pre-op drops and surgery-with-surgeon where they were filed; cancel/confirm move only under R-030', () => {
    for (const { b, r } of moved) {
      if (r.rule === 'OTHER') continue; // v315 decision 1: the four catch-alls, tested above
      expect(b.dept === 9 || b.dept === 2).toBe(true);
      expect(b.type).not.toBe(65);
      if ([148, 149].includes(b.reason ?? -1)) expect(r.rule).toBe('R-030');
      if (b.dept === 2) expect(b.askSpent && b.noProvider).toBe(true);
      expect(['R-028', 'R-030', 'R-038']).toContain(r.rule);
    }
  });
});
