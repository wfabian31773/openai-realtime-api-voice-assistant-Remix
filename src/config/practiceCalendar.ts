/**
 * src/config/practiceCalendar.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * WHICH DAYS AZUL VISION IS CLOSED. One place, read by everything that asks:
 * the knowledge pack every agent speaks from, the outbound dialler, and the
 * on-call rotation. Pure: no clock, no database.
 *
 * WAYNE'S RULING (2026-12-09, after an agent told a caller the offices were
 * closed on Martin Luther King Day while 34 of 34 clinics were scheduled):
 *
 *   CLOSED: New Year's Day, Presidents' Day, Memorial Day, Independence Day
 *           (observed), Labor Day, Thanksgiving and the day after,
 *           Christmas Eve, Christmas Day, New Year's Eve.
 *   OPEN:   Martin Luther King Day, Juneteenth, Columbus Day, Veterans Day.
 *
 * The schedules agree: on the closed days there are no templates or kept
 * visits at the clinics, on the open days there are (MLK 2026: 1,206 kept
 * visits at 30 clinics against 1,379 the Monday before; Juneteenth 2026:
 * 1,453 against 1,354). Before this file the agent was only ever told
 * "closed on major holidays" and decided for itself which ones counted.
 *
 * To change a day, change it HERE and nowhere else.
 * ─────────────────────────────────────────────────────────────────────────────
 */

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** A fixed-date federal holiday moves to Friday on a Saturday, Monday on a Sunday. */
export function observedDate(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  const wd = d.getUTCDay();
  if (wd === 6) d.setUTCDate(d.getUTCDate() - 1);
  if (wd === 0) d.setUTCDate(d.getUTCDate() + 1);
  return iso(d);
}

export function nthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): string {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  return iso(new Date(Date.UTC(year, month - 1, 1 + offset + (n - 1) * 7)));
}

export function lastWeekdayOfMonth(year: number, month: number, weekday: number): string {
  const last = new Date(Date.UTC(year, month, 0));
  last.setUTCDate(last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7));
  return iso(last);
}

export interface CalendarDay {
  date: string; // YYYY-MM-DD
  label: string;
}

/**
 * The eleven federal holidays (observed). New Year's Day is asked for twice:
 * when January 1 of NEXT year falls on a Saturday it is observed on December
 * 31 of THIS year, so that date belongs to this year's list (Codex P2 on
 * #357). The year filter in `federalHolidaysFor` drops this year's own New
 * Year's Day when it lands in the year before.
 */
function fixed(year: number, month: number, day: number, name: string): CalendarDay {
  const date = observedDate(year, month, day);
  const nominal = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { date, label: date === nominal ? name : `${name} (observed)` };
}

function federalHolidayDays(year: number): CalendarDay[] {
  return [
    fixed(year, 1, 1, "New Year's Day"),
    fixed(year + 1, 1, 1, "New Year's Day"),
    { date: nthWeekdayOfMonth(year, 1, 1, 3), label: "Martin Luther King Jr. Day" },
    { date: nthWeekdayOfMonth(year, 2, 1, 3), label: "Presidents' Day" },
    { date: lastWeekdayOfMonth(year, 5, 1), label: "Memorial Day" },
    fixed(year, 6, 19, "Juneteenth"),
    fixed(year, 7, 4, "Independence Day"),
    { date: nthWeekdayOfMonth(year, 9, 1, 1), label: "Labor Day" },
    { date: nthWeekdayOfMonth(year, 10, 1, 2), label: "Columbus Day" },
    fixed(year, 11, 11, "Veterans Day"),
    { date: nthWeekdayOfMonth(year, 11, 4, 4), label: "Thanksgiving" },
    fixed(year, 12, 25, "Christmas Day"),
  ].filter((d) => d.date.startsWith(`${year}-`));
}

/** The federal holidays the practice KEEPS OPEN. Wayne, 2026-12-09. */
const OPEN_FEDERAL_HOLIDAY_LABELS: ReadonlySet<string> = new Set([
  "Martin Luther King Jr. Day",
  "Juneteenth",
  "Columbus Day",
  "Veterans Day",
]);

function isOpenLabel(label: string): boolean {
  return OPEN_FEDERAL_HOLIDAY_LABELS.has(label.replace(/ \(observed\)$/, ""));
}

/** Every federal holiday (observed) in `year`, open or closed, sorted. */
export function federalHolidaysFor(year: number): string[] {
  return federalHolidayDays(year)
    .map((d) => d.date)
    .sort();
}

/** The federal holidays the practice keeps its offices open, sorted. */
export function practiceOpenHolidaysFor(year: number): string[] {
  return federalHolidayDays(year)
    .filter((d) => isOpenLabel(d.label))
    .map((d) => d.date)
    .sort();
}

/**
 * The weekdays the practice is closed for a holiday in `year`, with a name,
 * sorted and de-duplicated (Christmas Eve is also the observed Christmas Day
 * when December 25 is a Saturday). Weekends are closed anyway and are left to
 * whoever asks about weekends.
 */
export function practiceClosedHolidayDays(year: number): CalendarDay[] {
  const thanksgiving = nthWeekdayOfMonth(year, 11, 4, 4);
  const dayAfter = new Date(`${thanksgiving}T00:00:00Z`);
  dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
  // Christmas Eve and New Year's Eve come first so that, when a federal
  // holiday is observed on the same day (Friday December 24, 2027 is both),
  // the day carries the name a caller would use for it.
  const days: CalendarDay[] = [
    { date: `${year}-12-24`, label: "Christmas Eve" },
    { date: `${year}-12-31`, label: "New Year's Eve" },
    ...federalHolidayDays(year).filter((d) => !isOpenLabel(d.label)),
    { date: iso(dayAfter), label: "the Friday after Thanksgiving (Black Friday)" },
  ];
  const seen = new Set<string>();
  return days
    .filter((d) => d.date.startsWith(`${year}-`))
    .sort((a, b) => a.date.localeCompare(b.date))
    .filter((d) => (seen.has(d.date) ? false : (seen.add(d.date), true)));
}

/** The dates the practice is closed for a holiday in `year`, sorted. */
export function practiceClosedHolidaysFor(year: number): string[] {
  return practiceClosedHolidayDays(year).map((d) => d.date);
}

export function isPracticeClosedHoliday(date: string): boolean {
  const year = parseInt(date.slice(0, 4), 10);
  return practiceClosedHolidaysFor(year).includes(date);
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "Friday, January 1, 2027" — spoken form, never an ISO date. */
export function spokenDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/**
 * The closed holiday weekdays in the given calendar years, one per line,
 * dated from `fromDate` on. Static for a given input, so the knowledge pack
 * that embeds it stays byte-identical from call to call.
 */
export function describeClosedHolidays(years: readonly number[], fromDate: string): string {
  const lines: string[] = [];
  for (const year of years) {
    for (const d of practiceClosedHolidayDays(year)) {
      if (d.date < fromDate) continue;
      const wd = new Date(`${d.date}T00:00:00Z`).getUTCDay();
      if (wd === 0 || wd === 6) continue;
      lines.push(`- ${spokenDate(d.date)}: ${d.label}`);
    }
  }
  return lines.join("\n");
}

/** The holidays the practice is closed, as one spoken phrase. */
export const CLOSED_HOLIDAYS_SPOKEN =
  "New Year's Day, Presidents' Day, Memorial Day, Independence Day (observed), Labor Day, " +
  "Thanksgiving and the Friday after it, Christmas Eve, Christmas Day and New Year's Eve";

/** The federal holidays the practice is open, as one spoken phrase. */
export const OPEN_HOLIDAYS_SPOKEN =
  "Martin Luther King Jr. Day, Juneteenth, Columbus Day and Veterans Day";

/** The one-line statement every prompt that mentions holidays should carry. */
export const HOLIDAY_POLICY_SENTENCE =
  `Closed on ${CLOSED_HOLIDAYS_SPOKEN}. OPEN at normal hours on ${OPEN_HOLIDAYS_SPOKEN}.`;
