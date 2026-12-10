// No catastrophic backtracking in the readers #580 added (Codez, ticketing-app
// #514): a repeated group whose alternatives overlap ("contact lens" beside
// "contact" and "lens", "eye exam" beside "eye" and "exam", "patient's" beside
// "[a-z]+'s") tries every split of the run, so 25 repeats took seconds per
// call. Synthetic text only.
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { recordsLinePurpose } from '../../shared/records-request-intent';
import {
  asksForRecords, recordsAskEvidence, recordsAskKind, recordsLineDestination, recordsRedirectFor,
  recordsWorkToLog, wantsAPrescriptionOrResults, withoutRecordsSubjects,
} from './recordsAsk';
import {
  asksForAChange, asksOnlyAboutHeldAppointment, callerWillCallTheOffice, heldVisitFitsTheAsk,
  namesAHeldDate, visitsTheAskCanMean, type HeldAppointment,
} from './heldAppointmentAsk';

const LIMIT_MS = 100;
const held: HeldAppointment[] = [{ date: '2026-12-18', time: '9:30 AM', office: 'Main office', kind: 'surgery' }];
const now = new Date('2026-12-10T17:00:00Z');
const READERS: ((t: string) => unknown)[] = [
  recordsAskKind, asksForRecords, recordsAskEvidence, recordsRedirectFor, recordsLineDestination, recordsWorkToLog,
  wantsAPrescriptionOrResults, withoutRecordsSubjects, recordsLinePurpose,
  asksOnlyAboutHeldAppointment, asksForAChange, callerWillCallTheOffice,
  (t) => visitsTheAskCanMean(t, held, now), (t) => heldVisitFitsTheAsk(t, held, now), (t) => namesAHeldDate(t, held, now),
];

function slowest(text: string): number {
  let worst = 0;
  for (const read of READERS) {
    const start = performance.now();
    read(text);
    worst = Math.max(worst, performance.now() - start);
  }
  return worst;
}

describe('records and held-visit readers: no catastrophic backtracking', () => {
  it.each([
    // Each took seconds per call on the old patterns.
    'records ' + 'contact lens '.repeat(25) + 'help',
    'records need ' + 'eye exam '.repeat(25) + 'help',
    'a copy of the ' + 'contact lenses '.repeat(25) + 'help',
    'fax ' + "patient's ".repeat(25) + 'help',
  ])('known repro reads in under 100 ms: %s', (text) => {
    expect(slowest(text)).toBeLessThan(LIMIT_MS);
  });

  const TOKENS = [
    'contact lens ', 'contact lenses ', 'most recent ', 'eye exam ', 'retinal exam ', 'diabetic eye exam ', "patient's ",
    'the ', 'my ', 'medical records ', 'records ', 'chart ', 'copy of ', 'copy of the ', 'send ', 'fax ', 'fax number ',
    'to the ', 'report ', 'notes ', 'when ', 'audit ', 'was seen ', 'seen or scheduled ', 'dates of ', 'pre-op ',
    'test results ', 'records for ', 'and ', 'with ', 'prescription ', 'what time ', 'december 18 ', '12/18 ', 'friday ',
    'call the office ', 'surgery ', 'personal injury ', 'refill ', 'primary care ', 'confirm ', "don't ", '- ', '  ',
  ];
  const PREFIXES = [
    '', 'records ', 'records need ', 'send ', 'fax ', 'copy of my ', 'a copy of the ', 'fax number for ', 'verify whether ',
    'audit ', 'dates of ', 'history of ', 'prescription ', 'explain what ', "don't fax ", 'records for ',
    'was she seen ', 'copy of my test ', 'what time is my ', 'confirm my ', 'i will call the office ',
  ];
  const cases = PREFIXES.flatMap((prefix) => TOKENS.flatMap((token) => [30, 60].map((n) =>
    [`${JSON.stringify(prefix)} + ${JSON.stringify(token)} x ${n}`, `${prefix}${token.repeat(n)}zzz`] as const)));

  it(`${cases.length} adversarial inputs each read in under ${LIMIT_MS} ms`, () => {
    const slow = cases.map(([name, text]) => [name, slowest(text)] as const).filter(([, ms]) => ms >= LIMIT_MS);
    expect(slow).toEqual([]);
  });
});
