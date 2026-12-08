/**
 * THE NEXT APPOINTMENT IS THE EARLIEST ONE STILL TO COME. NOTHING ELSE.
 *
 * VA-95061 (optical line, 2026-12-08). The schedule read was right: the
 * validated record's next appointment was 2027-01-04, and the agent even read
 * the list back in order (Jan 4, Mar 2, Mar 17). But the ticket it filed said
 * "Her next appointment is March 2, 2027" — the model picked the optometrist
 * visit that matched the caller's glasses complaint (actually a post-op
 * check) and called it "next". Staff read the ticket, not the call, so the
 * ticket was wrong while the data was right.
 *
 * Two guards, both pure:
 *   - `earliestUpcoming` is the one rule for "next": normalise every date
 *     format we see (ISO, YYYYMMDD, MM/DD/YYYY, month names), drop past,
 *     cancelled, moved and no-show rows, then take the earliest date and time.
 *     Tool output names it explicitly so the model never has to choose.
 *   - `reconcileNextAppointmentClaims` runs on every ticket description at
 *     the filing chokepoint. A sentence that calls a date the "next"
 *     appointment when the record's next is a different date is re-worded to
 *     "upcoming", and the record's real next appointment is stated after it.
 *     The model's text is otherwise untouched.
 */

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, enero: 1,
  feb: 2, february: 2, febrero: 2,
  mar: 3, march: 3, marzo: 3,
  apr: 4, april: 4, abril: 4,
  may: 5, mayo: 5,
  jun: 6, june: 6, junio: 6,
  jul: 7, july: 7, julio: 7,
  aug: 8, august: 8, agosto: 8,
  sep: 9, sept: 9, september: 9, septiembre: 9, setiembre: 9,
  oct: 10, october: 10, octubre: 10,
  nov: 11, november: 11, noviembre: 11,
  dec: 12, december: 12, diciembre: 12,
};

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

const pad = (n: number) => String(n).padStart(2, '0');

function valid(y: number, m: number, d: number): boolean {
  if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const iso = (y: number, m: number, d: number) => (valid(y, m, d) ? `${y}-${pad(m)}-${pad(d)}` : null);

/** Today in the practice's zone, as YYYY-MM-DD. */
export function pacificToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** A month and day with no year: the next time that date comes round, on or after today. */
function nextOccurrence(m: number, d: number, today: string): string | null {
  const y = Number(today.slice(0, 4));
  const same = iso(y, m, d);
  if (same && same >= today) return same;
  return iso(y + 1, m, d);
}

/**
 * Any appointment date we have seen, as YYYY-MM-DD, or null. US order only
 * (MM/DD): the schedule and the agent are both US-English, and a DD/MM guess
 * would silently swap Jan 4 and Apr 1.
 */
export function toIsoDate(raw: unknown, today: string = pacificToday()): string | null {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : iso(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
  }
  const s = String(raw ?? '').trim().toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ');
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t ].*)?$/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/))) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return iso(y, +m[1], +m[2]);
  }
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})$/))) return nextOccurrence(+m[1], +m[2], today);
  // "monday january 4th 2027", "jan. 4", "january 4 2027"
  if ((m = s.match(/^(?:[a-z]+ )?([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/))) {
    const mo = MONTHS[m[1]];
    if (mo) return m[3] ? iso(+m[3], mo, +m[2]) : nextOccurrence(mo, +m[2], today);
  }
  // Spanish: "lunes 4 de enero de 2027", "el 2 de marzo"
  if ((m = s.match(/^(?:[a-z]+ )?(?:el )?(\d{1,2}) de ([a-z]+)(?: (?:de |del )?(\d{4}))?$/))) {
    const mo = MONTHS[m[2]];
    if (mo) return m[3] ? iso(+m[3], mo, +m[1]) : nextOccurrence(mo, +m[1], today);
  }
  return null;
}

/** "1050", "10:50", "10:50 AM" -> minutes since midnight; unknown sorts last in its day. */
export function minutesOf(raw: unknown): number {
  const s = String(raw ?? '').trim().toUpperCase();
  let m = s.match(/^(\d{1,2}):?(\d{2})\s*(AM|PM)?$/);
  if (!m) return 24 * 60;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (m[3] === 'PM' && h < 12) h += 12;
  if (m[3] === 'AM' && h === 12) h = 0;
  return h > 23 || min > 59 ? 24 * 60 : h * 60 + min;
}

/** Statuses that are not an appointment the caller still has. */
const GONE = /^(removed|cancel+ed|canceled|deleted|rescheduled|moved|no.?show|bumped|void)$/i;

export interface AppointmentLike {
  date?: unknown;
  isoDate?: unknown;
  time?: unknown;
  startTime?: unknown;
  status?: unknown;
  kept?: boolean | null;
  [k: string]: unknown;
}

/**
 * The earliest appointment still to come, or null. Input may be unsorted and
 * mixed-format. Today counts as upcoming until the visit is marked kept.
 */
export function earliestUpcoming<T extends AppointmentLike>(
  appointments: readonly T[] | null | undefined,
  today: string = pacificToday(),
): (T & { isoDate: string }) | null {
  let best: { a: T; d: string; t: number } | null = null;
  for (const a of appointments ?? []) {
    if (a.status != null && GONE.test(String(a.status).trim())) continue;
    const d = toIsoDate(a.isoDate ?? a.date, today);
    if (!d || d < today) continue;
    if (d === today && a.kept === true) continue;
    const t = minutesOf(a.startTime ?? a.time);
    if (!best || d < best.d || (d === best.d && t < best.t)) best = { a, d, t };
  }
  return best ? { ...best.a, isoDate: best.d } : null;
}

/** "2027-01-04" -> "January 4, 2027". */
export function sayIsoDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${d}, ${y}`;
}

const MONTH_ALT = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');
const DATE_EXPR =
  `(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?` +
  `(?:(?:${MONTH_ALT})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?` +
  `|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?` +
  `|\\d{4}-\\d{2}-\\d{2}` +
  `|\\d{1,2}\\s+de\\s+(?:${MONTH_ALT})(?:\\s+(?:de|del)\\s+\\d{4})?)`;

/**
 * "next appointment is March 2, 2027", "next visit on 3/2", "soonest
 * appointment: Jan 4", "próxima cita es el 2 de marzo". The claim word is
 * captured so it can be re-worded without touching the rest of the sentence.
 */
const CLAIM = new RegExp(
  `\\b(next|soonest|earliest|pr[oó]xima)(\\s+(?:scheduled\\s+|upcoming\\s+)?(?:appointment|appt|visit|cita|consulta)s?\\b` +
  `(?:[^.;\\n]|(?<=\\b(?:dr|mr|mrs|ms|st|jr|[a-z]))\\.){0,90}?\\b(?:is|was|on|of|es|será|sera|:|-)?\\s*(?:el\\s+|on\\s+)?)(${DATE_EXPR})`,
  'gi',
);

/** A date after one of these is a deadline or a range, not the appointment's date (Codex P2 on #560). */
const NOT_THE_DATE = /\b(?:by|before|until|till|after|from|through|since|no\s+later\s+than|antes(?:\s+del?)?|hasta|desde|para)\s*(?:el\s+)?$/i;

/**
 * "next appointment needs to be moved to March 2", "for her next appointment,
 * please call on March 2": a change or callback request, not a claim about
 * the record (Codex P2s on #560).
 */
const REQUEST_INSIDE = /\b(?:mov|reschedul|chang|cancel|push|switch|bump|reprogram|cambi|mover|cancelar|call|text|contact|reach|email|remind|notify|please|llam|avis|contact)\w*\b/i;

const REQUEST_BEFORE =
  /\b(?:schedul\w*|book\w*|make|set\s+up|request\w*|reschedul\w*|move\w*|chang\w*|want\w*|need\w*|like|prefer\w*|agendar|hacer|cambiar|programar|quiere|desea)\s+(?:\w+\s+){0,3}$/i;

/** Every date the text calls the "next" appointment (requests excluded). */
export function nextClaimDates(text: string, today: string = pacificToday()): string[] {
  const out: string[] = [];
  for (const m of String(text ?? '').matchAll(CLAIM)) {
    if (REQUEST_BEFORE.test(text.slice(Math.max(0, m.index! - 60), m.index!))) continue;
    if (NOT_THE_DATE.test(m[2]) || REQUEST_INSIDE.test(m[2]) || m[2].includes(',')) continue;
    const d = toIsoDate(m[3].replace(/^(?:[a-z]+day),?\s+/i, ''), today);
    if (d) out.push(d);
  }
  return out;
}

export interface NextClaimResult {
  text: string;
  /** Claims whose date was not the record's next appointment. */
  corrected: Array<{ claimed: string; actual: string }>;
}

/**
 * Re-word a "next appointment is <date>" claim that disagrees with the
 * record, and state the record's next appointment once. Claims that agree,
 * dates we cannot read, and descriptions with no claim are returned as-is.
 */
export function reconcileNextAppointmentClaims(
  description: string | null | undefined,
  recordNext: { date: string; location?: string; provider?: string } | null | undefined,
  today: string = pacificToday(),
): NextClaimResult {
  const text = String(description ?? '');
  const actual = recordNext?.date ? toIsoDate(recordNext.date, today) : null;
  if (!text || !actual || actual < today) return { text, corrected: [] };
  const corrected: NextClaimResult['corrected'] = [];
  const out = text.replace(CLAIM, (whole: string, word: string, middle: string, dateText: string, offset: number) => {
    // "wants to schedule her next appointment on March 2" is a REQUEST, not a
    // claim about the record. Leave requests alone.
    if (REQUEST_BEFORE.test(text.slice(Math.max(0, offset - 60), offset))) return whole;
    // A comma between "next appointment" and the date usually starts another
    // clause ("For her next appointment, staff should follow up on March 2").
    // Missing a claim is safer than rewriting a callback date (Codex P2 on #560).
    if (NOT_THE_DATE.test(middle) || REQUEST_INSIDE.test(middle) || middle.includes(',')) return whole;
    const claimed = toIsoDate(dateText.replace(/^(?:[a-z]+day),?\s+/i, ''), today);
    if (!claimed || claimed === actual) return whole;
    corrected.push({ claimed, actual });
    const spanish = /^pr/i.test(word);
    const replacement = spanish ? 'otra' : /^[A-Z]/.test(word) ? 'An upcoming' : 'an upcoming';
    // "Her next appointment" -> "Her upcoming appointment"; avoid "an" after a possessive.
    const before = text.slice(0, offset);
    const possessive = /\b(her|his|their|your|my|the|su|sus)\s+$/i.test(before);
    const w = spanish ? replacement : possessive ? (/^[A-Z]/.test(word) ? 'Upcoming' : 'upcoming') : replacement;
    return `${w}${middle}${dateText}`;
  });
  if (!corrected.length) return { text, corrected };
  const where = [recordNext?.location ? `at ${recordNext.location}` : '', recordNext?.provider ? `with ${recordNext.provider}` : '']
    .filter(Boolean).join(' ');
  const note = `Next appointment on record: ${sayIsoDate(actual)}${where ? ` ${where}` : ''}.`;
  return { text: `${out.trimEnd()}${/[.!?]$/.test(out.trimEnd()) ? '' : '.'} ${note}`, corrected };
}
