/**
 * v297 EMPIRICAL REPLAY (Wayne, 2026-12-08: "ensure the fixes are empirical").
 *
 * The real calls, redacted (fixtures/spanish-to-ocs-2026-12-08.json): the
 * department main filed each one to, read from the Support Center ticket and
 * its transfer events, against the department the fixed code files it to.
 * The language is the call's own, read from its transcript. Ids and counts
 * only; no patient details are in the fixture.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { routeSpanishSchedulingToOcs } from './spanishSchedulingToOcs';
import { detectCrossQueue } from '../tools/queueRouting';
import { assessUrgentSymptom } from './urgentSymptomOnLine';

interface Call {
  ticket: string;
  line: string;
  filed: { departmentId: number; requestTypeId?: number; requestReasonId?: number; priority: string; routingAskExhausted?: boolean; providerPresent?: boolean };
  staffMovedTo: number | null;
  language: 'es' | 'en';
  routingText?: string;
}
const corpus = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'spanish-to-ocs-2026-12-08.json'), 'utf8')) as { calls: Call[]; auditExamples: string[] };

function replay(c: Call): number {
  const { providerPresent, ...filed } = c.filed;
  return routeSpanishSchedulingToOcs({ ...filed, ...(providerPresent ? { providerId: 1 } : {}) }, c.language).params.departmentId as number;
}
const byTicket = new Map(corpus.calls.map((c) => [c.ticket, c]));

describe('the audit examples, old code vs fixed code', () => {
  // ticket -> [department main filed to, department the fixed code files to]
  const expected: Record<string, [number, number]> = {
    'VA-95039': [9, 15], // optical line, reschedule redirected to the Hub (147)
    'VA-95268': [9, 15], // optical line, new appointment redirected to the Hub (146)
    'VA-95347': [9, 15], // surgery line, reschedule redirected to the Hub (147)
    'VA-95253': [2, 15], // surgery line, no surgeon after the ask: G6 consult -> R-038
    'VA-95141': [2, 15], // surgery line, no surgeon after the ask: G6 consult -> R-038
    // NOT moved by this change, and why (see the PR):
    'VA-95279': [2, 2], // filed WITH provider 106 attached (an OD) and no ask-spent flag: the surgeon-tie fix (vf/surgery-surgeon-tie) refiles it; then this rule takes it to OCS
    'VA-95177': [1, 15], // filed Optical Other: v302 reads it as a visit ask, and v315 decision 1 moves a Spanish caller's catch-all to the OCS Hub
    'VA-95009': [8, 8], // the after-hours teardown floor files everything to After Hours (vf/afterhours-cancel-reschedule)
  };
  it.each(Object.entries(expected))('%s: %j', (ticket, [before, after]) => {
    const c = byTicket.get(ticket)!;
    expect(c.language).toBe('es');
    expect(c.filed.departmentId).toBe(before);
    expect(replay(c)).toBe(after);
  });

  it('none of them is an urgent-list call (urgent would win and stay in After Hours)', () => {
    for (const t of corpus.auditExamples) {
      const text = byTicket.get(t)!.routingText!;
      expect(assessUrgentSymptom({ texts: [text] }).status).not.toBe('urgent');
    }
  });

  it("main's own routing reproduces the Hub redirect from the redacted text, so the old column is the code's, not a guess", () => {
    expect(detectCrossQueue(byTicket.get('VA-95039')!.routingText!, 1)).toMatchObject({ departmentId: 9, requestReasonId: 147 });
    expect(detectCrossQueue(byTicket.get('VA-95268')!.routingText!, 1)).toMatchObject({ departmentId: 9, requestReasonId: 146 });
    expect(detectCrossQueue(byTicket.get('VA-95347')!.routingText!, 2)).toMatchObject({ departmentId: 9, requestReasonId: 147 });
    // VA-95177 is a third-person visit ask on the optical line: v302 (#559)
    // routes it to the HVA Hub, and the Spanish rule still moves it on to the
    // OCS Hub (the replay cases above).
    expect(detectCrossQueue(byTicket.get('VA-95177')!.routingText!, 1)).toMatchObject({ departmentId: 9 });
  });
});

describe('every candidate filing in the window', () => {
  it('only Spanish calls change, and only to the OCS Hub', () => {
    for (const c of corpus.calls) {
      const after = replay(c);
      if (after !== c.filed.departmentId) {
        expect(c.language).toBe('es');
        expect(after).toBe(15);
      }
    }
  });

  it('ENGLISH: not one English filing changes', () => {
    const english = corpus.calls.filter((c) => c.language === 'en');
    expect(english.length).toBeGreaterThan(30);
    expect(english.filter((c) => replay(c) !== c.filed.departmentId)).toEqual([]);
  });

  it('Spanish cancel/confirm, pre-surgery drops and non-Hub filings stay', () => {
    const stays = corpus.calls.filter((c) => c.language === 'es' && replay(c) === c.filed.departmentId);
    for (const c of stays) {
      const f = c.filed;
      const hubScheduling = f.departmentId === 9 && (f.requestTypeId ?? 32) === 32 && ![148, 149].includes(f.requestReasonId ?? 0);
      expect(hubScheduling).toBe(false);
    }
  });

  it('the counts the PR reports', () => {
    const spanish = corpus.calls.filter((c) => c.language === 'es');
    const moved = spanish.filter((c) => replay(c) !== c.filed.departmentId);
    const perLine: Record<string, number> = {};
    for (const c of moved) perLine[`${c.line}:${c.filed.departmentId}->15`] = (perLine[`${c.line}:${c.filed.departmentId}->15`] ?? 0) + 1;
    expect({ calls: corpus.calls.length, spanish: spanish.length, moved: moved.length, perLine }).toEqual({
      calls: 70,
      spanish: 26,
      // v315: +1 no-ivr Spanish cancel/confirm that filed (R-030); decision 1
      // adds 1 optical and 1 surgery catch-all.
      moved: 20,
      perLine: { 'optical:9->15': 11, 'optical:1->15': 1, 'surgery:9->15': 2, 'surgery:2->15': 3, 'no-ivr:9->15': 3 },
    });
  });
});
