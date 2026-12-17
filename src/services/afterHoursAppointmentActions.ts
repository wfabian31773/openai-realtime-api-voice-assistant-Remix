/**
 * v300 — THE AFTER-HOURS LINE CANCELS AND CONFIRMS ON THE CALL.
 *
 * Wayne, 2026-12-08: "The agent is not supposed to file a ticket for a
 * cancellation or a confirmation. It is supposed to act on those calls and
 * accomplish the requests via the patient console." Master routing table
 * R-030 (DF-04 / DF-05) says the same: a cancel or a confirm is done live and
 * is not filed; only one that cannot be done live files to the HVA Hub, type
 * 32 / 148 or 149.
 *
 * Until now /voice/no-ivr had no tool that could. Its seven tools read the
 * schedule and file tickets; the cancel and confirm writes lived only on the
 * Azul scheduling lane. In the 23 days to 2026-12-08 the line called no
 * cancel or confirm tool once and filed every one of its 197 cancel and 127
 * confirm create_ticket calls (VA-94996, VA-94999).
 *
 * THE WRITE. The same Eye Care scheduling service the Console and the Azul
 * lane use (`cancel_appointment`, `confirm_appointment`), called the way NPX
 * outreach calls it (`outreachAzulCancel.ts`): with the appointment id, not
 * the Azul lane's pilot fence, because this line serves every office.
 *
 * WHOSE APPOINTMENT. Only the person this call CONFIRMED by name and date of
 * birth (or the greeting's yes) — the caller never names an id and the model
 * never sees one. The appointment is read fresh from the Console mirror for
 * that person, picked by the day (and time) the caller confirmed, and read
 * back from the scheduling service before the write: it must still belong to
 * that person, on that day, and not be a schedule block.
 *
 * EVERY REFUSAL IS SAFE. Nothing is written, the tool says so, and the agent
 * files the HVA ticket instead. Several appointments on the day a caller
 * wants cancelled (an exam and its scan) is a refusal: staff cancel the visit
 * as a whole. A confirm acts on ONE appointment too (Codex P1 on #564, round 17):
 * the one whose start time the caller stated; several on the day with no time
 * (or two at that time), or a time the reader cannot parse, is a refusal and
 * the Hub ticket is filed.
 */
import { eyecareServiceTool } from './outreachAzulCancel';
import { pacificNow, spokenTimeOf } from './afterHoursRouting';
import { isSurgeryAppointment } from './surgeryTime';
import { hubOfficeType } from './consoleScheduleFacts';

export type LiveAppointmentAction = 'cancel' | 'confirm';

export type LiveActionRefusal =
  | 'live_actions_off'
  | 'scheduling_not_configured'
  | 'caller_not_verified'
  | 'schedule_unavailable'
  | 'appointment_not_found'
  | 'appointment_ambiguous'
  | 'time_unclear'
  | 'appointment_moved'
  | 'several_on_that_day'
  | 'appointment_passed'
  | 'procedure_appointment'
  | 'person_mismatch'
  | 'schedule_block'
  | 'appointment_already_cancelled'
  | 'cancel_reason_not_found'
  | 'service_timeout'
  | 'service_failed';

export type LiveActionResult =
  | { ok: true; action: LiveAppointmentAction; already: boolean; isoDate: string; startTimes: string[]; count: number; appointmentIds: string[];
      /** Server-side only: which visits were handled, and the person's other live ones (id, day, start). */
      handled: Array<{ isoDate: string; begin: string | null }>; otherLive: Array<{ id: string; isoDate: string; begin: string | null }> }
  | {
      ok: false;
      action: LiveAppointmentAction;
      reason: LiveActionRefusal;
      /** Server-side only: the appointment(s) this refusal was about, when known. Never shown to the model. */
      appointmentIds?: string[];
      /** time_unclear only: the one appointment's real start time, to read back to the caller. */
      readBackTime?: string;
      /** time_unclear only: that appointment's date (YYYY-MM-DD), to read back with the time. */
      readBackDate?: string;
    };

/** A Console fact for one of the person's appointments, ids kept server-side. */
export interface ActionableAppointment {
  appointmentId: string;
  personId: string;
  isoDate: string; // YYYY-MM-DD
  begin: string | null; // HHMM
  cancelled: boolean;
  rescheduled: boolean;
  kept: boolean;
  /** NextGen's event (visit type) name. Categories only, never shown. */
  eventName?: string | null;
  /** The Hub's office type for the booking's location ('ASC - Prof' for a surgery center or hospital). */
  officeLocationType?: string | null;
}

/** A surgery by visit type or by where it is booked: its time is a placeholder (surgeryTime.ts). */
const isSurgeryFact = (f: ActionableAppointment) =>
  isSurgeryAppointment({ eventName: f.eventName, officeLocationType: f.officeLocationType });

/** Off switch. Anything but 'off' leaves it on; no key means nothing can run. */
export const LIVE_ACTIONS_ENV = 'AFTER_HOURS_LIVE_APPOINTMENT_ACTIONS';
/** The NextGen cancel reason, matched by its whole name. */
export const CANCEL_REASON_ENV = 'AFTER_HOURS_CANCEL_REASON';
export const DEFAULT_CANCEL_REASON = 'Patient Cancelled Not Rescheduled';
/** The whole action, read and write, answers inside this on a live call. */
export const LIVE_ACTION_BUDGET_MS = 15_000;

export function liveAppointmentActionsOn(env: Record<string, string | undefined> = process.env): boolean {
  return (env[LIVE_ACTIONS_ENV] ?? '').trim().toLowerCase() !== 'off';
}

/** On, and the scheduling service key is present: the tools can actually run. */
export function liveAppointmentActionsAvailable(env: Record<string, string | undefined> = process.env): boolean {
  return liveAppointmentActionsOn(env) && Boolean(env.EYECARE_AGENT_API_KEY);
}

const FUTURE_FACTS_SQL = `
SELECT f.appointment_id::text AS appointment_id, f.person_id::text AS person_id,
       to_char(f.appointment_date, 'YYYY-MM-DD') AS appointment_date, f.begin_time,
       coalesce(f.is_cancelled, false) AS is_cancelled, coalesce(f.is_rescheduled, false) AS is_rescheduled,
       coalesce(f.is_kept, false) AS is_kept, f.event_name, l.facility_kind
  FROM public.si_appointment_facts f
  LEFT JOIN public.si_locations l ON l.location_id = f.location_id
 WHERE f.person_id = $1::uuid AND f.appointment_date >= $2::date
 ORDER BY f.appointment_date, f.begin_time NULLS LAST
 LIMIT 41`;
/** More than this many future rows and the schedule was cut: the picker cannot know a visit is unique. */
const FACTS_CAP = 40;
/** False when the query hit its cap: the schedule was cut and a visit cannot be shown to be unique. */
export const scheduleRowsComplete = (rowCount: number): boolean => rowCount <= FACTS_CAP;

/** The person's appointments from today on, from the Console mirror. Throws when it cannot answer. */
export async function loadActionableAppointments(personId: string, todayIso: string): Promise<ActionableAppointment[]> {
  const { isConsoleScheduleConfigured } = await import('./consoleScheduleFacts');
  if (!isConsoleScheduleConfigured()) throw new Error('console not configured');
  const { getConsolePool } = await import('./patientVerification');
  const { rows } = await getConsolePool().query(FUTURE_FACTS_SQL, [personId, todayIso]);
  // A truncated schedule is never trusted as complete: refuse, so the request files.
  if (!scheduleRowsComplete(rows.length)) throw new Error('schedule truncated');
  return rows.map((r: any) => ({
    appointmentId: String(r.appointment_id),
    personId: String(r.person_id),
    isoDate: String(r.appointment_date),
    begin: typeof r.begin_time === 'string' && /^\d{4}$/.test(r.begin_time) ? r.begin_time : null,
    cancelled: r.is_cancelled === true,
    rescheduled: r.is_rescheduled === true,
    kept: r.is_kept === true,
    eventName: typeof r.event_name === 'string' ? r.event_name : null,
    officeLocationType: hubOfficeType(r.facility_kind),
  }));
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A month and day with no year is the next one on or after today. */
function monthDayOn(todayIso: string, month: number, day: number, y?: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const year = Number(todayIso.slice(0, 4));
  const mk = (yy: number) => `${yy}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (y) return mk(y < 100 ? 2000 + y : y);
  return mk(year) >= todayIso ? mk(year) : mk(year + 1);
}

const NAMED_DAY = new RegExp(`\\b(${MONTHS.join('|')}|${MONTHS.map((m) => m.slice(0, 3)).join('|')})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+((?:19|20)\\d{2})(?![\\d:]))?`, 'g');

/**
 * EVERY different day named in the words: "today and tomorrow" names two. The
 * live action serves one visit, so a request naming two days is refused rather
 * than served the first (Codex P1 on #564, round 20).
 */
export function daysNamedIn(words: string | undefined, todayIso: string): Set<string> {
  const t = (words ?? '').toLowerCase();
  const out = new Set<string>();
  for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) out.add(`${m[1]}-${m[2]}-${m[3]}`);
  if (/\btoday\b|\bhoy\b/.test(t)) out.add(todayIso);
  if (/\btomorrow\b|\bma[nñ]ana\b/.test(t)) out.add(addDays(todayIso, 1));
  for (const m of t.matchAll(NAMED_DAY)) {
    const d = monthDayOn(todayIso, MONTHS.findIndex((x) => x.startsWith(m[1].slice(0, 3))) + 1, Number(m[2]), m[3] ? Number(m[3]) : undefined);
    if (d) out.add(d);
  }
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
    const d = monthDayOn(todayIso, Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : undefined);
    if (d) out.add(d);
  }
  return out;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_WORDS = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thu(?:rs?)?|fri|sat|domingo|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado)\b/gi;
const SPANISH = { domingo: 0, lunes: 1, martes: 2, 'miércoles': 3, miercoles: 3, jueves: 4, viernes: 5, 'sábado': 6, sabado: 6 } as Record<string, number>;

/** Every weekday named (0 = Sunday). */
export function weekdaysNamedIn(words: string | undefined): Set<number> {
  const out = new Set<number>();
  for (const m of (words ?? '').toLowerCase().matchAll(WEEKDAY_WORDS)) {
    const w = m[1];
    if (w in SPANISH) out.add(SPANISH[w]);
    else out.add(WEEKDAYS.findIndex((d) => d.startsWith(w.slice(0, 3))));
  }
  return out;
}

/** The weekday (0 = Sunday) of an ISO date. */
export const weekdayOf = (iso: string): number => new Date(`${iso}T12:00:00Z`).getUTCDay();

/** Weekdays named that are not the weekday of the one day resolved: "today and Friday". */
function weekdayContradicts(words: string | undefined, day: string | undefined): boolean {
  const named = weekdaysNamedIn(words);
  if (named.size === 0) return false;
  if (!day) return true;
  return [...named].some((w) => w !== weekdayOf(day));
}

/** Parts of the day, which name a half the clock reading does not carry. */
/** Words that name another day relative to the one resolved: "today and next Friday". An ISO date never has one. */
const RELATIVE_DAY = /\b(?:next|following|coming|upcoming|later|week|month|other|another|both|semana|mes|pr[oó]xim[ao]|siguiente|otro|otra|yesterday|ayer|anteayer|previous|earlier)\b/i;
const PART_OF_DAY = /\b(?:morning|afternoon|evening|tonight|night|ma[nñ]ana por la|por la (?:ma[nñ]ana|tarde|noche))\b/i;

/**
 * The day the caller confirmed, as the agent passes it: the record's ISO date
 * (what lookup_schedule returns), "today", "tomorrow", "December 9", "12/9".
 * A month and day with no year is the next one on or after today.
 */
export function appointmentDayOf(words: string | undefined, todayIso: string): string | undefined {
  const t = (words ?? '').trim().toLowerCase();
  if (!t) return undefined;
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(t);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  if (/\btoday\b|\bhoy\b/.test(t)) return todayIso;
  if (/\btomorrow\b|\bma[nñ]ana\b/.test(t)) return addDays(todayIso, 1);
  const year = Number(todayIso.slice(0, 4));
  const pick = (month: number, day: number, y?: number): string | undefined => {
    if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
    const mk = (yy: number) => `${yy}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (y) return mk(y < 100 ? 2000 + y : y);
    return mk(year) >= todayIso ? mk(year) : mk(year + 1);
  };
  const named = new RegExp(`\\b(${MONTHS.join('|')}|${MONTHS.map((m) => m.slice(0, 3)).join('|')})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`).exec(t);
  if (named) {
    const month = MONTHS.findIndex((m) => m.startsWith(named[1].slice(0, 3))) + 1;
    return pick(month, Number(named[2]), named[3] ? Number(named[3]) : undefined);
  }
  const numeric = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(t);
  if (numeric) return pick(Number(numeric[1]), Number(numeric[2]), numeric[3] ? Number(numeric[3]) : undefined);
  return undefined;
}

/**
 * A surgery, a laser, an injection or a pre-surgical measurement is not
 * cancelled or confirmed by the after-hours agent: the surgery coordinators
 * and the retina team own those (the surgery-date exception the routing keeps).
 * Read off the appointment's own visit type, not the caller's words.
 */
export const PROCEDURE_VISIT =
  /\b(?:surgery|surgical|femto|laser|yag|slt|lpi|lasik|prk|injection|inject|avastin|eylea|lucentis|vabysmo|beovu|minor procedure|procedure|h\s*&\s*p|a-?scan|biometry|iol\s*master)\b/i;

export function isProcedureVisit(eventName: string | null | undefined): boolean {
  return PROCEDURE_VISIT.test(eventName ?? '');
}

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2, 4));
const spoken = (hhmm: string) => {
  const m = minutesOf(hhmm);
  const h = Math.floor(m / 60);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

/**
 * Every different clock time named in the words the agent passed: "10:20 AM and
 * 11:10 AM" names two. A caller asking for two visits must not be served the
 * first only and told it is done (replayed from the 23 days to 2026-12-08:
 * 4 cancels asked for "11:00 AM and 11:10 AM" style pairs). Same reading rules
 * as spokenTimeOf, taken left to right without overlap.
 */
/**
 * spokenTimeOf, except that a zero-padded hour with no a.m./p.m. ("09:00") is a
 * 24-hour time, not "either half of the clock" (Codex P1 on #564, round 19):
 * a caller who says 09:00 does not mean the 9 PM visit.
 */
export function readClockTime(text: string | undefined): { minutes: number; meridiemStated: boolean } | undefined {
  const t = spokenTimeOf(text);
  if (t && !t.meridiemStated && /(?:^|[^\d:])0\d:\d{2}(?!\s*[ap]\.?\s?m)(?![\d:])/i.test(text ?? '')) return { minutes: t.minutes, meridiemStated: true };
  // "9:00 in the morning", "3 in the afternoon": the part of the day is the a.m. / p.m.
  if (t && !t.meridiemStated) {
    const morning = /\b(?:morning|por la ma[nñ]ana)\b/i.test(text ?? '');
    const later = /\b(?:afternoon|evening|tonight|night|por la tarde|por la noche)\b/i.test(text ?? '');
    if (morning && !later) return { minutes: t.minutes % 720, meridiemStated: true };
    if (later && !morning) return { minutes: (t.minutes % 720) + 720, meridiemStated: true };
  }
  return t;
}

export function timesNamedIn(text: string | undefined): Array<{ minutes: number; meridiemStated: boolean }> {
  const out: Array<{ minutes: number; meridiemStated: boolean }> = [];
  const src = text ?? '';
  const re = /\b(\d{1,2}):(\d{2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)?|\b(\d{1,2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)|\b(?:at|a las)\s+(\d{1,2})(?![\d/:])/gi;
  const found = [...src.matchAll(re)];
  found.forEach((m, k) => {
    // The words up to the next time belong to this one ("9 in the morning and 3 in the afternoon").
    const end = found[k + 1]?.index ?? src.length;
    const t = readClockTime(src.slice(m.index ?? 0, end));
    if (t) out.push(t);
  });
  return out;
}

/** Clock-looking tokens the reader cannot resolve ("00:30", "25:10"): a time that was named and not read. */
export function unreadClockTokens(text: string | undefined): number {
  const src = text ?? '';
  const re = /\b(\d{1,2}):(\d{2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)?|\b(\d{1,2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)|\b(?:at|a las)\s+(\d{1,2})(?![\d/:])/gi;
  return [...src.matchAll(re)].filter((m) => !readClockTime(m[0])).length;
}

/** A number left in a time field once the times, dates and ordinals are taken out ("9 AM and 10"): a time named and not read. */
export function strayNumberInTime(text: string | undefined): boolean {
  const bare = (text ?? '')
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+(?:19|20)\d{2}(?![\d:]))?/gi, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}\s*(?:a\.?\s?m\.?|p\.?\s?m\.?)?/gi, ' ')
    .replace(/\b\d{1,2}\s*(?:a\.?\s?m\.?|p\.?\s?m\.?)/gi, ' ')
    .replace(/\b(?:at|a las)\s+\d{1,2}(?![\d/:])/gi, ' ')
    .replace(/\b\d{1,2}(?:st|nd|rd|th)\b/gi, ' ');
  return /\d/.test(bare);
}

export function distinctTimesNamed(text: string | undefined): Set<number> {
  return new Set(timesNamedIn(text).map((t) => (t.meridiemStated ? t.minutes : t.minutes % 720)));
}

/**
 * Clock words the numeric reader cannot resolve. Beside a time it CAN read
 * ("9:00 AM and noon") they mean a second time was named, so the pair is refused
 * rather than served the first only (Codex P1 on #564, round 18).
 */
const UNRESOLVED_CLOCK_WORDS =
  /\b(?:(?:at|a las|around|about|by|before|after|until|till)\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)|noon|midday|midnight|o['’]?\s?clock|half past|quarter (?:past|to|after|till)|mediod[ií]a|medianoche|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:a\.?\s?m|p\.?\s?m|o['’]?\s?clock|thirty|fifteen|forty[- ]?five|oh\s+\w+|ten|twenty))\b/i;

/**
 * A compact clock time ("1430", "930") the reader does not resolve. Beside a time
 * it CAN read ("9:00 AM and 1430") it names a second one (Codex P1 on #564, round 25).
 */
/**
 * A number after a time preposition that the clock reader does not take ("around 10",
 * "before 3", "from 9 to 5"): a time that was named and not read, in any of the words.
 */
const APPROX_WORD = /\b(?:around|about|approx(?:imately)?|roughly|or so|ish|como a las)\b/i;
const VAGUE_CLOCK =
  /\b(?:around|about|by|near|after|before|until|till|like|approx(?:imately)?|roughly|say|from|between|to|and)\s+(?:the\s+)?\d{1,2}(?![\d/:\-]|[.,]\d|\s*(?:st|nd|rd|th|years?|yrs?|months?|weeks?|days?|minutes?|mins?|hours?|dollars?|people|times|visits?))\b/i;

const COMPACT_TIME_RE = /(?<![\d:/.\-])(?:[01]?\d|2[0-3])[0-5]\d(?![\d:/\-])/;
const COMPACT_TIME = {
  test(text: string): boolean {
    // Dates are not times: take "October 6, 2026", "2026-10-06" and "10/6/2026" out first.
    const bare = text
      .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+(?:19|20)\d{2}(?![\d:]))?/gi, ' ')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
      .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ');
    return COMPACT_TIME_RE.test(bare);
  },
};

/** "am" / "pm" / "both" for the part of the day the words name, or undefined. */
function partOfDayHalf(text: string): 'am' | 'pm' | 'both' | undefined {
  const morning = /\b(?:morning|por la ma[nñ]ana)\b/i.test(text);
  const later = /\b(?:afternoon|evening|tonight|night|por la tarde|por la noche)\b/i.test(text);
  return morning && later ? 'both' : morning ? 'am' : later ? 'pm' : undefined;
}

/**
 * True when the words carry a request that is not about an appointment (a refill,
 * a bill, records, glasses, a symptom...). A cancel or confirm done on the call
 * never covers those, so a ticket for them is never suppressed (Codex P1 on #564, round 25).
 */
export function mentionsAnotherRequest(text: string | undefined): boolean {
  // "Please cancel my appointment" is the cancel itself: a leading "please" is not a second request. Any "?" still is
  // (a duplicate ticket for a polite cancel is safer than a dropped question).
  const t = (text ?? '')
    .replace(/\b(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?=(?:cancel|confirm)\w*\s+(?:my|the|our|his|her|their|this|that|it|an?|today|tomorrow|\d)\b)/gi, '');
  if (/\b(?:refill|prescription|medication|medicine|eye ?drops?|drops|bill|billing|balance|payment|insurance|copay|records?|results?|glasses|contacts?|frames?|lenses|optical|referral|pain|hurts?|red eye|flashes|floaters|blurr?y|vision|surgery|operation|forms?|letter|callback|call me back|call back)\b/i.test(t)) return true;
  // Another request in other words ("and update my mailing address", "also ...", "one more thing"): the keyword list can
  // never be complete, so an added task or an "also" files the ticket too (a duplicate is safer than a dropped request).
  if (/\b(?:also|as well|in addition|additionally|another|second|one more|while (?:i|she|he|they)\b|plus|besides|by the way|on top of)\b/i.test(t)) return true;
  // "and <anything but a plain continuation>": "and tell me ...", "and update ..." is a second task, whatever the verb.
  if (/\b(?:and|then)\s+(?!(?:today|tomorrow|cancel|cancels|cancelled|confirm|confirms|confirmed|appointment|visit)\b)[a-z]/i.test(t)) return true;
  // A question, a polite ask, or a sentence that opens with a command is a request of its own ("Please send me directions").
  if (/\?|\b(?:please|can you|could you|would you|will you|let (?:me|us) know|i (?:need|want|would like|'d like)(?! to (?:cancel|confirm))|i'd like(?! to (?:cancel|confirm))|needs? to know|wants? to know|wants? me to|asks? (?:for|about|if|whether|that))\b/i.test(t)) return true;
  if (/(?:^|[.;!:]\s*)(?:send|tell|give|call|email|mail|show|help|explain|ask|let|find|look|check|add|update|change|move|book|schedule|make|get|set|put|take|bring|share|provide)\b/i.test(t)) return true;
  return /\b(?:address|zip ?code|phone number|e-?mail address|portal|password|username|account|pharmacy|doctor'?s note|work note|school note|name change|last name)\b/i.test(t);
}

/**
 * WHICH APPOINTMENT. Pure. Live ones only (not cancelled, moved or kept).
 * A named day picks that day; no day picks the only day there is. The write
 * is for ONE appointment, never the whole day:
 *  - a time the reader can parse picks the appointment(s) at that time (a.m. /
 *    p.m. unstated matches either half of the clock); none is not found and
 *    more than one is ambiguous;
 *  - a time that was given but cannot be read ("noon") is never "no time":
 *    with several appointments that day it is ambiguous, and with exactly one
 *    it is refused with that appointment's real time, to be read back to the
 *    caller and acted on only when they confirm that time;
 *  - no time at all needs the day to hold exactly one appointment.
 */
export function pickTheAppointments(
  action: LiveAppointmentAction,
  facts: readonly ActionableAppointment[],
  input: { day?: string; time?: string; now?: Date },
): { targets: ActionableAppointment[] } | { refusal: LiveActionRefusal; readBackTime?: string; readBackDate?: string } {
  const { isoDate: today, minutes: nowMinutes } = pacificNow(input.now);
  // A surgery's time is a placeholder (surgeryTime.ts): it is unknown here, so a
  // clock time the caller says can never pick between it and a visit that day (Codex on #623).
  const live = facts.filter((f) => !f.cancelled && !f.rescheduled && !f.kept && f.isoDate >= today)
    .map((f) => (isSurgeryFact(f) ? { ...f, begin: null } : f));
  if (live.length === 0) return { refusal: 'appointment_not_found' };
  if (daysNamedIn(input.day, today).size > 1) return { refusal: 'appointment_ambiguous' };
  const named = appointmentDayOf(input.day, today);
  if (input.day?.trim() && !named) return { refusal: 'appointment_ambiguous' };
  // "today and Friday": a weekday that is not the day resolved names a second visit.
  if (input.day?.trim() && (weekdayContradicts(input.day, named) || RELATIVE_DAY.test(input.day))) return { refusal: 'appointment_ambiguous' };
  const days = [...new Set(live.map((f) => f.isoDate))];
  const day = named ?? (days.length === 1 ? days[0] : undefined);
  if (!day) return { refusal: 'appointment_ambiguous' };
  const onDay = live.filter((f) => f.isoDate === day);
  if (onDay.length === 0) return { refusal: 'appointment_not_found' };
  // Only surgeries that day: the surgery team's, whatever time was said.
  if (onDay.every(isSurgeryFact)) return { refusal: 'procedure_appointment' };
  // Wayne, Dec 10: nothing is written without a read-back date AND start time. A lone visit is read back
  // (its real date and time) and the tool is called again with both; several visits file.
  const readBack = (): { refusal: LiveActionRefusal; readBackTime?: string; readBackDate?: string } => {
    if (onDay.length === 1) {
      // A surgery's time is a placeholder (surgeryTime.ts) and the agent does not act on one: never read it back.
      if (isProcedureVisit(onDay[0].eventName) || isSurgeryFact(onDay[0])) return { refusal: 'procedure_appointment' };
      return onDay[0].begin
        ? { refusal: 'time_unclear', readBackTime: spoken(onDay[0].begin), readBackDate: onDay[0].isoDate }
        : { refusal: 'appointment_ambiguous' };
    }
    return { refusal: 'several_on_that_day' };
  };
  if (!input.day?.trim()) return readBack();
  let targets: ActionableAppointment[];
  // A clock time said in the day field ("today at 10 AM") is the time asked for, with or without a time field.
  const clockInDay = /\d{1,2}\s*:\s*\d{2}|\d\s*[ap]\.?\s?m|\b(?:at|a las)\s+\d|(?<![\d:/.\-])(?:[01]?\d|2[0-3])[0-5]\d(?![\d:/\-])/i.test(input.day ?? '');
  // "today at noon" / "around 10" in the day field: a time named and not read.
  if ((input.day && (UNRESOLVED_CLOCK_WORDS.test(input.day) || VAGUE_CLOCK.test(input.day))) || [input.day, input.time].some((f) => f && (VAGUE_CLOCK.test(f) || APPROX_WORD.test(f))) || (input.day && strayNumberInTime(input.day))) return { refusal: 'appointment_ambiguous' };
  const partInDay = partOfDayHalf(input.day ?? '') !== undefined;
  const timeWords = [clockInDay || partInDay ? input.day : '', input.time].filter((x): x is string => Boolean(x && x.trim())).join(' ');
  // The start time must be its own read-back field: a clock inside the day field never authorizes a write.
  if (!input.time?.trim()) return readBack();
  if (timeWords.trim()) {
    // A visit whose start time is not known could be the one asked for: refuse rather than guess.
    if (onDay.length > 1 && onDay.some((f) => !f.begin)) return { refusal: 'appointment_ambiguous' };
    // A day named in the time field ("tomorrow at 9 AM") must be the day chosen.
    const spokenDays = daysNamedIn(`${input.day ?? ''} ${timeWords}`, today);
    if (spokenDays.size > 1 || (spokenDays.size === 1 && !spokenDays.has(day)) || weekdayContradicts(timeWords, day) || RELATIVE_DAY.test(timeWords)) return { refusal: 'appointment_ambiguous' };
    // Two different times named is a request for two visits: this tool does one.
    const timesNamed = distinctTimesNamed(timeWords);
    // "9:00 or 9:00 AM": the same minutes read two ways is two readings, not one time.
    const readings = new Set(timesNamedIn(timeWords).map((t) => `${t.minutes}:${t.meridiemStated}`));
    if (readings.size > 1) return { refusal: 'appointment_ambiguous' };
    if (timesNamed.size > 1 || (timesNamed.size === 1 && (UNRESOLVED_CLOCK_WORDS.test(timeWords) || COMPACT_TIME.test(timeWords) || unreadClockTokens(timeWords) > 0 || strayNumberInTime(timeWords)))) return { refusal: 'appointment_ambiguous' };
    // "9 AM in the afternoon": the words contradict themselves, so nothing is written.
    const half = partOfDayHalf(timeWords);
    if (half === 'both' || (half && timesNamedIn(timeWords).some((t) => t.meridiemStated && (half === 'am') !== (t.minutes < 720)))) return { refusal: 'appointment_ambiguous' };
    const said = readClockTime(timeWords);
    // The read-back start time must be readable in the time field itself, not only in the day field.
    if (!said || !readClockTime(input.time ?? '')) {
      if (onDay.length !== 1) return { refusal: 'appointment_ambiguous' };
      return readBack();
    }
    // readClockTime has already applied a stated part of day ("9:00 in the morning" is 9 AM, "... in the evening" 9 PM, a part
    // of day that contradicts an a.m./p.m. was refused above), so a time with no meridiem left here names either half.
    targets = onDay.filter((f) => f.begin && (
      said.meridiemStated ? minutesOf(f.begin) === said.minutes : minutesOf(f.begin) % 720 === said.minutes % 720
    ));
    if (targets.length === 0) return { refusal: 'appointment_not_found' };
    if (targets.length > 1) return { refusal: 'appointment_ambiguous' };
  } else {
    return readBack();
  }
  // A visit whose start time the mirror cannot read is never written: the past and start-time checks need it.
  if (targets.some((f) => !f.begin)) return { refusal: 'appointment_ambiguous' };
  // Today's appointment whose time has already gone is not one we can act on.
  if (day === today && targets.every((f) => f.begin && minutesOf(f.begin) < nowMinutes)) {
    return { refusal: 'appointment_passed' };
  }
  return { targets };
}

export interface LiveActionDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  load?: (personId: string, todayIso: string) => Promise<ActionableAppointment[]>;
}

/** Cancel or confirm the verified person's appointment. Never throws. */
export async function actOnTheAppointment(
  input: { action: LiveAppointmentAction; personId?: string; day?: string; time?: string; now?: Date },
  deps: LiveActionDeps = {},
): Promise<LiveActionResult> {
  const { action } = input;
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const refuse = (reason: LiveActionRefusal, extra: { appointmentIds?: string[]; readBackTime?: string; readBackDate?: string } = {}): LiveActionResult => {
    console.info(`[AFTER-HOURS LIVE] ${action} not done: ${reason}`);
    return { ok: false, action, reason, ...extra };
  };
  if (!liveAppointmentActionsOn(env)) return refuse('live_actions_off');
  if (!env.EYECARE_AGENT_API_KEY) return refuse('scheduling_not_configured');
  if (!input.personId) return refuse('caller_not_verified');
  const deadlineAt = Date.now() + LIVE_ACTION_BUDGET_MS;
  const { isoDate: today } = pacificNow(input.now);
  let facts: ActionableAppointment[];
  try {
    facts = await (deps.load ?? loadActionableAppointments)(input.personId, today);
  } catch {
    return refuse('schedule_unavailable');
  }
  const picked = pickTheAppointments(action, facts, input);
  if ('refusal' in picked) return refuse(picked.refusal, picked.readBackTime ? { readBackTime: picked.readBackTime, ...(picked.readBackDate ? { readBackDate: picked.readBackDate } : {}) } : {});
  const { targets } = picked;
  const ids = targets.map((t) => t.appointmentId);
  // From here every refusal names the appointment it was about, so the call's
  // record can tell a failed second cancel from a first one that worked.
  const refuseThese = (reason: LiveActionRefusal) => refuse(reason, { appointmentIds: ids });
  // A surgery-center or hospital booking is the surgery team's, and its time is a placeholder: never matched or written.
  if (targets.some((t) => isProcedureVisit(t.eventName) || isSurgeryFact(t))) return refuseThese('procedure_appointment');

  // Read each back: still this person's, still that day, not a block.
  let alreadyAll = true;
  const open: ActionableAppointment[] = [];
  for (const t of targets) {
    const d = await eyecareServiceTool('get_appointment_details', { appointmentId: t.appointmentId }, env, fetchImpl, deadlineAt);
    if (d === 'timeout') return refuseThese('service_timeout');
    if (d === 'failed' || d.notFound === true || typeof d.personId !== 'string') return refuseThese('appointment_not_found');
    if (d.isPseudoPatient === true) return refuseThese('schedule_block');
    if (d.personId.toLowerCase() !== input.personId.toLowerCase()) return refuseThese('person_mismatch');
    if (String(d.appointmentDate ?? '').slice(0, 10) !== t.isoDate) return refuseThese('appointment_not_found');
    // The Console mirror can lag NextGen: the visit read back must still start when the caller agreed to.
    if (t.begin) {
      const live = typeof d.beginTime === 'string' || typeof d.beginTime === 'number' ? String(d.beginTime).replace(/\D/g, '').padStart(4, '0') : '';
      if (live !== t.begin) return refuseThese('appointment_moved');
    }
    if (d.isCancelled === true) {
      if (action === 'confirm') return refuseThese('appointment_already_cancelled');
      continue;
    }
    alreadyAll = false;
    open.push(t);
  }

  if (action === 'cancel' && open.length > 0) {
    const reasonName = (env[CANCEL_REASON_ENV] ?? '').trim() || DEFAULT_CANCEL_REASON;
    const list = await eyecareServiceTool('list_cancel_reasons', {}, env, fetchImpl, deadlineAt);
    if (list === 'timeout') return refuseThese('service_timeout');
    const reasons = list === 'failed' || !Array.isArray(list.reasons) ? [] : (list.reasons as Array<{ id?: unknown; name?: unknown }>);
    const reason = reasons.find((r) => String(r.name ?? '').trim().toLowerCase() === reasonName.toLowerCase());
    if (!reason || typeof reason.id !== 'string') return refuseThese('cancel_reason_not_found');
    for (const t of open) {
      const res = await eyecareServiceTool(
        'cancel_appointment',
        { appointmentId: t.appointmentId, cancelReasonId: reason.id, comment: 'Patient called the after-hours line to cancel (AI voice agent).' },
        env, fetchImpl, deadlineAt,
      );
      if (res === 'timeout') return refuseThese('service_timeout');
      if (res === 'failed' || !(res.cancelled === true || res.alreadyCancelled === true)) return refuseThese('service_failed');
    }
  }
  if (action === 'confirm') {
    alreadyAll = true;
    for (const t of open) {
      const res = await eyecareServiceTool('confirm_appointment', { appointmentId: t.appointmentId, confirmed: true }, env, fetchImpl, deadlineAt);
      if (res === 'timeout') return refuseThese('service_timeout');
      if (res === 'failed' || res.confirmed !== true) return refuseThese('service_failed');
      if (res.alreadyConfirmed !== true) alreadyAll = false;
    }
  }
  console.info(`[AFTER-HOURS LIVE] ${action} done (${targets.length} appointment(s))`);
  return {
    ok: true,
    action,
    already: alreadyAll,
    isoDate: targets[0].isoDate,
    startTimes: targets.map((t) => (t.begin && !isSurgeryFact(t) ? spoken(t.begin) : '')).filter(Boolean),
    count: targets.length,
    appointmentIds: ids,
    handled: targets.map((t) => ({ isoDate: t.isoDate, begin: t.begin })),
    otherLive: facts.filter((f) => !f.cancelled && !f.rescheduled && !f.kept && f.isoDate >= today && !ids.includes(f.appointmentId)).map((f) => ({ id: f.appointmentId, isoDate: f.isoDate, begin: f.begin })),
  };
}

// ── what this call did, for create_ticket and the teardown floor ───────────

/**
 * Per call and per kind: which appointments were done, and whether the latest
 * attempt that was NOT done is still owed. A success stays a success, but it is
 * only the answer for the appointments it was for: a later cancel (or confirm)
 * of another one that fails is still owed a Hub ticket (Codex P1 on #564).
 */
interface LiveRecord {
  /** The visits that were done (day and start time), and the other live oness the person had left after the latest. */
  handled: Array<{ isoDate: string; begin: string | null; personId?: string }>;
  otherLive: Array<{ id: string; isoDate: string; begin: string | null }>;
  doneIds: Set<string>;
  everDone: boolean;
  failedIds: Set<string>;
  unknownFailure: boolean;
  /** Whose appointment was changed; a ticket for anyone else is never the done one. */
  persons: Set<string>;
}
const done = new Map<string, Map<LiveAppointmentAction, LiveRecord>>();
const CAP = 5000;

export function recordLiveAction(
  callKey: string | undefined,
  action: LiveAppointmentAction,
  outcome: 'done' | 'not_done',
  appointmentIds?: readonly string[],
  detail?: { handled?: Array<{ isoDate: string; begin: string | null }>; otherLive?: Array<{ id: string; isoDate: string; begin: string | null }>; personId?: string },
): void {
  if (!callKey) return;
  if (done.size >= CAP && !done.has(callKey)) done.clear();
  const m = done.get(callKey) ?? new Map<LiveAppointmentAction, LiveRecord>();
  const r = m.get(action) ?? { handled: [], otherLive: [{ id: 'unknown', isoDate: '', begin: null }], doneIds: new Set<string>(), everDone: false, failedIds: new Set<string>(), unknownFailure: false, persons: new Set<string>() };
  const ids = appointmentIds ?? [];
  if (outcome === 'done') {
    r.everDone = true;
    if (detail?.personId) r.persons.add(detail.personId);
    if (detail?.handled) r.handled.push(...detail.handled.map((h) => ({ ...h, ...(detail.personId ? { personId: detail.personId } : {}) })));
    r.otherLive = detail?.otherLive ?? [{ id: 'unknown', isoDate: '', begin: null }];
    for (const id of ids) {
      r.doneIds.add(id);
      r.failedIds.delete(id);
    }
    // A success with no id to name (callers that predate ids) answers what came before it.
    if (ids.length === 0) r.failedIds.clear();
    // A success after a refusal that named no appointment is the caller's retry.
    r.unknownFailure = false;
  } else if (ids.length === 0) {
    r.unknownFailure = true;
  } else {
    // A repeat failure about an appointment that was already done changes nothing.
    for (const id of ids) if (!r.doneIds.has(id)) r.failedIds.add(id);
  }
  m.set(action, r);
  done.set(callKey, m);
}

/**
 * 'done' when every attempt of this kind on the call was done; 'not_done' when
 * one is still owed (even if another worked); undefined when none was tried.
 */
export function liveActionFor(callKey: string | undefined, action: LiveAppointmentAction): 'done' | 'not_done' | undefined {
  const r = callKey ? done.get(callKey)?.get(action) : undefined;
  if (!r) return undefined;
  if (r.failedIds.size > 0 || r.unknownFailure) return 'not_done';
  return r.everDone ? 'done' : 'not_done';
}

const UNRESOLVED_DAY_WORDS =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|next\s+(?:week|month|monday|tuesday|wednesday|thursday|friday)|this\s+(?:week|month)|week\s+after|following|later|lunes|martes|mi[eé]rcoles|jueves|viernes|pr[oó]xima|semana)\b/i;
const OTHER_VISIT_WORDS = /\b(?:other|another|second|both|all|also|too|as well|rest|remaining|otra|otro|tambi[eé]n|ambas|ambos)\b/i;

/**
 * Is a request to file (the words of a ticket or of the caller's request) the
 * one that was already done on the call? Only then is it not filed. Times it
 * names must all be times of the visits done (and a day it names must be one of
 * theirs); naming no time, it is the done one only when the person has no other
 * live visit left. A later request for another visit files (Codex P1 on #564).
 */
export function liveRequestIsHandled(
  callKey: string | undefined,
  action: LiveAppointmentAction,
  words: { time?: string; summary?: string; personId?: string },
  now?: Date,
): boolean {
  const r = callKey ? done.get(callKey)?.get(action) : undefined;
  if (!r || !r.everDone) return false;
  // THE STRICT RULE (Wayne, Dec 10: "Option A"). A ticket is dropped only when the call
  // had exactly ONE patient (and the ticket is for that patient), exactly ONE visit done,
  // nothing of that kind left failed, and the words name no other date or time.
  // Anything else files: a duplicate for staff to close costs less than a dropped request.
  if (r.persons.size !== 1 || !words.personId || !r.persons.has(words.personId)) return false;
  if (r.doneIds.size !== 1 || r.handled.length !== 1 || r.failedIds.size > 0 || r.unknownFailure) return false;
  const text = `${words.time ?? ''} ${words.summary ?? ''}`;
  const todayIso = pacificNow(now).isoDate;
  // A clock word the reader cannot resolve ("9 AM and noon") names a time that
  // was not checked: not handled.
  if (UNRESOLVED_CLOCK_WORDS.test(text)) return false;
  // A compact time anywhere in the words ("9 AM and 1430") is a time that was not checked.
  if (COMPACT_TIME.test(text)) return false;
  if (unreadClockTokens(text) > 0) return false;
  if (VAGUE_CLOCK.test(text)) return false;
  if (/(?:\d\s*(?:[ap]\.?\s?m\.?)?\s*(?:or so|ish)\b)|(?:\b(?:around|about|approx(?:imately)?|roughly|como a las)\s+(?:at\s+)?\d)/i.test(text) && !/\b(?:about|around)\s+(?:the\s+)?\d{1,2}\s*(?:st|nd|rd|th|years?|yrs?|months?|weeks?|days?|minutes?|mins?|hours?|dollars?|people|times|visits?)\b/i.test(text)) return false;
  if (/\b(?:around|about|approx(?:imately)?|roughly|como a las)\s+(?:the\s+)?\d{1,2}(?![\d]|\s*(?:st|nd|rd|th|years?|yrs?|months?|weeks?|days?|minutes?|mins?|hours?|dollars?|people|times|visits?))/i.test(text)) return false;
  if (words.time && strayNumberInTime(words.time)) return false;
  // "9 AM or 10", "10 or 9 AM": a second time beside a read one, in any of the words.
  const UNIT = String.raw`(?![\d:/]|\s*(?:st|nd|rd|th|years?|yrs?|months?|weeks?|days?|minutes?|mins?|hours?|dollars?|people|times|visits?))`;
  if (new RegExp(String.raw`(?:[ap]\.?\s?m\.?|:\d{2})\s*(?:or|and|/|,|to|-|–)\s*(?:at\s+)?\d{1,2}` + UNIT, 'i').test(text)) return false;
  if (new RegExp(String.raw`\b\d{1,2}\s*(?:or|and|/)\s*(?:\d{1,2}:\d{2}|\d{1,2}\s*[ap]\.?\s?m)`, 'i').test(text)) return false;
  // An explicit time that does not parse ("1430", "after lunch") was not checked.
  if (words.time?.trim() && (timesNamedIn(words.time).length === 0 || COMPACT_TIME.test(words.time))) return false;
  // Only a date long past (a date of birth) is not a day asked about; yesterday's visit is (Codex P1, round 31).
  const longPast = addDays(todayIso, -60);
  const days = new Set([...daysNamedIn(text, todayIso)].filter((d) => d >= longPast));
  if (days.size > 1) return false;
  const day = [...days][0];
  // A day or a visit named in words the reader cannot resolve ("Friday", "next
  // week", "the other one") is not the done one unless a date says so.
  if (!day && UNRESOLVED_DAY_WORDS.test(text)) return false;
  if (RELATIVE_DAY.test(text)) return false;
  if (weekdayContradicts(text, day)) return false;
  if (OTHER_VISIT_WORDS.test(text)) return false;
  // "this afternoon" names a half of the day no clock reading carries: only a time can match it.
  if (PART_OF_DAY.test(text) && (timesNamedIn(text).length === 0 || timesNamedIn(text).some((t) => !t.meridiemStated))) return false;
  // ... and a part of day beside a stated a.m./p.m. must agree with it ("the afternoon one, 9 AM").
  const half = partOfDayHalf(text);
  if (half === 'both') return false;
  if (half && timesNamedIn(text).some((t) => (half === 'am') !== (t.minutes < 720))) return false;
  const times = timesNamedIn(text);
  // The day and the time must belong to the SAME done visit: Monday 9 AM and
  // Tuesday 10 AM done does not cover "Monday at 10 AM".
  const candidates = day ? r.handled.filter((h) => h.isoDate === day) : r.handled;
  if (day && candidates.length === 0) return false;
  // Visits of the person still to do (the mirror lags a write, so those done on
  // this call do not count), in the day named or anywhere.
  const left = r.otherLive.filter((o) => !r.doneIds.has(o.id) && (!day || o.isoDate === day));
  if (times.length === 0) return left.length === 0;
  const fits = (begin: string | null, t: { minutes: number; meridiemStated: boolean }) =>
    Boolean(begin) && (t.meridiemStated ? minutesOf(begin as string) === t.minutes : minutesOf(begin as string) % 720 === t.minutes % 720);
  // Each time named is a done visit's, and no other live visit shares it
  // (a time with no day could be either one).
  return times.every((t) => candidates.some((h) => fits(h.begin, t)) && !left.some((o) => !o.begin || fits(o.begin, t)));
}

/** The visits done on the call, as words for staff: "2026-10-06 at 9:00 AM". */
export function liveActionHandledWords(callKey: string | undefined, action: LiveAppointmentAction, scope?: { personId?: string }): string {
  const r = callKey ? done.get(callKey)?.get(action) : undefined;
  const mine = (r?.handled ?? []).filter((h) => !scope || (scope.personId !== undefined && h.personId === scope.personId));
  return mine.map((h) => `${h.isoDate}${h.begin ? ` at ${spoken(h.begin)}` : ''}`).join('; ');
}

/**
 * True when at least one appointment of this kind was done on the call, whatever came after.
 * With a scope, only for that patient: a ticket never names another patient's visit.
 */
export function liveActionDoneAny(callKey: string | undefined, action: LiveAppointmentAction, scope?: { personId?: string }): boolean {
  const r = callKey ? done.get(callKey)?.get(action) : undefined;
  if (!r?.everDone) return false;
  if (!scope) return true;
  return scope.personId !== undefined && r.persons.has(scope.personId);
}

export function forgetLiveActions(callKey: string): void {
  done.delete(callKey);
}
