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
 * as a whole. A confirm marks every appointment on that day.
 */
import { eyecareServiceTool } from './outreachAzulCancel';
import { pacificNow, spokenTimeOf } from './afterHoursRouting';

export type LiveAppointmentAction = 'cancel' | 'confirm';

export type LiveActionRefusal =
  | 'live_actions_off'
  | 'scheduling_not_configured'
  | 'caller_not_verified'
  | 'schedule_unavailable'
  | 'appointment_not_found'
  | 'appointment_ambiguous'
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
  | { ok: true; action: LiveAppointmentAction; already: boolean; isoDate: string; startTimes: string[]; count: number }
  | { ok: false; action: LiveAppointmentAction; reason: LiveActionRefusal };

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
}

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
       coalesce(f.is_kept, false) AS is_kept, f.event_name
  FROM public.si_appointment_facts f
 WHERE f.person_id = $1::uuid AND f.appointment_date >= $2::date
 ORDER BY f.appointment_date, f.begin_time NULLS LAST
 LIMIT 40`;

/** The person's appointments from today on, from the Console mirror. Throws when it cannot answer. */
export async function loadActionableAppointments(personId: string, todayIso: string): Promise<ActionableAppointment[]> {
  const { isConsoleScheduleConfigured } = await import('./consoleScheduleFacts');
  if (!isConsoleScheduleConfigured()) throw new Error('console not configured');
  const { getConsolePool } = await import('./patientVerification');
  const { rows } = await getConsolePool().query(FUTURE_FACTS_SQL, [personId, todayIso]);
  return rows.map((r: any) => ({
    appointmentId: String(r.appointment_id),
    personId: String(r.person_id),
    isoDate: String(r.appointment_date),
    begin: typeof r.begin_time === 'string' && /^\d{4}$/.test(r.begin_time) ? r.begin_time : null,
    cancelled: r.is_cancelled === true,
    rescheduled: r.is_rescheduled === true,
    kept: r.is_kept === true,
    eventName: typeof r.event_name === 'string' ? r.event_name : null,
  }));
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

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
 * WHICH APPOINTMENT. Pure. Live ones only (not cancelled, moved or kept).
 * A named day picks that day; no day picks the only day there is. A stated
 * time must be one of that day's (a.m./p.m. unstated matches either half).
 * A cancel needs the day to hold exactly one appointment.
 */
export function pickTheAppointments(
  action: LiveAppointmentAction,
  facts: readonly ActionableAppointment[],
  input: { day?: string; time?: string; now?: Date },
): { targets: ActionableAppointment[] } | { refusal: LiveActionRefusal } {
  const { isoDate: today, minutes: nowMinutes } = pacificNow(input.now);
  const live = facts.filter((f) => !f.cancelled && !f.rescheduled && !f.kept && f.isoDate >= today);
  if (live.length === 0) return { refusal: 'appointment_not_found' };
  const named = appointmentDayOf(input.day, today);
  if (input.day?.trim() && !named) return { refusal: 'appointment_ambiguous' };
  const days = [...new Set(live.map((f) => f.isoDate))];
  const day = named ?? (days.length === 1 ? days[0] : undefined);
  if (!day) return { refusal: 'appointment_ambiguous' };
  const onDay = live.filter((f) => f.isoDate === day);
  if (onDay.length === 0) return { refusal: 'appointment_not_found' };
  const said = spokenTimeOf(input.time);
  if (said) {
    const match = onDay.filter((f) => f.begin && (
      said.meridiemStated ? minutesOf(f.begin) === said.minutes : minutesOf(f.begin) % 720 === said.minutes % 720
    ));
    if (match.length === 0) return { refusal: 'appointment_not_found' };
  }
  if (action === 'cancel' && onDay.length > 1) return { refusal: 'several_on_that_day' };
  // Today's appointment whose time has already gone is not one we can act on.
  if (day === today && onDay.every((f) => f.begin && minutesOf(f.begin) < nowMinutes)) {
    return { refusal: 'appointment_passed' };
  }
  return { targets: onDay };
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
  const refuse = (reason: LiveActionRefusal): LiveActionResult => {
    console.info(`[AFTER-HOURS LIVE] ${action} not done: ${reason}`);
    return { ok: false, action, reason };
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
  if ('refusal' in picked) return refuse(picked.refusal);
  const { targets } = picked;
  if (targets.some((t) => isProcedureVisit(t.eventName))) return refuse('procedure_appointment');

  // Read each back: still this person's, still that day, not a block.
  let alreadyAll = true;
  const open: ActionableAppointment[] = [];
  for (const t of targets) {
    const d = await eyecareServiceTool('get_appointment_details', { appointmentId: t.appointmentId }, env, fetchImpl, deadlineAt);
    if (d === 'timeout') return refuse('service_timeout');
    if (d === 'failed' || d.notFound === true || typeof d.personId !== 'string') return refuse('appointment_not_found');
    if (d.isPseudoPatient === true) return refuse('schedule_block');
    if (d.personId.toLowerCase() !== input.personId.toLowerCase()) return refuse('person_mismatch');
    if (String(d.appointmentDate ?? '').slice(0, 10) !== t.isoDate) return refuse('appointment_not_found');
    if (d.isCancelled === true) {
      if (action === 'confirm') return refuse('appointment_already_cancelled');
      continue;
    }
    alreadyAll = false;
    open.push(t);
  }

  if (action === 'cancel' && open.length > 0) {
    const reasonName = (env[CANCEL_REASON_ENV] ?? '').trim() || DEFAULT_CANCEL_REASON;
    const list = await eyecareServiceTool('list_cancel_reasons', {}, env, fetchImpl, deadlineAt);
    if (list === 'timeout') return refuse('service_timeout');
    const reasons = list === 'failed' || !Array.isArray(list.reasons) ? [] : (list.reasons as Array<{ id?: unknown; name?: unknown }>);
    const reason = reasons.find((r) => String(r.name ?? '').trim().toLowerCase() === reasonName.toLowerCase());
    if (!reason || typeof reason.id !== 'string') return refuse('cancel_reason_not_found');
    for (const t of open) {
      const res = await eyecareServiceTool(
        'cancel_appointment',
        { appointmentId: t.appointmentId, cancelReasonId: reason.id, comment: 'Patient called the after-hours line to cancel (AI voice agent).' },
        env, fetchImpl, deadlineAt,
      );
      if (res === 'timeout') return refuse('service_timeout');
      if (res === 'failed' || !(res.cancelled === true || res.alreadyCancelled === true)) return refuse('service_failed');
    }
  }
  if (action === 'confirm') {
    alreadyAll = true;
    for (const t of open) {
      const res = await eyecareServiceTool('confirm_appointment', { appointmentId: t.appointmentId, confirmed: true }, env, fetchImpl, deadlineAt);
      if (res === 'timeout') return refuse('service_timeout');
      if (res === 'failed' || res.confirmed !== true) return refuse('service_failed');
      if (res.alreadyConfirmed !== true) alreadyAll = false;
    }
  }
  console.info(`[AFTER-HOURS LIVE] ${action} done (${targets.length} appointment(s))`);
  return {
    ok: true,
    action,
    already: alreadyAll,
    isoDate: targets[0].isoDate,
    startTimes: targets.map((t) => (t.begin ? spoken(t.begin) : '')).filter(Boolean),
    count: targets.length,
  };
}

// ── what this call did, for create_ticket and the teardown floor ───────────

const done = new Map<string, Map<LiveAppointmentAction, 'done' | 'not_done'>>();
const CAP = 5000;

export function recordLiveAction(callKey: string | undefined, action: LiveAppointmentAction, outcome: 'done' | 'not_done'): void {
  if (!callKey) return;
  if (done.size >= CAP && !done.has(callKey)) done.clear();
  const m = done.get(callKey) ?? new Map();
  // A success stays a success: a later failed retry does not undo the write.
  if (m.get(action) !== 'done') m.set(action, outcome);
  done.set(callKey, m);
}

export function liveActionFor(callKey: string | undefined, action: LiveAppointmentAction): 'done' | 'not_done' | undefined {
  return callKey ? done.get(callKey)?.get(action) : undefined;
}

export function forgetLiveActions(callKey: string): void {
  done.delete(callKey);
}
