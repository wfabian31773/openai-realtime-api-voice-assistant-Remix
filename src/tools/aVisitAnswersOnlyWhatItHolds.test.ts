/**
 * Codex P1/P2 on #580 (aa99774): a held visit answers only what it holds.
 * Synthetic fixtures only; no call content.
 */
import { describe, expect, it } from 'vitest';
import { visitsTheAskCanMean, type HeldAppointment } from './heldAppointmentAsk';

const now = new Date('2026-12-10T17:00:00Z');

describe('a held visit answers only what it holds (Codex P1 on #580, aa99774)', () => {
  const noTime: HeldAppointment[] = [{ date: '2026-12-18', office: 'Main office' }];
  const timed: HeldAppointment[] = [{ date: '2026-12-18', time: '9:30 AM', office: 'Main office' }];
  it('a time asked about, with no time on the visit, files', () => {
    expect(visitsTheAskCanMean('What time is my December 18 appointment?', noTime, now)).toEqual([]);
  });
  it('a time asked about, with a time on the visit, is answered', () => {
    expect(visitsTheAskCanMean('What time is my December 18 appointment?', timed, now)).toHaveLength(1);
  });
  it('the office asked about, with no office on the visit, files', () => {
    expect(visitsTheAskCanMean('Which office is my December 18 appointment at?', [{ date: '2026-12-18', time: '9:30 AM' }], now)).toEqual([]);
  });
  it('a plain confirmation is still answered by the date', () => {
    expect(visitsTheAskCanMean('Can you confirm my December 18 appointment?', noTime, now)).toHaveLength(1);
  });
});

describe('a slash date with a year means that year (Codex P2 on #580, aa99774)', () => {
  const nextYear: HeldAppointment[] = [{ date: '2027-12-18', time: '9:30 AM', office: 'Main office' }];
  it.each(['Can you confirm my appointment on 12/18/2026?', 'Can you confirm my appointment on 12/18/26?'])('%s with only a 2027 visit files', (t) => {
    expect(visitsTheAskCanMean(t, nextYear, now)).toEqual([]);
  });
});

describe('a written year means that year (Codex P1 on #580, d026630)', () => {
  const thisYear: HeldAppointment[] = [{ date: '2026-12-18', time: '9:30 AM', office: 'Main office' }];
  it.each(['Can you confirm my December 18, 2027 appointment?', 'Can you confirm my appointment on Dec 18th 2027?'])('%s with only a 2026 visit files', (t) => {
    expect(visitsTheAskCanMean(t, thisYear, now)).toEqual([]);
  });
  it('the same year is still answered', () => {
    expect(visitsTheAskCanMean('Can you confirm my December 18, 2026 appointment?', thisYear, now)).toHaveLength(1);
  });
});

describe('a spoken date is not read, so the call files (Codex P2 on #580, 1b96aa5)', () => {
  const held: HeldAppointment[] = [{ date: '2026-12-18', time: '9:30 AM', office: 'Main office' }];
  it.each(['Can you confirm my appointment on December twentieth?', 'Can you confirm my December the eighteenth appointment?'])('%s files', (t) => {
    expect(visitsTheAskCanMean(t, held, now)).toEqual([]);
  });
});
