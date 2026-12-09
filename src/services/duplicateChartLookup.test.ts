/**
 * v308 — THE SAME PATIENT, CHARTED UNDER ANOTHER SURNAME (VA-95820).
 *
 * The caller's name and date of birth verified exactly one chart, and it was
 * empty: no visit past or future. Her real chart, with a consult the next day,
 * carries the same first name, date of birth and phone under a surname one
 * letter different, so it was never a candidate, and the PCP agent told her she
 * had no appointment. 15 PCP calls since 2026-11-16 had a chart with this date
 * of birth on the caller's own number holding an appointment that existed at
 * call time; their lookups all answered "none".
 *
 * Part 1, the sibling-chart fallback, and its controls.
 * Part 2, the caller's own number (`requireDobOnPhone`): a chart on that number
 * is used only when its date of birth AND first name are the ones said.
 *
 * Real `lookupPatient` / `verifyPatient` / `findByPhone` / `siblingCharts` over
 * a faked Console pool; only the PersonID join is faked. Every name, number and
 * date is synthetic and reproduces only the shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
});

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('pg', () => ({
  default: { Pool: class { query = (...a: unknown[]) => query(...a); on() {} end() { return Promise.resolve(); } } },
}));
vi.mock('./consoleDirectory', () => ({ isDirectoryConfigured: () => false, lookupLocation: async () => null }));

import { __resetPoolForTests, __resetMirrorBreakerForTests, siblingCharts, sameFirstName } from './patientVerification';
import { scheduleLookupService, type PatientScheduleContext } from './scheduleLookupService';

const PHONE = '555-555-0308';
const DIGITS = '5555550308';
const OTHER = '5555550999';
const DOB = '1950-04-05';

type R = {
  person_id: string; person_nbr: string | null; first_name: string; last_name: string; date_of_birth: string;
  has_medical_record: boolean; language: null; phones: (string | null)[]; source_updated_at?: string | null;
};
const pid = (id: string) => `00000000-0000-4000-8000-0000000003${id}`;
const chart = (id: string, first: string, last: string, opts: Partial<R> = {}): R => ({
  person_id: pid(id), person_nbr: `8${id}`, first_name: first, last_name: last, date_of_birth: DOB,
  has_medical_record: true, language: null, phones: [DIGITS, null, null, null, null],
  source_updated_at: '2024-01-01T00:00:00', ...opts,
});
const last10 = (p: string | null) => String(p ?? '').replace(/\D/g, '').slice(-10);

/**
 * The Console, answering each statement the way its SQL would: surname + date
 * of birth, the number, and the sibling read (same date of birth, another
 * person, sharing a number of that chart or the extra one).
 */
let people: R[] = [];
let siblingReads = 0;
let siblingFails = false;
function fakeConsole() {
  query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (/si_appointment_facts/.test(sql)) return { rows: [] };
    if (/WITH me AS/.test(sql)) {
      siblingReads += 1;
      if (siblingFails) throw new Error('timeout');
      const [me, dob, extra] = params as [string, string, string];
      const mine = people.find((p) => p.person_id === me);
      const nums = new Set([...(mine?.phones ?? []).map(last10), extra].filter((n) => n && n.length === 10));
      return { rows: people.filter((p) => p.person_id !== me && p.date_of_birth === dob && p.phones.some((n) => nums.has(last10(n)))) };
    }
    if (/lower\(last_name\) = lower\(\$1\)/.test(sql)) {
      const [last, dob] = params as [string, string];
      return { rows: people.filter((p) => p.last_name.toLowerCase() === String(last).toLowerCase() && p.date_of_birth === dob) };
    }
    if (/WHERE right\(regexp_replace\(coalesce\(cell_phone/.test(sql)) {
      const [n] = params as [string];
      return { rows: people.filter((p) => p.phones.some((x) => last10(x) === n)) };
    }
    return { rows: [] };
  });
}

/** The PersonID join: who has a schedule is set per test. */
let schedules: Record<string, number> = {};
const joined = (personId: string, matchedBy: any): PatientScheduleContext => {
  const n = schedules[personId] ?? 0;
  if (!n) return { patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0, scheduleReadStatus: 'available', matchedBy };
  return {
    patientFound: true, patientName: 'Row Spelling', matchedBy, scheduleReadStatus: 'available',
    upcomingAppointments: [{ date: 'Thursday, December 10', isoDate: '2026-12-10', time: '9:00 AM', location: 'Example Office', provider: 'Example Surgeon, MD', type: 'Consult', status: 'Active' } as any],
    pastAppointments: [], totalAppointmentsFound: n,
    identity: { unique: true, candidateCount: 1, candidates: [] },
  };
};

beforeEach(() => {
  query.mockReset();
  __resetPoolForTests();
  __resetMirrorBreakerForTests();
  process.env.OBS_CONSOLE_DATABASE_URL = 'postgres://fake/console';
  for (const k of ['info', 'log', 'warn'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  vi.spyOn(scheduleLookupService, 'lookupByPersonId').mockImplementation(async (id, matchedBy) => joined(id, matchedBy));
  people = [];
  schedules = {};
  siblingReads = 0;
  siblingFails = false;
  fakeConsole();
});

const ask = (over: Record<string, unknown> = {}) =>
  scheduleLookupService.lookupPatient({ firstName: 'Testa', lastName: 'Ortiz', dateOfBirth: DOB, logIdentifiers: false, ...over } as any);

describe('part 1 — an empty verified chart looks for the same patient under another surname', () => {
  it('VA-95820 shape: the empty chart hands over to the one sibling that holds the schedule', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Testa', 'Ortis')];
    schedules = { [pid('02')]: 3 };
    const ctx = await ask();
    expect(ctx.patientFound).toBe(true);
    expect(ctx.matchedBy).toBe('name_and_dob');
    expect(ctx.upcomingAppointments).toHaveLength(1);
    expect(ctx.patientData?.personId).toBe(pid('02'));
    expect(ctx.patientData?.lastName).toBe('Ortis');
    expect(ctx.chartsOnFile).toBe(2);
    expect(ctx.alsoKnownAs).toEqual(['Ortiz']);
    expect(ctx.identityUnconfirmed).toBe(false);
  });

  it('the sibling is found through the CALLER\'s number when the empty chart carries none', async () => {
    people = [chart('01', 'Testa', 'Ortiz', { phones: [null, null, null, null, null] }), chart('02', 'Testa', 'Ortis')];
    schedules = { [pid('02')]: 1 };
    expect((await ask()).upcomingAppointments).toHaveLength(0);
    expect((await ask({ phone: PHONE, requireDobOnPhone: true })).patientData?.personId).toBe(pid('02'));
  });

  it('control: a different first name on the same number is somebody else — the empty chart stands', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Rosa', 'Ortis')];
    schedules = { [pid('02')]: 3 };
    const ctx = await ask();
    expect(ctx.patientData?.personId).toBe(pid('01'));
    expect(ctx.upcomingAppointments).toEqual([]);
    expect(ctx.totalAppointmentsFound).toBe(0);
  });

  it('control: no shared phone, no merge', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Testa', 'Ortis', { phones: [OTHER, null, null, null, null] })];
    schedules = { [pid('02')]: 3 };
    expect((await ask()).patientData?.personId).toBe(pid('01'));
  });

  it('control: a different date of birth is never a sibling', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Testa', 'Ortis', { date_of_birth: '1950-04-06' })];
    schedules = { [pid('02')]: 3 };
    expect((await ask()).patientData?.personId).toBe(pid('01'));
  });

  it('control: a chart that already has a schedule never looks for siblings — today\'s answers do not move', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Testa', 'Ortis')];
    schedules = { [pid('01')]: 2, [pid('02')]: 5 };
    const ctx = await ask();
    expect(ctx.patientData?.personId).toBe(pid('01'));
    expect(siblingReads).toBe(0);
  });

  it('control: two siblings with schedules — it does not choose', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Testa', 'Ortis'), chart('03', 'Testa', 'Hortiz')];
    schedules = { [pid('02')]: 1, [pid('03')]: 1 };
    const ctx = await ask();
    expect(ctx.patientData?.personId).toBe(pid('01'));
    expect(ctx.upcomingAppointments).toEqual([]);
  });

  it('control: the sibling read failing keeps the verified chart, nothing lost', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Testa', 'Ortis')];
    schedules = { [pid('02')]: 1 };
    siblingFails = true;
    const ctx = await ask();
    expect(ctx.patientFound).toBe(true);
    expect(ctx.patientData?.personId).toBe(pid('01'));
  });

  it('control: the same-surname duplicate (v179) still answers as before', async () => {
    people = [chart('01', 'Testa', 'Ortiz', { has_medical_record: false }), chart('02', 'Testa', 'Ortiz')];
    schedules = { [pid('02')]: 1 };
    const ctx = await ask();
    expect(ctx.patientData?.personId).toBe(pid('02'));
    expect(ctx.chartsOnFile).toBe(2);
  });

  it('siblingCharts itself: folded first name, same date of birth, never the chart itself', async () => {
    people = [chart('01', 'Testa', 'Ortiz'), chart('02', 'Testá', 'Ortis'), chart('03', 'Tess', 'Ortis')];
    const s = await siblingCharts(pid('01'), 'Testa', DOB);
    expect(s.map((p) => p.personId)).toEqual([pid('02')]);
    expect(sameFirstName('Testa', 'Tes')).toBe(true);
    expect(sameFirstName('Testa', 'Rosa')).toBe(false);
  });
});

describe('part 2 — the caller\'s own number, with the date of birth required to match', () => {
  it('VA-95838 shape: surname misheard, the one chart on the number carries the stated date of birth and first name', async () => {
    people = [chart('05', 'Testa', 'Quintero')];
    schedules = { [pid('05')]: 2 };
    const ctx = await ask({ lastName: 'Kintero', phone: PHONE, requireDobOnPhone: true });
    expect(ctx.patientFound).toBe(true);
    expect(ctx.matchedBy).toBe('phone');
    expect(ctx.dobConfirmedOnPhoneMatch).toBe(true);
    expect(ctx.identityUnconfirmed).toBe(false);
    expect(ctx.upcomingAppointments).toHaveLength(1);
  });

  it('control: the chart on the number has a DIFFERENT date of birth — refused, nobody is read', async () => {
    people = [chart('05', 'Testa', 'Quintero', { date_of_birth: '1951-04-05' })];
    schedules = { [pid('05')]: 2 };
    const ctx = await ask({ lastName: 'Kintero', phone: PHONE, requireDobOnPhone: true });
    expect(ctx.upcomingAppointments).toEqual([]);
    expect(ctx.dobConfirmedOnPhoneMatch).toBeUndefined();
    expect(ctx.patientData?.personId).toBeUndefined();
  });

  it('control: same date of birth, different first name (a relative on the line) — refused', async () => {
    people = [chart('05', 'Rosa', 'Quintero')];
    schedules = { [pid('05')]: 2 };
    const ctx = await ask({ lastName: 'Kintero', phone: PHONE, requireDobOnPhone: true });
    expect(ctx.upcomingAppointments).toEqual([]);
    expect(ctx.patientData?.personId).toBeUndefined();
  });

  it('control: several people on the number is still nobody', async () => {
    people = [chart('05', 'Testa', 'Quintero'), chart('06', 'Testa', 'Quintero', { date_of_birth: '1980-01-01' })];
    schedules = { [pid('05')]: 2 };
    const ctx = await ask({ lastName: 'Kintero', phone: PHONE, requireDobOnPhone: true });
    expect(ctx.upcomingAppointments).toEqual([]);
  });

  it('control: without requireDobOnPhone a phone match is the caller-ID owner, unconfirmed, exactly as before', async () => {
    people = [chart('05', 'Testa', 'Quintero', { date_of_birth: '1951-04-05' })];
    schedules = { [pid('05')]: 2 };
    const ctx = await ask({ lastName: 'Kintero', phone: PHONE });
    expect(ctx.matchedBy).toBe('phone');
    expect(ctx.identityUnconfirmed).toBe(true);
    expect(ctx.dobConfirmedOnPhoneMatch).toBeUndefined();
  });

  it('control: the name and date of birth still win over the number when both match', async () => {
    people = [chart('01', 'Testa', 'Ortiz')];
    schedules = { [pid('01')]: 1 };
    const ctx = await ask({ phone: PHONE, requireDobOnPhone: true });
    expect(ctx.matchedBy).toBe('name_and_dob');
    expect(ctx.dobConfirmedOnPhoneMatch).toBeUndefined();
  });
});
