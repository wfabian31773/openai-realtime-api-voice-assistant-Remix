/**
 * WHERE AN AFTER-HOURS TICKET GOES WHEN THE APP SHOULD NOT DECIDE IT ALONE.
 *
 * The after-hours line files through `/submit-ticket`, which derives the
 * department server-side; every other call still does. Two kinds of call are
 * the operator's to route, and the app cannot tell them from the rest:
 *
 *   1. A POST-OPERATIVE MEDICATION PROBLEM — a patient who had surgery or a
 *      procedure whose post-op drops never reached the pharmacy, or who has
 *      run out. Operator, 2026-10-02, asked whether that is a reason to ring
 *      the on-call provider: "no, it should record an urgent ticket in after
 *      hours." CAa2e451aba415a1deb97a72374e3e1784 and
 *      CAb475175ff010615e82b9f6799c0fb114 (2026-10-02 00:41/00:46 UTC) are
 *      the shape: two medium tickets, one in Technicians Support, both
 *      unassigned, for a patient whose steroid drops were not at the pharmacy
 *      the evening of their procedure.
 *
 *   2. A SAME-DAY REQUEST — about an appointment today: confirming it,
 *      cancelling or moving it, running late, standing outside the office.
 *      Operator, same message: "same day tickets are worked in the after
 *      hours department." On 2026-10-01, 7 of the 8 tickets filed between 6
 *      and 8 AM Pacific were same-day, every one landed in the HVA Hub or
 *      Surgery Coordination, and staff first touched them at 8:17–8:26 —
 *      after both 8:00 appointments. VA-66656, a patient outside a closed
 *      building for a 7:15 surgery, had no human touch at all.
 *
 *   3. AN OPTICAL REQUEST — glasses, frames, lenses, contacts as products:
 *      order status, pickup, repairs, new orders. The model names this on
 *      `create_ticket` (`request_category: optical_request`). Ticketing
 *      already assigns Optical tickets by location, so the voice side sends
 *      department 1 and the office when known. Classification is the model's
 *      job (standing instruction 3) — this module does not scan the words
 *      for "glasses".
 *
 * Everything else is left to the app exactly as before: this returns
 * `{ kind: 'default' }` and the caller sends no department.
 *
 * SAME-DAY ONLY BEFORE THE OFFICE DAY ENDS. The line runs from 5 PM to 8 AM
 * Pacific and all weekend. A 6 AM call about "today" is about a day that has
 * not started; a 9 PM call about "today's appointment" is about one that is
 * over, and the morning queue it would join is the ordinary one. So a call
 * after 5 PM Pacific is never same-day, whatever the words say.
 *
 * The cue lists err toward the CHEAP direction on both kinds. A false
 * same-day costs a department transfer by a staffer; a false post-op costs an
 * urgent flag on a ticket that is not urgent. Neither ever rings anybody —
 * ringing is the escalation gate's decision, never this module's.
 */
import { AFTER_HOURS_DEPARTMENT_ID } from '../tools/afterHoursTaxonomy';
import { MEDICAL_RECORDS_DEPARTMENT_ID } from '../tools/medicalRecordsTaxonomy';
import { OPTICAL_DEPARTMENT_ID } from '../tools/opticalTaxonomy';
import { HUB_DEPARTMENT_ID, hubReasonById } from '../tools/hubTaxonomy';
import { BILLING, SCHEDULING, fold as queueFold, namesAProcedure } from '../tools/queueRouting';

/** The Support Center's own pair for a post-op question in department 8. */
export const POST_PROCEDURE_REQUEST = {
  requestTypeId: 35,
  requestReasonId: 171,
  requestReason: 'Post-Procedure Questions',
} as const;

export type AfterHoursRoute =
  | { kind: 'post_op_medication'; departmentId: number; priority: 'urgent' }
  | { kind: 'same_day'; departmentId: number }
  | { kind: 'optical'; departmentId: number }
  | { kind: 'medical_records'; departmentId: number }
  | { kind: 'scheduling'; departmentId: number }
  | { kind: 'existing_appointment'; departmentId: number }
  | { kind: 'billing'; departmentId: number }
  | { kind: 'default' };

const fold = (s: string) =>
  ` ${s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ')} `;

/**
 * The caller had the operation already. "After my surgery", "had a procedure
 * today", "post-op". A FUTURE operation is deliberately not here: a patient
 * whose pre-op drops are missing before tomorrow's surgery is a different
 * request, and the ruling was about after.
 */
const POST_OP_TERMS = [
  'post-op', 'post op', 'postop', 'post-operative', 'post operative', 'postoperative',
  'postoperatorio', 'post operatorio', 'post-operatorio', 'me operaron', 'me opere',
  'despues de la cirugia', 'despues de mi cirugia', 'despues de la operacion',
];
/**
 * "Had surgery", "after the procedure" — and NOT "had surgery scheduled for
 * tomorrow" or "after my surgery next week", where the trigger word is there
 * and the operation has not happened (Codex P2, #345). The lookahead reads
 * only the words straight after the operation, so a completed operation
 * followed later in the sentence by a scheduled follow-up still counts.
 */
const POST_OP_PATTERN =
  /\b(recent|recently|after|following|post|had|since|from)\s+(\w+\s+){0,2}(surgery|surgical|operation|procedure)\b(?!\s+(is\s+|was\s+|has been\s+)?(scheduled|booked|set|planned|tomorrow|next|coming|upcoming|later)\b)/;

/** A medication or prescription is the subject. */
const MEDICATION_TERMS = [
  'prescription', 'pharmacy', 'drops', 'eye drop', 'medication', 'medicine', 'refill',
  'steroid', 'antibiotic', 'receta', 'farmacia', 'gotas', 'medicamento', 'medicina',
];

/**
 * WHEN THE OPERATION WAS. "Had cataract surgery two years ago, needs a drops
 * refill" and "seen after the procedure last year" filed POST-OP MEDICATION —
 * URGENT (2 of 5 refills on 2026-12-05): the words above carry no time. The
 * ruling is about a patient just out of surgery, so a surgery counts as recent
 * within RECENT_SURGERY_DAYS, stated in the words or dated on the record. A
 * stated old time wins over the post-op words; only a record date inside the
 * window overrides it. "Recently" and "just had" are the caller's own claim
 * of recency and count.
 */
export const RECENT_SURGERY_DAYS = 14;
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, un: 1, una: 1, uno: 1, two: 2, dos: 2, three: 3, tres: 3, four: 4, cuatro: 4,
  five: 5, cinco: 5, six: 6, seis: 6, seven: 7, siete: 7, eight: 8, ocho: 8, nine: 9, nueve: 9,
  ten: 10, diez: 10, eleven: 11, once: 11, twelve: 12, doce: 12, thirteen: 13, trece: 13,
  fourteen: 14, catorce: 14, fifteen: 15, quince: 15, twenty: 20, veinte: 20, thirty: 30, treinta: 30,
};
const COUNT = String.raw`(\d+|${Object.keys(NUMBER_WORDS).join('|')})`;
const RECENT_WORDS =
  /\b(today|tonight|yesterday|this (morning|afternoon|evening|week)|last (night|week)|earlier today|the other day|(a )?(few|couple( of)?) days ago|recently|recent|just had|hoy|ayer|anoche|esta (manana|tarde|semana)|la semana pasada|hace (unos|un par de|pocos) dias|recientemente)\b/;
const OLD_WORDS =
  /\b((several|many|a few|few|couple( of)?) (months|years) ago|months ago|years ago|last (month|year)|a while (ago|back)|long time ago|el ano pasado|el mes pasado|hace (tiempo|mucho|anos|meses|varios (meses|anos)))\b/;
const DAYS_AGO = new RegExp(String.raw`\b${COUNT} days? ago\b|\bhace ${COUNT} dias?\b`, 'g');
const WEEKS_AGO = new RegExp(String.raw`\b${COUNT} weeks? ago\b|\bhace ${COUNT} semanas?\b`, 'g');
const LONG_AGO = new RegExp(String.raw`\b${COUNT} (months?|years?) ago\b|\bhace ${COUNT} (mes|meses|ano|anos)\b`);
// A birth year is not a surgery year.
const YEAR_NAMED = /(?<!\b(?:born|nacio|nacida|nacido) )\b(?:in|back in|en) ((?:19|20)\d\d)\b/g;

const countOf = (w: string) => (/^\d+$/.test(w) ? Number(w) : NUMBER_WORDS[w] ?? NaN);

export interface PostOpRecencyOptions {
  /** The confirmed record's latest surgery date, YYYY-MM-DD, when the call site holds one. */
  surgeryDate?: string;
  now?: Date;
}

/** What the words and the record say about when the operation was. */
export function surgeryTimeframe(text: string, opts: PostOpRecencyOptions = {}): { recent: boolean; old: boolean } {
  const { isoDate } = pacificNow(opts.now ?? new Date());
  if (opts.surgeryDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.surgeryDate)) {
    const [a, b] = [opts.surgeryDate, isoDate].map((d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)));
    const daysAgo = Math.round((b - a) / 86_400_000);
    // The record is a fact; a future date on it is not a surgery that happened.
    return daysAgo >= 0 && daysAgo <= RECENT_SURGERY_DAYS ? { recent: true, old: false } : { recent: false, old: true };
  }
  const t = fold(text);
  let recent = RECENT_WORDS.test(t);
  let old = OLD_WORDS.test(t) || LONG_AGO.test(t);
  for (const m of t.matchAll(DAYS_AGO)) {
    const n = countOf(m[1] ?? m[2]);
    if (n <= RECENT_SURGERY_DAYS) recent = true;
    else if (n > RECENT_SURGERY_DAYS) old = true;
  }
  for (const m of t.matchAll(WEEKS_AGO)) {
    const n = countOf(m[1] ?? m[2]);
    if (n * 7 <= RECENT_SURGERY_DAYS) recent = true;
    else if (n * 7 > RECENT_SURGERY_DAYS) old = true;
  }
  for (const m of t.matchAll(YEAR_NAMED)) {
    if (Number(m[1]) < Number(isoDate.slice(0, 4))) old = true;
  }
  return { recent: recent && !old, old };
}

/**
 * The caller had the operation, and recently. The explicit post-op words
 * count with no time stated (fail toward urgent); "had surgery", "after the
 * procedure" count only with recency evidence. A stated old time is never
 * post-op. `opts` is optional so existing callers read the words alone.
 */
export function mentionsPostOp(text: string, opts?: PostOpRecencyOptions): boolean {
  const t = fold(text);
  const explicit = POST_OP_TERMS.some((term) => t.includes(term));
  if (!explicit && !POST_OP_PATTERN.test(t)) return false;
  const when = surgeryTimeframe(text, opts);
  if (when.old) return false;
  return explicit || when.recent;
}

/** An operation the caller already had, at any time: the post-op words with no recency read. */
export function mentionsPastSurgery(text: string): boolean {
  const t = fold(text);
  return POST_OP_TERMS.some((term) => t.includes(term)) || POST_OP_PATTERN.test(t);
}

export function mentionsMedication(text: string): boolean {
  const t = fold(text);
  return MEDICATION_TERMS.some((term) => t.includes(term));
}

/** Post-op AND a medication problem — the shape the 2026-10-02 ruling covers. */
export function mentionsPostOpMedication(text: string, opts?: PostOpRecencyOptions): boolean {
  return mentionsPostOp(text, opts) && mentionsMedication(text);
}

/**
 * THE MODEL'S `post_op_prescription` IS CHECKED AGAINST ITS OWN WORDS, as
 * `appointment_today` is (v243). It stood alone and won outright, so a refill
 * two years after cataract surgery filed urgent. It stands when the words or
 * the record put the surgery inside the window, or carry an explicit post-op
 * word with no old time; a stated old time, an old record date, or no post-op
 * wording or time at all and it falls through to ordinary routing. The flag
 * itself asserts the surgery, so a recent time alone ("drops from today are
 * not at the pharmacy") backs it.
 */
export function postOpFlagHolds(flag: boolean | undefined, text: string, opts?: PostOpRecencyOptions): boolean {
  if (flag !== true) return false;
  const when = surgeryTimeframe(text, opts);
  if (when.old) return false;
  if (when.recent) return true;
  const t = fold(text);
  return POST_OP_TERMS.some((term) => t.includes(term));
}

const TODAY = /\b(today|tonight|this morning|hoy|esta manana)\b/;
const VISIT = /\b(appointment|appt|cita|surgery|surgical|cirugia|procedure|exam|visit|consulta)\b/;
/** Time-critical without the word "today": the 8:00 running-late call never said it. */
const ON_THE_WAY =
  /\b(running late|run late|be late|late for|on (my|our|his|her) way|outside the (office|building|clinic)|voy tarde|vamos tarde|llego tarde|estoy afuera)\b/;

export function soundsSameDay(text: string): boolean {
  const t = fold(text);
  return (TODAY.test(t) && VISIT.test(t)) || ON_THE_WAY.test(t);
}

/** The request is ABOUT an appointment — the words, not the procedure or the subject. */
const APPOINTMENT_WORD = /\b(appointment|appt|cita|visit|consulta|check[- ]?in)\b/;

export function soundsAboutAnAppointment(text: string): boolean {
  const t = fold(text);
  return APPOINTMENT_WORD.test(t) || ON_THE_WAY.test(t);
}

/** The practice's clock, whatever the server's is. */
export function pacificNow(now: Date = new Date()): { isoDate: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return {
    isoDate: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

/** "8:00 AM" -> 480. Undefined when the time is missing or unreadable. */
export function minutesOf(time: string | undefined): number | undefined {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((time ?? '').trim());
  if (!m) return undefined;
  const hour = (Number(m[1]) % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0);
  return hour * 60 + Number(m[2]);
}

/**
 * The confirmed record holds an appointment later today. A time we cannot
 * read counts as later — the date alone says it is today, and the office day
 * has not ended (the caller checks that first).
 */
export function recordHasAppointmentLaterToday(
  upcoming: ReadonlyArray<{ isoDate?: string; startTime?: string }> | undefined,
  now: Date = new Date(),
): boolean {
  const { isoDate, minutes } = pacificNow(now);
  return (upcoming ?? []).some((apt) => {
    if (apt.isoDate !== isoDate) return false;
    const at = minutesOf(apt.startTime);
    return at === undefined || at > minutes;
  });
}

const OFFICE_DAY_ENDS_AT = 17 * 60;

/**
 * v243 — THE MODEL'S OWN WORDS NAME ANOTHER DAY.
 *
 * `appointment_today` is the model's reading, and on a Sunday or an early
 * Monday morning it reads "today" into a call about tomorrow's appointment.
 * Measured, after-hours tickets filed same-day over the Pacific days
 * 2026-11-01..15: 121; on 7 the request named another day (a date, a weekday
 * or "tomorrow") and nothing that is today, and staff moved 6 of the 7 out of
 * After Hours (5 to the HVA Hub, 1 to Surgery). Every one of the 7 was a
 * Sunday or Monday-morning call about the next day, and none said "today", so
 * the flag was the only same-day arm that could have fired (VA-85446
 * `CAdaa3dec3d92a4ec4eb3cd7b9e4376f35` and VA-85461
 * `CA7d16143b97bf5f1ef0ff5c647221b7f1`, read from the stored arguments, both
 * carry `appointment_today: true` beside "Monday, November 16").
 *
 * So the flag stands only when the words do not say otherwise: a request that
 * names a day other than today, and no day that is today, is not a same-day
 * request whatever the flag says. A date with a year outside this year and the
 * next, or one straight after a birth word, is a date of birth and names no
 * day. Anything the words leave open (no day named, or today named beside
 * another) keeps the flag, so this can only ever take a ticket OUT of the
 * same-day route, never put one in.
 */
const WEEKDAYS = [
  ['sunday', 'domingo'],
  ['monday', 'lunes'],
  ['tuesday', 'martes'],
  ['wednesday', 'miercoles'],
  ['thursday', 'jueves'],
  ['friday', 'viernes'],
  ['saturday', 'sabado'],
] as const;
const MONTHS_EN = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const MONTHS_ES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];
const SAYS_TODAY =
  /\b(today|tonight|this (morning|afternoon|evening)|hoy|esta (manana|tarde|noche))\b/;
/** "Mañana" is tomorrow unless it is "the morning": esta, la or las mañana ("8 de la mañana", "por la mañana"). */
const SAYS_TOMORROW = /\btomorrow\b|(?<!\b(esta|la|las)\s)\bmanana\b/;
const BIRTH_WORD = /\b(birth|born|dob|d\.o\.b|birthday|nacimiento|nacio|nacida|nacido|cumpleanos)\b[^.]{0,25}$/;
const EN_DATE = new RegExp(
  `\\b(${MONTHS_EN.join('|')})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`,
  'g',
);
const ES_DATE = new RegExp(
  `\\b(\\d{1,2})\\s+de\\s+(${MONTHS_ES.join('|')}|setiembre)\\b(?:\\s+(?:de|del)\\s+(\\d{4}))?`,
  'g',
);

const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

/** What the words say about the day: today, another day, both, or neither. */
export function daysNamed(text: string, now: Date = new Date()): { today: boolean; other: boolean } {
  const t = fold(text);
  const { isoDate } = pacificNow(now);
  const [year, month, day] = isoDate.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  let today = SAYS_TODAY.test(t);
  let other = SAYS_TOMORROW.test(t);
  WEEKDAYS.forEach((names, i) => {
    if (names.some((n) => new RegExp(`\\b${n}\\b`).test(t))) {
      if (i === weekday) today = true;
      else other = true;
    }
  });
  const date = (m: number, d: number, y: number | undefined, at: number) => {
    if (y !== undefined && y !== year && y !== year + 1) return; // a date of birth
    if (BIRTH_WORD.test(t.slice(0, at))) return;
    // Today only in this year: next year's same month and day is another day
    // (review of #489).
    if (m === month && d === day && (y === undefined || y === year)) today = true;
    else other = true;
  };
  for (const hit of t.matchAll(EN_DATE)) {
    date(MONTHS_EN.indexOf(hit[1]) + 1, Number(hit[2]), hit[3] ? Number(hit[3]) : undefined, hit.index ?? 0);
  }
  for (const hit of t.matchAll(ISO_DATE)) {
    date(Number(hit[2]), Number(hit[3]), Number(hit[1]), hit.index ?? 0);
  }
  for (const hit of t.matchAll(ES_DATE)) {
    const m = hit[2] === 'setiembre' ? 9 : MONTHS_ES.indexOf(hit[2]) + 1;
    date(m, Number(hit[1]), hit[3] ? Number(hit[3]) : undefined, hit.index ?? 0);
  }
  return { today, other };
}

/**
 * The model's `appointment_today` stands unless its own words name only
 * another day. Read by the route and by the v166 time-conflict check, so a
 * vetoed flag can do neither.
 */
export function appointmentTodayHolds(flag: boolean | undefined, text: string, now: Date = new Date()): boolean {
  if (flag !== true) return false;
  const named = daysNamed(text, now);
  return !(named.other && !named.today);
}

export function routeAfterHoursTicket(input: {
  /** The model's own reading — `post_op_prescription` on create_ticket. */
  postOpMedication?: boolean;
  /** The model's own reading — `appointment_today` on create_ticket. */
  appointmentToday?: boolean;
  /**
   * The model's own reading — `request_category: optical_request`.
   * Never inferred from the words. A glasses request the model left as
   * `general_question` stays the app's to route.
   */
  opticalRequest?: boolean;
  /** What the caller needs, as the model wrote it. */
  text: string;
  /** Only a CONFIRMED record's appointments; a phone candidate's are not the caller's. */
  confirmedUpcoming?: ReadonlyArray<{ isoDate?: string; startTime?: string }>;
  /** The request's own category is an appointment one (confirm, cancel, move, book). */
  appointmentIntent?: boolean;
  /**
   * v190: a medical records request — the model's category, or a records
   * request the escalation gate refused on this call. Files to Medical
   * Records (operator, 2026-11-09: records requests never ring the on-call).
   */
  recordsRequest?: boolean;
  /**
   * v202: the after-hours taxonomy read the request as URGENT (a symptom, an
   * injury). An urgent appointment request keeps the app's routing and its
   * urgent hint rather than going to the Hub as a routine booking.
   */
  urgent?: boolean;
  /**
   * v281: a question about a bill, a charge, a balance, a statement, a refund
   * or a claim that already happened (`isAfterTheFactBillingQuestion`, read
   * over the request summary). Files to Billing (operator, 2026-11-30: billing
   * "just collect and resolve billing questions after the fact"). The model's
   * `billing_question` category alone never routes: a price question is one.
   */
  billingQuestion?: boolean;
  /**
   * v300: the request is a cancel, confirm or reschedule of an EXISTING
   * appointment (`existingAppointmentAction`). Files to the HVA Hub even when
   * it is about today (master routing table R-005, R-030, R-037).
   */
  existingAppointmentAction?: ExistingAppointmentAction | null;
  /**
   * v300: the request names a symptom on the signed-off urgent list
   * (`urgentRefusalFiling`, #556/#557). Keeps an existing-appointment request
   * on today's routing: urgent stays in After Hours.
   */
  urgentListed?: boolean;
  now?: Date;
}): AfterHoursRoute {
  const now = input.now ?? new Date();
  if (input.postOpMedication === true) {
    return { kind: 'post_op_medication', departmentId: AFTER_HOURS_DEPARTMENT_ID, priority: 'urgent' };
  }
  // A records request outranks the post-op WORDS: records about a surgery
  // name the surgery and its drops, and are still a records request. The
  // model's own post-op flag above still wins.
  if (input.recordsRequest === true) {
    return { kind: 'medical_records', departmentId: MEDICAL_RECORDS_DEPARTMENT_ID };
  }
  if (mentionsPostOpMedication(input.text)) {
    return { kind: 'post_op_medication', departmentId: AFTER_HOURS_DEPARTMENT_ID, priority: 'urgent' };
  }
  // The model named Optical. A pickup or repair "today" is still Optical's
  // work; same-day After Hours is for appointments, not eyewear.
  if (input.opticalRequest === true) {
    return { kind: 'optical', departmentId: OPTICAL_DEPARTMENT_ID };
  }
  // A bill for today's visit is still Billing's work, not a same-day ticket.
  if (input.billingQuestion === true) {
    return { kind: 'billing', departmentId: BILLING };
  }
  /**
   * v300 — A CANCEL, CONFIRM OR RESCHEDULE GOES TO THE HVA HUB, TODAY TOO.
   *
   * The same-day branch below (operator, 2026-10-02) ran first, and the line
   * runs 5 PM–8 AM, so every call from midnight to 8 AM about today's visit
   * filed to After Hours and stayed there: 10 on the morning of 2026-12-08
   * (VA-94991..VA-95010, Support Desk audit). The master routing table
   * (ticketing-app #478) supersedes the ruling for these: after hours changes
   * nothing, only urgent goes to After Hours (R-037); a reschedule is the
   * Hub's, type 32 / 147 (R-005); a cancel or confirm that was not done live
   * is the Hub's, type 32 / 148 or 149 (R-030). Urgent (the taxonomy's
   * reading or a listed symptom) and a named operation keep today's routing.
   * Running late or standing outside is not one of these and stays same-day.
   */
  if (
    input.existingAppointmentAction &&
    input.urgent !== true &&
    input.urgentListed !== true &&
    !namesAProcedure(input.text)
  ) {
    return { kind: 'existing_appointment', departmentId: HUB_DEPARTMENT_ID };
  }
  if (pacificNow(now).minutes < OFFICE_DAY_ENDS_AT) {
    // The record says WHEN the caller is due, never WHAT they are calling about:
    // a refill or a billing question from a patient who happens to be due this
    // afternoon is not a same-day ticket (Codex P2, #345). So the record only
    // backs up a request that is already about an appointment.
    const aboutAnAppointment = input.appointmentIntent === true || soundsAboutAnAppointment(input.text);
    if (
      appointmentTodayHolds(input.appointmentToday, input.text, now) ||
      soundsSameDay(input.text) ||
      (aboutAnAppointment && recordHasAppointmentLaterToday(input.confirmedUpcoming, now))
    ) {
      return { kind: 'same_day', departmentId: AFTER_HOURS_DEPARTMENT_ID };
    }
  }
  /**
   * v202: AN APPOINTMENT REQUEST THAT IS NOT ABOUT TODAY GOES TO THE HVA HUB,
   * where staff were moving it by hand. Standing instruction 10: anything
   * schedule-related goes to the Hub from every queue, except a surgery date.
   *
   * The app decided these until now, and a department-8 HINT decided the app:
   * a request summary carrying "callback" matched the after-hours taxonomy's
   * Callback Request (department 8), so "new patient wants an appointment,
   * prefers a phone callback" filed in After Hours. Measured over the fourteen
   * Pacific days 2026-10-28..11-10, no-IVR tickets whose category is
   * Appointment Request, not same-day and naming no operation: 68 landed in
   * the Hub and 66 stayed there; 37 landed elsewhere (After Hours 29, Surgery
   * 7, Technicians 1) and staff moved 24 of them to the Hub, left 8 and moved
   * 5 elsewhere. The category is the model's (`request_category`), so this
   * reads no words to decide WHAT the call is about, only whether an
   * operation is named, which keeps the surgery-date exception. A named
   * procedure counts as well as the word (`isSurgeryRequest` reads the surgery
   * taxonomy's own procedures, so a vitrectomy or a blepharoplasty is one too;
   * Codex on #450, 5302a5bc). v205: "needs scheduling for an eye exam" names
   * the exam, not an operation (`namesAProcedure`), so it reaches the Hub.
   */
  if (
    input.appointmentIntent === true &&
    input.urgent !== true &&
    // v300: a cancel, confirm or reschedule with a listed urgent symptom does
    // not reach the Hub through this fallback either (Codex P2 round 5 on
    // #564); it keeps the app's routing. A NEW booking is unchanged from main:
    // the 23-day replay found one (VA-88341) and staff kept it in the Hub.
    !(input.urgentListed === true && input.existingAppointmentAction) &&
    !namesAProcedure(input.text)
  ) {
    return { kind: 'scheduling', departmentId: HUB_DEPARTMENT_ID };
  }
  return { kind: 'default' };
}

/**
 * THE TYPE-32 PAIR FOR A SCHEDULING ROUTE. The route sends department 9 and,
 * until now, no hint, so the app fell to its catch-all 69 and the HVA rule
 * that reads only type 32 never saw the ticket (office-cancelled reschedules
 * among them). The model's category names the reason; the generic
 * `appointment_request` takes one only from the shared SCHEDULING cues, and
 * no cue means no hint, as before, rather than a guessed 146.
 */
const SCHEDULING_CATEGORY_REASON: Partial<Record<string, number>> = {
  new_appointment: 146,
  reschedule_appointment: 147,
  cancel_appointment: 148,
  confirm_appointment: 149,
};

export function schedulingHintFor(
  category: string | undefined,
  text: string,
): { requestTypeId: number; requestReasonId: number; requestReason: string } | null {
  const folded = queueFold(text);
  const reasonId = SCHEDULING_CATEGORY_REASON[category ?? '']
    ?? (category === 'appointment_request'
      ? SCHEDULING.find((s) => s.cues.some((c) => folded.includes(queueFold(c))))?.reasonId
      : undefined);
  // Only a pair department 9 owns, so the hint agrees with departmentId 9.
  const pair = reasonId === undefined ? null : hubReasonById(reasonId);
  if (!pair || pair.requestTypeId !== 32) return null;
  return { requestTypeId: pair.requestTypeId, requestReasonId: pair.requestReasonId, requestReason: pair.requestReason };
}

/** v300: what a request does to an appointment the patient already has. */
export type ExistingAppointmentAction = 'reschedule' | 'cancel' | 'confirm';
const EXISTING_ACTION_BY_REASON: Partial<Record<number, ExistingAppointmentAction>> = {
  147: 'reschedule',
  148: 'cancel',
  149: 'confirm',
};

/**
 * The request's action on an existing appointment, read the way its type-32
 * hint is (`schedulingHintFor`): the model's category, or for the legacy
 * `appointment_request` the shared SCHEDULING cues. A new appointment (146),
 * any other category, or no cue is null.
 */
export function existingAppointmentAction(category: string | undefined, text: string): ExistingAppointmentAction | null {
  const hint = schedulingHintFor(category, text);
  return hint ? EXISTING_ACTION_BY_REASON[hint.requestReasonId] ?? null : null;
}

/**
 * v300 — A CONFIRM THE CONFIRMED RECORD ALREADY HOLDS IS ANSWERED ON THE CALL.
 *
 * Master routing table R-030: a confirm is done on the call and is not filed
 * (DF-05: read back the date, time, provider and office). This line has no
 * scheduling write, but the appointment is already on the book; what the
 * caller asked was whether it is, and the record answers it (Support Desk
 * resolves these on sight: Wayne, 2026-12-04, "confirm-only calls answered
 * live get resolved"). VA-94996, 2026-12-08: filed to After Hours, resolved
 * with nothing to do.
 *
 * Only on a CONFIRMED record (a phone candidate's appointments are somebody
 * else's), only with an upcoming appointment on it, never when the caller's
 * own time for today disagrees with the record (that files high), never when
 * the caller asked to be contacted, and never on anything urgent. Otherwise
 * the confirm files to the Hub, type 32 / 149, as R-030 says for a confirm
 * that was not done live.
 */
export function confirmAnsweredFromRecord<A extends { isoDate?: string; startTime?: string }>(input: {
  action: ExistingAppointmentAction | null;
  recordConfirmed: boolean;
  confirmedUpcoming?: ReadonlyArray<A>;
  timeConflict: boolean;
  callbackRequired: boolean;
  urgent: boolean;
  urgentListed: boolean;
  /**
   * The caller's request words and stated time. The answer must be THE
   * appointment the caller asked about (Codex P1 on #564): with no day named
   * the record must hold exactly one upcoming visit; "today" must match
   * exactly one visit today; any other day named files (we do not guess which
   * of several later visits was meant). A stated time must equal the visit's.
   */
  text?: string;
  callerTime?: string;
  /**
   * Everything the caller said on the call (Codex P1 round 11 on #564). The
   * summary can be wrong; any other day or a different clock time the caller
   * named files the ticket.
   */
  callerWords?: string;
  /** The model's `appointment_today`, already checked by `appointmentTodayHolds`. */
  appointmentToday?: boolean;
  now?: Date;
}): A | null {
  if (input.action !== 'confirm' || !input.recordConfirmed) return null;
  if (input.timeConflict || input.callbackRequired || input.urgent || input.urgentListed) return null;
  const upcoming = (input.confirmedUpcoming ?? []).filter((apt) => apt.isoDate);
  if (upcoming.length === 0) return null;
  const now = input.now ?? new Date();
  const words = [input.text, input.callerTime].filter(Boolean).join(' ');
  const named = daysNamed(words, now);
  // Only a confirm of TODAY's visit, said in so many words, with exactly one
  // visit today on the record. Any other day ("next Friday", a numeric date)
  // or no day at all files (Codex P1 rounds 2-3 on #564: never guess).
  const heard = input.callerWords ?? '';
  // The numeric-date guard reads the caller's own words too (Codex P1 round 12 on #564).
  if (!named.today || named.other || NEXT_OR_LATER.test(fold(words)) || NUMERIC_DATE.test(words) || NUMERIC_DATE.test(heard)) return null;
  if (heard && (daysNamed(heard, now).other || NEXT_OR_LATER.test(fold(heard)))) return null;
  // The model must have read the request as about TODAY's visit (a caller
  // "calling today" about another visit is not), and it must have stated the
  // visit's time in `appointment_time`, which must be the record's (Codex P1
  // round 4 on #564): no time, no answer.
  if (input.appointmentToday !== true) return null;
  const fieldTime = spokenTimeOf(input.callerTime);
  if (!fieldTime) return null;
  const { isoDate } = pacificNow(now);
  const candidates = upcoming.filter((apt) => apt.isoDate === isoDate);
  if (candidates.length !== 1) return null;
  const apt = candidates[0];
  const startsAt = minutesOf(apt.startTime);
  if (startsAt === undefined) return null;
  // A part of the day said anywhere must be the visit's.
  // Every one of them (Codex P1 round 5 on #564).
  // Including the caller's own words (Codex P1 round 13 on #564).
  for (const hit of fold(`${words} ${heard}`).matchAll(PART_OF_DAY)) {
    const part = hit[1];
    const morning = startsAt < 12 * 60;
    const evening = startsAt >= 17 * 60;
    const saysMorning = /morning|manana/.test(part);
    const saysEvening = /evening|tonight|noche/.test(part);
    const saysAfternoon = /afternoon|tarde/.test(part);
    if ((saysMorning && !morning) || (saysEvening && !evening) || (saysAfternoon && (morning || evening))) return null;
  }
  // Every time the caller stated, in the field or in the summary, must be
  // the visit's (Codex P1 round 2 on #564).
  const stated = [
    ...(input.callerTime ? [input.callerTime] : []),
    ...Array.from((input.text ?? '').matchAll(STATED_TIME), (m) => m[0]),
    ...Array.from(heard.matchAll(STATED_TIME), (m) => m[0]),
  ];
  // Any other number left in the words (a bare "2 in the afternoon", "at 2
  // pm-ish") is a time the check can't place, so it files (Codex P1 round 10
  // on #564). Clock times read above, month-day dates and years are removed first.
  const leftover = fold(`${input.text ?? ''} ${heard}`)
    .replace(STATED_TIME, ' ')
    .replace(MONTH_DAY, ' ')
    // Only a plausible year; "1430" is a compact 24-hour time and stays a
    // number the check can't place (Codex P1 round 14 on #564).
    .replace(/\b20\d{2}\b/g, ' ');
  if (/\d/.test(leftover)) return null;
  // A time said in words ("two thirty", "half past one", "a las dos y media")
  // can't be checked against the record, so it files (Codex P1 round 9 on #564).
  if (SPELLED_TIME.test(fold(`${input.callerTime ?? ''} ${input.text ?? ''} ${heard}`))) return null;
  // A named clock time ("noon", "midnight") must be the visit's too
  // (Codex P1 round 6 on #564).
  for (const hit of fold(`${input.callerTime ?? ''} ${input.text ?? ''} ${heard}`).matchAll(NAMED_TIME)) {
    const at = minutesOf(apt.startTime);
    const named = /midnight|medianoche/.test(hit[1]) ? 0 : 12 * 60;
    if (at !== named) return null;
  }
  for (const said of stated) {
    // A bare hour ("at 2", "3 o'clock") reads only with its "at".
    const spoken = spokenTimeOf(said) ?? (/^\d{1,2}$/.test(said.trim()) ? spokenTimeOf(`at ${said.trim()}`) : undefined);
    // A time it can't read (00:30, 24-hour) files rather than being skipped
    // (Codex P1 round 7 on #564).
    if (!spoken) return null;
    // A zero-padded hour with no a.m./p.m. ("01:10") is a 24-hour clock, not
    // an ambiguous one: it files (Codex P1 round 8 on #564).
    if (!spoken.meridiemStated && /(?:^|\D)0\d:\d{2}/.test(said)) return null;
    const at = minutesOf(apt.startTime);
    if (at === undefined) return null;
    const same = spoken.meridiemStated ? at === spoken.minutes : at % 720 === spoken.minutes % 720;
    if (!same) return null;
  }
  return apt;
}
/** A later day without a date: next week, next Friday, the following Monday, in two weeks. */
const NEXT_OR_LATER = /\b(next|following|upcoming|later this|in (a|one|two|\d+) (days?|weeks?|months?)|proxim[oa]|siguiente|que viene)\b/;
/** A clock time in a summary: "1:10 PM", "2:30", "9 a.m.". */
const STATED_TIME = /\b\d{1,2}(?::\d{2})\s*(?:[ap]\.?\s?m\.?)?|\b\d{1,2}\s*[ap]\.?\s?m\.?(?![a-z])|\b(?<=(?:at|a las|around|for)\s)\d{1,2}\b(?![:/\d])|\b\d{1,2}(?=\s*o'?\s?clock)/gi;
/** A month-day date: "December 8", "dec. 8th", "8 de diciembre". */
const MONTH_DAY = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b|\b\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/g;
/** A clock time or number in words, English or Spanish. Fails closed: any hit files. */
const SPELLED_TIME = /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|thirty|forty|fifty|half past|quarter|o'?\s?clock|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|media|cuarto|quince|treinta)\b/;
/** A clock time said by name: noon, midday, midnight, mediodia, medianoche. */
const NAMED_TIME = /\b(noon|midday|mid-day|midnight|mediodia|medianoche)\b/g;
/** A part of the day: "this morning", "tonight", "por la tarde". */
const PART_OF_DAY = /\b(morning|afternoon|evening|tonight|(?:esta|la|por la) (?:manana|tarde|noche))\b/g;
/** A numeric date: 12/10, 12/10/2026, 12-10-2026. */
const NUMERIC_DATE = /\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/;

/** What the agent is told when a confirm is answered from the record. No ticket exists. */
export function confirmAnsweredMessage(apt: {
  date?: string; isoDate?: string; startTime?: string; provider?: string; location?: string;
}): string {
  const when = [apt.date || apt.isoDate, apt.startTime ? `at ${apt.startTime}` : null].filter(Boolean).join(' ');
  const who = apt.provider ? ` with ${apt.provider}` : '';
  const where = apt.location ? ` at the ${apt.location} office` : '';
  return (
    `No ticket was created: the patient's confirmed record already shows this appointment on the schedule (${when}${who}${where}). ` +
    'Read that appointment back to the caller and tell them it is on the schedule and they are all set. ' +
    'Do not say the confirmation was logged, noted, recorded, submitted or passed along, and do not promise a callback. ' +
    'Then ask whether they need anything else.'
  );
}

/**
 * A time the caller said, read loosely: "8", "8:30", "8 am", "8:30 a.m.",
 * "at 2:15pm", "9:00 AM". Returns minutes after midnight and whether a.m./p.m.
 * was stated. Undefined when no hour can be read.
 */
export function spokenTimeOf(text: string | undefined): { minutes: number; meridiemStated: boolean } | undefined {
  const t = fold(text ?? '');
  // A time has a colon, an a.m./p.m., or follows "at" / "a las". A bare number
  // (a date part, a count) is not a time.
  const m =
    /\b(\d{1,2}):(\d{2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)?/i.exec(t) ??
    /\b(\d{1,2})()\s*(a\.?\s?m\.?|p\.?\s?m\.?)/i.exec(t) ??
    /\b(?:at|a las)\s+(\d{1,2})()(?![\d/:])()/i.exec(t);
  if (!m) return undefined;
  const hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  if (hour < 1 || hour > 12 || minute > 59) {
    // A 24-hour time ("14:30") is still a time; anything else is not.
    if (hour >= 13 && hour <= 23 && minute <= 59 && !m[3]) return { minutes: hour * 60 + minute, meridiemStated: true };
    return undefined;
  }
  if (!m[3]) return { minutes: (hour % 12) * 60 + minute, meridiemStated: false };
  const pm = /^p/i.test(m[3]);
  return { minutes: ((hour % 12) + (pm ? 12 : 0)) * 60 + minute, meridiemStated: true };
}

export interface SameDayTimeConflict {
  callerTime: string;
  recordTimes: string[];
}

/**
 * THE CALLER'S TIME TODAY DISAGREES WITH THE RECORD'S — v166.
 *
 * A caller who believes their appointment today is at one time while the
 * confirmed record holds another is about to miss it, or arrive for it at the
 * wrong hour. Only a CONFIRMED record's appointments count (a phone
 * candidate's are somebody else's), only appointments dated today in the
 * practice's time zone, and only record times that can be read. A caller time
 * with no a.m./p.m. matches either half of the clock, so "eight" never
 * conflicts with 8:00 PM or 8:00 AM.
 */
export function sameDayTimeConflict(input: {
  callerTime: string | undefined;
  confirmedUpcoming?: ReadonlyArray<{ isoDate?: string; startTime?: string }>;
  now?: Date;
}): SameDayTimeConflict | null {
  const spoken = spokenTimeOf(input.callerTime);
  if (!spoken) return null;
  const { isoDate } = pacificNow(input.now ?? new Date());
  const today = (input.confirmedUpcoming ?? [])
    .filter((apt) => apt.isoDate === isoDate)
    .map((apt) => ({ label: apt.startTime ?? '', at: minutesOf(apt.startTime) }))
    .filter((apt): apt is { label: string; at: number } => apt.at !== undefined);
  if (today.length === 0) return null;
  const matches = today.some((apt) =>
    spoken.meridiemStated ? apt.at === spoken.minutes : apt.at % 720 === spoken.minutes % 720,
  );
  if (matches) return null;
  return { callerTime: (input.callerTime ?? '').trim(), recordTimes: today.map((apt) => apt.label) };
}

export function sameDayTimeConflictNote(conflict: SameDayTimeConflict): string {
  return (
    `APPOINTMENT TIME CONFLICT — TODAY: the caller said ${conflict.callerTime}; the patient record shows ` +
    `${conflict.recordTimes.join(', ')} today. Confirm the correct time with the patient before the appointment.`
  );
}

/** The line a staffer reads first, in `additionalDetails`. Never the caller's words. */
export function afterHoursRouteNote(kind: AfterHoursRoute['kind']): string | null {
  switch (kind) {
    case 'post_op_medication':
      return 'POST-OP MEDICATION — URGENT: a post-operative patient with a medication or prescription problem. Filed urgent to After Hours (operator ruling 2026-10-02); not a reason to ring the on-call provider.';
    case 'same_day':
      return 'SAME-DAY: this request is about an appointment today. Routed to After Hours, who work same-day tickets.';
    case 'optical':
      return 'OPTICAL: the model classified this as glasses, frames, lenses or contacts (order, status, pickup or repair). Filed to Optical Support; the ticketing app assigns by location.';
    case 'medical_records':
      return 'MEDICAL RECORDS: an after-hours records request. Filed to Medical Records; records requests never ring the on-call (operator ruling 2026-11-09).';
    case 'scheduling':
      return 'SCHEDULING: an appointment request that is not about today. Filed to the HVA Hub, who schedule.';
    case 'existing_appointment':
      return 'SCHEDULING: a cancel, confirm or reschedule of an existing appointment (today included). Filed to the HVA Hub, who schedule (routing table R-005 / R-030; after hours changes nothing, R-037).';
    case 'billing':
      return 'BILLING: a question about a bill, charge, balance, statement, refund or claim that already happened. Filed to Billing.';
    default:
      return null;
  }
}
