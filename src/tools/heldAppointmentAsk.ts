/**
 * v313 — A QUESTION ABOUT AN APPOINTMENT THE CALLER ALREADY HAS, ANSWERED ON
 * THE CALL, IS NOT A TICKET.
 *
 * Wayne, 2026-12-10, after VA-96102 (records), VA-95375 (optical) and
 * VA-79561 (records): "when the agent read the appointment, the caller was
 * satisfied and nothing is left to do, don't file." Support Desk sees it on
 * the optical, records and surgery lines. Two ways it filed:
 *
 *   1. The agent filed it itself (VA-95375): the caller asked to confirm a
 *      visit, the agent found it and read it out, the caller said yes, and the
 *      agent still called `file_optical_ticket` and promised a callback.
 *   2. The teardown sweep filed it (VA-96102, VA-79561): nothing was filed on
 *      the call, so the sweep recovered "a request" that was already answered.
 *
 * This module only READS. The filing tools and the sweep decide with it.
 * A real unfinished ask must still file, so every reader here leans to "file":
 * any other ask in the request, a date that is not on the schedule, a
 * not-found or unsure lookup, or no certain identity, and the answer is no.
 */
import { fold } from './queueRouting';
import { verifiedAppointmentContextFor, verifiedIdentityFor } from './verifiedIdentity';
import { callFactNoted, noteCallFact } from './gateAttempts';
import type { ToolResult } from './registry';

/** The fact a filing tool notes when it declined an answered appointment question. */
export const APPOINTMENT_ANSWERED_FACT = 'appointment_question_answered';

/** Asking about a held visit: confirm it, or when, what time, which office. */
export const HELD_VISIT_ASK = new RegExp(
  '\\b(?:confirm\\w*|verif\\w*|double[- ]check\\w*|check(?:ing)?\\s+(?:on|about)|make\\s+sure\\s+(?:of|about)?|' +
    'when|what\\s+(?:time|day|date)|which\\s+(?:day|office|location)|where\\s+(?:is|will)|' +
    'date\\s+(?:and\\s+time\\s+)?of|time\\s+of|know\\s+(?:when|the\\s+(?:date|time))|' +
    'confirmar)\\b' +
    '[^.;]{0,60}?\\b(?:appointments?|appts?|visits?|surgery|surgeries|procedures?|consult\\w*|follow[- ]?ups?|exams?|citas?)\\b|' +
    '\\b(?:next|upcoming|scheduled)\\s+(?:appointments?|appts?|visits?|surgery|procedures?|follow[- ]?ups?|exams?)\\b' +
    '[^.;]{0,30}?\\b(?:time|date|day|confirm\\w*)\\b',
);

/**
 * Anything else the request asks for, or a sign the answer was not there.
 * Generous on purpose: one of these and the request files as before.
 */
export const SOMETHING_ELSE = new RegExp(
  '\\b(?:' +
    // a change to the visit, or a new one
    'reschedul\\w*|re-schedul\\w*|cancel\\w*|mov(?:e|ed|ing)|chang\\w*|postpon\\w*|push\\w*|switch\\w*|' +
    'new\\s+(?:appointment|patient|visit)|another\\s+(?:appointment|visit)|book\\w*|' +
    'schedul(?:e|ing)\\s+(?:an?|another|her|his|their|the|a\\s+new)\\b|sooner|earlier\\s+(?:appointment|time|date)|' +
    'running\\s+late|late\\b|arriv\\w*|how\\s+early|wait\\w*|' +
    // anything to send, do, explain or look into
    'instruction\\w*|pre-?op\\w*|post-?op\\s+(?:instruction|care)|drops?|medicat\\w*|prescri\\w*|refill\\w*|' +
    'glasses|contacts?|lens\\w*|frames?|ride|transport\\w*|uber|lyft|' +
    'cost\\w*|price\\w*|pay\\w*|bill\\w*|balance|insur\\w*|authoriz\\w*|copay\\w*|' +
    'referr?\\w*|records?|forms?|clearance|paperwork|letters?|results?|notes?|fax\\w*|send\\w*|email\\w*|mail\\w*|' +
    'vision|sight|curtain|shadow|pain\\w*|blur\\w*|symptom\\w*|bleed\\w*|swell\\w*|itch\\w*|flash\\w*|floater\\w*|infect\\w*|' +
    'dilat\\w*|fast(?:ing)?|eat|drive|driver|anesthes\\w*|' +
    'call\\s*back|callback|return\\s+(?:her|his|the|a)\\s+call|speak\\s+(?:to|with)|talk\\s+(?:to|with)|' +
    'message|leave\\s+a|complain\\w*|question\\s+about|questions|concern\\w*|also|as\\s+well|additionally|' +
    // what the visit is for, how to prepare, who will call: not on the schedule
    'whether|or\\s+just|what\\s+(?:kind|type)|is\\s+for|options?|purpose|check[- ]?in|address|directions?|street|' +
    'restrict\\w*|start\\w*|stop\\w*|tak(?:e|ing)|eyeglass\\w*|coordinator|surgeon|discuss\\w*|around|' +
    'nobody|no\\s+one|anyone|anybody|someone|somebody|heard|hear|called|' +
    // the answer was not there
    'showing|' +
    'no\\s+(?:upcoming\\s+)?(?:appointment|record|visit)|not\\s+(?:on|in)\\s+(?:the\\s+)?(?:schedule|system)|' +
    // not on the books yet: "when are they going to do it", "to be scheduled"
    'going\\s+to|gonna|will\\s+(?:they|it|she|he)\\s+be|be(?:ing)?\\s+scheduled|get\\s+(?:it\\s+)?scheduled|not\\s+(?:yet\\s+)?scheduled|yet|' +
    "(?:could\\s*not|couldn't|unable\\s+to|cannot|can't|did\\s+not|didn't|does\\s+not|doesn't)\\s+" +
    '(?:find|locate|confirm|verify|see|show|have)|unsure|not\\s+sure|unknown|' +
    // after the fact, someone else's or not the caller's own visit
    'missed|no[- ]show|(?:office|clinic)\\s+(?:called|cancel\\w*|left)|' +
    'pace|facility|nursing|caregiver|on\\s+behalf' +
  ')\\b',
);

/**
 * True when the request asks only about a visit the caller already has (to
 * confirm it, or when, what time or where it is) and asks for nothing else.
 * "at the X office" and "her usual clinic" name the visit; they are folded to
 * a neutral word first so the office's name is never read as an ask.
 */
export function asksOnlyAboutHeldAppointment(text: string | undefined): boolean {
  if (!text?.trim()) return false;
  const t = fold(text)
    // "with Dr X at the Downey office" names the visit, it asks nothing of the office.
    .replace(/\bat\s+(?:the|our)\s+[a-z .'-]{1,30}?\s+(?:office|clinic|location)\b/g, ' at the place ')
    .replace(/\b(?:his|her|their|my|the)\s+(?:usual\s+)?(?:office|clinic)\b/g, ' the place ');
  if (!HELD_VISIT_ASK.test(t)) return false;
  return !SOMETHING_ELSE.test(t);
}

export interface HeldAppointment {
  /** YYYY-MM-DD */
  date: string;
  time?: string | null;
  office?: string;
  provider?: string;
  /** The schedule row's appointment type or category, when the schedule read had it. */
  kind?: string;
}

/**
 * The visits this call can read to the caller: a CERTAIN identity's schedule
 * (`verifiedIdentityFor` refuses an uncertain match), earliest first. Empty
 * when nobody was identified for certain or nothing upcoming is known, so the
 * request files.
 */
export function heldAppointmentsFor(callSid: string | undefined): HeldAppointment[] {
  const identity = verifiedIdentityFor(callSid);
  if (!identity) return [];
  const context = verifiedAppointmentContextFor(callSid);
  const fromSchedule: HeldAppointment[] = (context?.upcomingAppointments ?? [])
    .map((a) => ({
      date: String(a.isoDate ?? '').slice(0, 10),
      time: a.startTime || a.timeOfDay || null,
      office: a.location,
      provider: a.provider,
      kind: [a.appointmentType, a.category].filter(Boolean).join(' ') || undefined,
    }))
    .filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a.date))
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  if (fromSchedule.length) return fromSchedule;
  const next = identity.nextAppointment;
  const date = String(next?.date ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? [{ date, office: next!.location, ...(next!.provider ? { provider: next!.provider } : {}) }]
    : [];
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_DAY = new RegExp(
  `\\b(${MONTHS.join('|')}|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b|\\b(\\d{1,2})/(\\d{1,2})(?:/\\d{2,4})?\\b`,
  'g',
);

/** Month-day pairs ("12-08") a text names. */
function monthDaysNamed(text: string): string[] {
  const out: string[] = [];
  for (const m of fold(text).matchAll(MONTH_DAY)) {
    const month = m[1] ? MONTHS.findIndex((name) => name.startsWith(m[1].slice(0, 3))) + 1 : Number(m[3]);
    const day = Number(m[2] ?? m[4]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      out.push(`${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
    }
  }
  return out;
}

/**
 * Every date the request names is on the schedule. A request about a date the
 * schedule does not hold (another visit, a mistaken day) is not answered by
 * reading the schedule, so it files.
 */
export function namedDatesAreHeld(text: string, held: readonly HeldAppointment[]): boolean {
  const named = monthDaysNamed(text);
  if (!named.length) return true;
  const onFile = new Set(held.map((a) => a.date.slice(5)));
  return named.every((d) => onFile.has(d));
}

const NAMES_AN_OPERATION = /\b(?:surgery|surgeries|procedures?|operations?|cataract|lasik|yag|slt|injections?|cirugia)\b/;
const SURGERY_KIND = /surg|proced|cataract|lasik|yag|slt|inject|laser/i;
/** A post-op or pre-op visit is a visit, not the operation. */
const AROUND_THE_OPERATION = /\b(?:post|pre)[- ]?(?:op|operative|surg\w*)\b/gi;

/**
 * A question about a SURGERY is answered only by a surgery on the schedule:
 * the next row may be a post-op check or an exam, and "your surgery is on
 * the 8th" read off it would be wrong. So a request naming an operation needs
 * a held row whose type says so (on the date named, when one is named); the
 * routing copy of the next visit carries no type, so it never answers one.
 */
export function heldVisitFitsTheAsk(text: string, held: readonly HeldAppointment[], now: Date = new Date()): boolean {
  const f = fold(text);
  if (!NAMES_AN_OPERATION.test(f)) return true;
  // "today" / "tomorrow" name a day too (Codex P2 on #580, 108eef3).
  const relative = [/\btoday\b/.test(f) ? pacificDay(now) : '', /\btomorrow\b/.test(f) ? pacificDay(new Date(now.getTime() + 24 * 3600 * 1000)) : '']
    .filter(Boolean).map((d) => d.slice(5));
  const named = [...monthDaysNamed(text), ...relative];
  const isOperation = (a: HeldAppointment) => SURGERY_KIND.test((a.kind ?? '').replace(AROUND_THE_OPERATION, ' '));
  const onNamedDays = held.filter((a) => !named.length || named.includes(a.date.slice(5)));
  // Codex P2 on #580 (2b8bfa8): a surgery and an exam on the same day are two
  // visits; the agent may have read the exam, so the question is not answered.
  return onNamedDays.some(isOperation) && (!named.length || onNamedDays.every(isOperation));
}

/**
 * The held visits a question can mean (Wayne, 2026-12-10). A surgery question
 * means only a surgery-typed visit, and only on a day no other visit shares,
 * so the date the agent read out answers it only if it is that surgery's; with
 * none, the call files. Any other question can mean any held visit.
 */
const UNREAD_DAY =
  /\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b|\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\bnext\s+week\b|\bthis\s+week\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:the\s+)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twent\w*|thirt\w*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/;
const ASKS_THE_TIME = /\bwhat\s+time\b|\btime\s+(?:of|is|for)\b|\bthe\s+time\b|\bque\s+hora\b|\ba\s+que\s+hora\b/;
const ASKS_THE_OFFICE = /\bwhich\s+(?:office|location|clinic)\b|\bwhere\s+(?:is|will|do|should)\b|\bwhat\s+(?:office|location|address)\b|\bdonde\b/;
/** Years a date names in full ("12/18/2026", "12/18/26", "December 18, 2027"); a visit in another year does not answer it (Codex P2 on #580, aa99774). */
function yearsNamed(text: string): string[] {
  const f = fold(text);
  const slash = [...f.matchAll(/\b\d{1,2}\/\d{1,2}\/(\d{2}|\d{4})\b/g)].map((m) => (m[1].length === 2 ? `20${m[1]}` : m[1]));
  // "December 18, 2027", "Dec 18th 2027": a written year is the year asked
  // about (Codex P1 on #580, d026630).
  const written = [...f.matchAll(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(20\d{2})\b/g)].map((m) => m[1]);
  return [...slash, ...written];
}
export function visitsTheAskCanMean(text: string, held: readonly HeldAppointment[], now: Date = new Date()): HeldAppointment[] {
  // A request that names a day means the visits on that day only (Codex P1 on
  // #580, 6dbf5d3): reading another held visit's date does not answer it.
  const named = askedAbout(text, held, now);
  // A day named another way (a weekday, a numeric or ISO date, a spoken date
  // such as "December twentieth", Codex P2 on #580, 1b96aa5) is not read
  // here, so nothing on the schedule can be said to answer it (Codex P1 on
  // #580, b8aa3bd): the call files.
  if (!monthDaysNamed(text).length && UNREAD_DAY.test(fold(text))) return [];
  const onTheDayAnyDetail = (monthDaysNamed(text).length || /\b(?:today|tomorrow)\b/.test(fold(text)) ? named : [...held])
    .filter((a) => yearsNamed(text).every((y) => a.date.slice(0, 4) === y));
  // A visit answers only what it holds (Codex P1 on #580, aa99774): a time
  // asked about needs a visit with a time, an office asked about needs one with
  // an office. Without it the call files.
  const onTheDay = onTheDayAnyDetail.filter((a) =>
    (!ASKS_THE_TIME.test(fold(text)) || Boolean(String(a.time ?? '').trim())) &&
    (!ASKS_THE_OFFICE.test(fold(text)) || Boolean(String(a.office ?? '').trim())));
  if (!NAMES_AN_OPERATION.test(fold(text))) return onTheDay;
  const isOperation = (a: HeldAppointment) => SURGERY_KIND.test((a.kind ?? '').replace(AROUND_THE_OPERATION, ' '));
  return onTheDay.filter((a) => isOperation(a) && held.every((b) => b.date !== a.date || isOperation(b)));
}

const pacificDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(d);

/** The text names a held visit's day: its month and day, or "today"/"tomorrow" (Pacific) when one is held then. */
export function namesAHeldDate(text: string, held: readonly HeldAppointment[], now: Date = new Date()): boolean {
  const onFile = new Set(held.map((a) => a.date));
  const f = fold(text);
  if (monthDaysNamed(text).some((md) => held.some((a) => a.date.slice(5) === md))) return true;
  if (/\btoday\b/.test(f) && onFile.has(pacificDay(now))) return true;
  return /\btomorrow\b/.test(f) && onFile.has(pacificDay(new Date(now.getTime() + 24 * 3600 * 1000)));
}

/** The held visits on the days the text names (month-day, today, tomorrow). */
function askedAbout(text: string, held: readonly HeldAppointment[], now: Date): HeldAppointment[] {
  const f = fold(text);
  const days = new Set(monthDaysNamed(text));
  const today = pacificDay(now);
  const tomorrow = pacificDay(new Date(now.getTime() + 24 * 3600 * 1000));
  return held.filter((a) => days.has(a.date.slice(5)) || (/\btoday\b/.test(f) && a.date === today) ||
    (/\btomorrow\b/.test(f) && a.date === tomorrow));
}

/**
 * The agent said a held visit's date out loud: its month and day, or "today"
 * or "tomorrow" relative to `now` in Pacific time, in an AGENT line not cut
 * off. The transcript is read in code only; nothing from it is logged.
 */
export function agentReadAHeldAppointment(
  transcript: string | undefined,
  held: readonly HeldAppointment[],
  now: Date = new Date(),
): boolean {
  if (!transcript || !held.length) return false;
  const pacific = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(d);
  const today = pacific(now);
  const tomorrow = pacific(new Date(now.getTime() + 24 * 3600 * 1000));
  const lines = transcript.split('\n').filter((l) => /^AGENT:/.test(l) && !/\[(?:interrupted|cut by guardrail)/i.test(l));
  return held.some((a) => {
    const md = a.date.slice(5);
    return lines.some((line) => {
      if (monthDaysNamed(line).includes(md)) return true;
      const f = fold(line);
      // spoken dates: "December eighth"
      const month = MONTHS[Number(md.slice(0, 2)) - 1];
      const day = Number(md.slice(3));
      const ORD = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
        'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth',
        'nineteenth', 'twentieth', 'twenty[- ]first', 'twenty[- ]second', 'twenty[- ]third', 'twenty[- ]fourth',
        'twenty[- ]fifth', 'twenty[- ]sixth', 'twenty[- ]seventh', 'twenty[- ]eighth', 'twenty[- ]ninth', 'thirtieth',
        'thirty[- ]first'];
      if (new RegExp(`\\b${month}\\s+(?:the\\s+)?${ORD[day]}\\b`).test(f)) return true;
      if (a.date === today && /\b(?:appointment|visit|surgery|procedure|consult|follow[- ]?up|exam)\b[^.]{0,60}\btoday\b|\btoday\b[^.]{0,60}\b(?:appointment|visit|surgery|procedure|at\s+\w+\s*(?:a\.?m|p\.?m))/.test(f)) return true;
      if (a.date === tomorrow && /\b(?:appointment|visit|surgery|procedure|consult|follow[- ]?up|exam)\b[^.]{0,60}\btomorrow\b|\btomorrow\b[^.]{0,60}\b(?:appointment|visit|surgery|procedure|at\s+\w+\s*(?:a\.?m|p\.?m))/.test(f)) return true;
      return false;
    });
  });
}

/**
 * VA-79561: the agent could not take the request, gave the caller the
 * office's own number to call, and the caller said they would call it. Wayne
 * resolved that ticket "already handled on the call". Read from the last
 * turns only: an AGENT line handing over the office's number, then a CALLER
 * line saying they will call, with no new ask after it.
 */
export function callerWillCallTheOffice(transcript: string | undefined): boolean {
  if (!transcript) return false;
  const lines = transcript.split('\n').filter((l) => /^(?:AGENT|CALLER):/.test(l)).slice(-30);
  const handed = lines.findIndex((l) =>
    /^AGENT:/.test(l) && !/\[(?:interrupted|cut by guardrail)/i.test(l) &&
    /\b(?:office|clinic)(?:'s)?\s+(?:number|phone(?:\s+number)?)\s+is\b|\b(?:call|reach)\s+(?:them|the\s+(?:\w+\s+)?office)\s+directly\b/i.test(l));
  if (handed < 0) return false;
  const after = lines.slice(handed + 1);
  const willCall = after.some((l) =>
    /^CALLER:/.test(l) && /\b(?:i(?:'ll| will)|let me|i'm going to|gonna)\s+(?:give\s+(?:'?em|them)\s+a\s+call|call(?:\s+(?:them|that\s+office|the\s+office))?)\b/i.test(l));
  return willCall;
}

/**
 * THE FILING TOOLS' CHECK (optical, surgery, records). VA-95375: the agent
 * read the visit, the caller said yes, and the agent filed a confirmation
 * callback anyway. Declines to file, once per call, only when ALL hold:
 *   - not urgent (the caller's words carry no urgent symptom);
 *   - the request asks only about a held visit (`asksOnlyAboutHeldAppointment`);
 *   - a certain identity's schedule is on this call;
 *   - the request names the visit's date, and every date it names is on that
 *     schedule (the agent's own write-up of a visit it read out; a request
 *     with no date, or another date, files as before);
 *   - a request about a surgery has a surgery on that schedule
 *     (`heldVisitFitsTheAsk`).
 * A second filing call on the same call files: the agent was told to file
 * again if anything is left, and a request is never lost to this check. If
 * the call ends before the agent reads the visit out, the declined call is a
 * failed filing attempt with the request written down, so the teardown sweep
 * recovers it: it skips only when the agent said the date out loud AND the
 * reader says the caller was answered (sweepRunner, v313; Codex P2 on #580).
 * Returns undefined to file.
 */
export function heldAppointmentAnswered(
  callSid: string | undefined,
  description: string,
  urgent: boolean,
  now: Date = new Date(),
): ToolResult | undefined {
  if (urgent || !asksOnlyAboutHeldAppointment(description)) return undefined;
  const held = heldAppointmentsFor(callSid);
  if (!held.length || !namesAHeldDate(description, held, now) || !namedDatesAreHeld(description, held) ||
      !heldVisitFitsTheAsk(description, held, now) || !visitsTheAskCanMean(description, held, now).length) return undefined;
  if (callFactNoted(callSid, APPOINTMENT_ANSWERED_FACT)) return undefined;
  noteCallFact(callSid, APPOINTMENT_ANSWERED_FACT);
  console.info('[HELD APPOINTMENT] not filed: the caller asked about a visit on the schedule; the agent reads it instead');
  return {
    success: false,
    missingFields: [],
    ticketCreated: false,
    answered_on_the_call: true,
    // The visit(s) the request names, not just the first few (Codex P2 on #580).
    upcoming_appointments: askedAbout(description, visitsTheAskCanMean(description, held), now),
    message: 'No ticket needed: the caller asked about an appointment that is on the schedule.',
    fix:
      'Do not file and do not give a ticket number. Read the appointment to the caller if you have not (date, time, office), ' +
      'tell them they are all set, and ask if there is anything else. If they want it changed or cancelled, or ask something ' +
      'you cannot answer, call this tool again with that request and it will file.',
  } as ToolResult;
}

/**
 * A change or a document the practice must act on: a cancellation, a move, a
 * booking, a refill, records. The caller promising to call the office does not
 * make one of these done (VA-95022 shape: a cancellation the caller would
 * "call back" to finish still files).
 */
const ASKS_FOR_A_CHANGE =
  /\b(?:reschedul\w*|re-schedul\w*|cancel\w*|mov(?:e|ed|ing)|chang\w*|postpon\w*|book\w*|new\s+(?:appointment|patient)|refill\w*|prescri\w*|medicat\w*|records?|reports?|notes?|results?|letters?|documents?|paperwork|cop(?:y|ies)|send\w*|fax\w*|forms?|referr?\w*|authoriz\w*|bill\w*|pay\w*)\b/;
export function asksForAChange(text: string | undefined): boolean {
  return ASKS_FOR_A_CHANGE.test(fold(text ?? ''));
}
