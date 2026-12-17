/**
 * THE DAY-BEFORE ON-CALL NOTICE (v282).
 *
 * Operator, 2026-11-30: "I also want to add some automation that texts the
 * provider the day before they go on call and gives them the number we will
 * be calling from and the text number so they have them saved as "On Call
 * Service" to their contacts, and my number as well in case they need
 * anything from me. We can do this by email and text as well."
 *
 * Once a day, at or after ON_CALL_NOTICE_SEND_HOUR_PT (default 10) Pacific,
 * every provider whose shift starts on the NEXT Pacific date gets one text and
 * one email: when the shift starts, the number the rotation calls and texts
 * from (the rotation's own caller ID, `callerIdFrom` in config.ts, so the
 * notice can never name a number the rotation does not use), to save it as
 * "On Call Service", and Wayne's number. The email carries a vCard.
 *
 * HOW IT WORKS (v333). The email has a "How it works" section and the text one
 * how-to sentence, so the provider knows how to operate the on-call system
 * before the first page: the text comes first, then the call; any key takes
 * the patient; a hang-up without a key is a decline. Item 3 follows the "Call
 * patient" button: offered when patientCallerId(env) (ON_CALL_PATIENT_CALLER_ID,
 * read at boot) names a number, otherwise the "Taken? Tap" link. The text is
 * GSM-7 (toGsm7) and at most 4 segments: AT&T rejects long texts (30019).
 *
 *   ON_CALL_NOTICE_MODE          off (default) | test | live. Independent of
 *                                ON_CALL_ROTATION_MODE, so a notice can be
 *                                tested before the rotation goes live.
 *     test: every text goes to the first ON_CALL_TEST_PHONES number and every
 *           email to ON_CALL_NOTICE_TEST_EMAIL; the words still name the real
 *           provider and shift, marked [TEST].
 *     live: the provider's own phone and email.
 *   ON_CALL_NOTICE_SEND_HOUR_PT  0..23, default 10.
 *   ON_CALL_NOTICE_TEST_EMAIL    default wfabian@azulvision.com.
 *   ON_CALL_NOTICE_CONTACT_NAME  default "Wayne Fabian".
 *   ON_CALL_NOTICE_CONTACT_PHONE default +18455317471.
 *
 * Any lever that cannot be honoured turns notices OFF and says why, the
 * readOnCallConfig rule.
 *
 * WHO. Every handoff on that date, read with the rotation's own rules: the
 * week's start, and every override's start and end (a cover from 5 to 7 PM
 * hands the night back to the scheduled provider at 7 PM, and that provider
 * is notified of 7 PM). See shiftsStartingOn.
 *
 * AT MOST ONCE PER CHANNEL. The key is `<providerId>:<Pacific date of the
 * shift start>:<mode>` (one notice per provider per day), and each channel is its own audit entity, `<key>:sms` and
 * `<key>:email`. CLAIM BEFORE SEND: under pg_advisory_xact_lock on the key, a
 * short transaction reads each channel's rows in on_call_audit_log and writes
 * and COMMITs a `notice.claimed` row for each channel it will send; only then
 * are the text and email sent, with no transaction open; each outcome
 * (`notice.sent` / `notice.failed`) is written afterwards in its own short
 * transaction. A channel with a `notice.sent` row is not sent again. A claim
 * with no outcome (a send in flight, or a process that stopped mid-send, or an
 * outcome write that failed) is `uncertain` and is never resent by the daily
 * job: a doctor getting a text twice is worse than once, so the admin page's
 * "send now" with resend decides. A failed channel is retried on its own by
 * the daily job, at most MAX_FAILED_TRIES times; the channel that went out is
 * not repeated. A channel with no usable destination is `notice.skipped` once.
 * Without on_call_audit_log nothing is sent: the once-only promise needs it.
 *
 * Nothing here carries patient data: the notice is about a shift.
 */
import { e164, callerIdFrom } from "./config";
import { toGsm7 } from "./onCallText";
import { patientCallerId } from "./patientCallback";
import {
  activeOverride,
  addDays,
  DAYTIME_STARTS_AT_MINUTE,
  onCallAt,
  onCallWindow,
  pacificMinute,
  WEEK_STARTS_AT_MINUTE,
  type OnCallProvider,
  type RotationData,
} from "./rotation";
import { PACIFIC_TIME_ZONE } from "../outbound/callingWindow";

type Env = Record<string, string | undefined>;

// ── Config ──────────────────────────────────────────────────────────────────

export type NoticeMode = "off" | "test" | "live";

export const DEFAULT_SEND_HOUR_PT = 10;
export const DEFAULT_TEST_EMAIL = "wfabian@azulvision.com";
export const DEFAULT_CONTACT_NAME = "Wayne Fabian";
export const DEFAULT_CONTACT_PHONE = "+18455317471";
/** How often the daily job looks; the hour gate decides whether it sends. */
export const NOTICE_TICK_MS = 15 * 60_000;
/** The daily job stops retrying a channel after this many recorded failures. */
export const MAX_FAILED_TRIES = 3;
export const NOTICE_ENTITY_TYPE = "shift_notice";
export const NOTICE_SYSTEM_ACTOR = "system (on-call notice)";
export const VCARD_FILENAME = "On-Call-Service.vcf";
export const CONTACT_LABEL = "On Call Service";

export interface NoticeConfig {
  mode: NoticeMode;
  /** E.164: the number the rotation calls from. Empty when off. */
  callNumber: string;
  /** E.164: the number the rotation texts from. The rotation uses one number, so this equals callNumber. */
  textNumber: string;
  /** Test mode only. */
  testPhone?: string;
  testEmail?: string;
  sendHourPt: number;
  contactName: string;
  /** E.164. */
  contactPhone: string;
  /** Levers read with a default because what was set could not be used. */
  warnings: string[];
  disabledBecause?: string;
  /** The on-call texts offer "Call patient" (patientCallerId names a number); always set by readNoticeConfig. */
  callPatient?: boolean;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function readNoticeConfig(env: Env = process.env): NoticeConfig {
  const warnings: string[] = [];
  const rawHour = (env.ON_CALL_NOTICE_SEND_HOUR_PT ?? "").trim();
  let sendHourPt = DEFAULT_SEND_HOUR_PT;
  if (rawHour) {
    if (/^\d{1,2}$/.test(rawHour) && Number(rawHour) <= 23) sendHourPt = Number(rawHour);
    else warnings.push(`ON_CALL_NOTICE_SEND_HOUR_PT="${rawHour}" is not an hour 0-23; using ${DEFAULT_SEND_HOUR_PT}`);
  }
  const contactName = (env.ON_CALL_NOTICE_CONTACT_NAME ?? "").trim() || DEFAULT_CONTACT_NAME;
  const rawContact = (env.ON_CALL_NOTICE_CONTACT_PHONE ?? "").trim();
  let contactPhone = DEFAULT_CONTACT_PHONE;
  if (rawContact) {
    const p = e164(rawContact);
    if (p) contactPhone = p;
    else warnings.push(`ON_CALL_NOTICE_CONTACT_PHONE is not a phone number; using the default`);
  }
  const callPatient = Boolean(patientCallerId(env));
  const base = { sendHourPt, contactName, contactPhone, warnings, callPatient };
  const off = (disabledBecause?: string): NoticeConfig => ({
    mode: "off",
    callNumber: "",
    textNumber: "",
    ...base,
    ...(disabledBecause ? { disabledBecause } : {}),
  });

  const asked = (env.ON_CALL_NOTICE_MODE ?? "").trim().toLowerCase();
  if (asked !== "test" && asked !== "live") {
    return asked === "" || asked === "off" ? off() : off(`ON_CALL_NOTICE_MODE="${asked}" is not off, test or live`);
  }
  const caller = callerIdFrom(env);
  if (!caller.ok) return off(caller.why);
  const callNumber = caller.callerId;
  const numbers = { callNumber, textNumber: callNumber };
  if (asked === "live") return { mode: "live", ...numbers, ...base };

  const first = (env.ON_CALL_TEST_PHONES ?? "").split(",").map((s) => s.trim()).filter(Boolean)[0];
  if (!first) return off("test mode needs ON_CALL_TEST_PHONES");
  const testPhone = e164(first);
  if (!testPhone) return off("the first ON_CALL_TEST_PHONES number is not a phone number");
  if (testPhone === callNumber) return off("the first ON_CALL_TEST_PHONES number is the rotation's own caller ID");
  const testEmail = (env.ON_CALL_NOTICE_TEST_EMAIL ?? "").trim() || DEFAULT_TEST_EMAIL;
  if (!EMAIL.test(testEmail)) return off("ON_CALL_NOTICE_TEST_EMAIL is not an email address");
  return { mode: "test", ...numbers, testPhone, testEmail, ...base };
}

/** For /voice/health and the admin page: what is running, never a whole number. */
export function noticeHealth(config: NoticeConfig): {
  mode: NoticeMode;
  sendHourPt: number;
  callNumberLast4: string | null;
  warnings: string[];
  disabledBecause?: string;
} {
  return {
    mode: config.mode,
    sendHourPt: config.sendHourPt,
    callNumberLast4: config.callNumber ? config.callNumber.slice(-4) : null,
    warnings: config.warnings,
    ...(config.disabledBecause ? { disabledBecause: config.disabledBecause } : {}),
  };
}

// ── Pacific time ────────────────────────────────────────────────────────────

/**
 * A Pacific wall time to the instant. A time that does not exist or happens
 * twice reads at the standard offset, as the admin page's pacificWallToDate
 * reads it (a shift starts at 5 PM, which is never either).
 */
export function pacificWallInstant(date: string, minute: number): Date {
  const [y, m, d] = date.split("-").map((n) => parseInt(n, 10));
  const wanted = Date.UTC(y, m - 1, d, Math.floor(minute / 60), minute % 60);
  for (const offsetHours of [8, 7]) {
    const t = new Date(wanted + offsetHours * 3_600_000);
    const p = pacificMinute(t);
    if (p.date === date && p.minute === minute) return t;
  }
  return new Date(wanted + 8 * 3_600_000);
}

/** "Tue Dec 1, 5:00 PM PT". */
export function formatShiftStart(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_TIME_ZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("month")} ${get("day")}, ${get("hour")}:${get("minute")} ${get("dayPeriod").toUpperCase()} PT`;
}

/** "+18455317471" -> "(845) 531-7471"; anything else as given. */
export function formatUsPhone(phone: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : phone;
}

// ── Who starts tomorrow ─────────────────────────────────────────────────────

export interface ShiftStart {
  provider: OnCallProvider;
  startsAt: Date;
  source: "schedule" | "override";
  /** The week, for a shift that is a week's start. */
  weekStartsOn?: string;
  overrideId?: number;
}

export interface ShiftSelection {
  shifts: ShiftStart[];
  /** Shifts nobody is notified of, and why. Names only. */
  skipped: Array<{ providerId: number | null; name: string | null; reason: string }>;
}

/**
 * The first on-call moment at or after `at`. Weekday daytime (Mon-Fri
 * 08:00-16:59 Pacific, not a closed holiday) is not on call (rotation.ts rule
 * 2), and it is one block inside one Pacific date, so a moment inside it moves
 * to 17:00 the same date: that is when the provider holding it is first rung.
 */
export function firstOnCallMomentFrom(at: Date): Date {
  if (onCallWindow(at).onCall) return at;
  return pacificWallInstant(pacificMinute(at).date, WEEK_STARTS_AT_MINUTE);
}

/** The last on-call instant before `at` (just before 08:00 when the preceding instant is weekday daytime). */
export function lastOnCallMomentBefore(at: Date): Date {
  const prev = new Date(at.getTime() - 1);
  if (onCallWindow(prev).onCall) return prev;
  return new Date(pacificWallInstant(pacificMinute(prev).date, DAYTIME_STARTS_AT_MINUTE).getTime() - 1);
}

/**
 * Every shift that starts on Pacific date `date`, read with the rotation's own
 * rules (`onCallAt`: a cover beats the schedule, the latest-starting cover
 * wins, a cover whose provider is inactive or gone falls back to the week's).
 *
 * The moments a holder can change on that date are: the week's start
 * (Tuesday 5:00 PM, when the schedule has that week), and every override's
 * start AND end that falls on it. A cover from 5 to 7 PM hands the night back
 * to the scheduled provider at 7 PM, and that provider is notified of 7 PM.
 * Each moment is moved to the first on-call moment at or after it (a cover
 * ending at 10 AM on a weekday hands over at 5 PM, when the provider is first
 * rung). At each moment the holder is notified when it is the week's start,
 * or when the holder differs from the holder at the last on-call instant
 * before it (a handoff). One notice per provider per day, at the earliest of
 * their starts. An inactive or missing provider is not notified and is listed
 * in `skipped`.
 */
export function shiftsStartingOn(date: string, data: RotationData): ShiftSelection {
  const found: ShiftStart[] = [];
  const skipped: ShiftSelection["skipped"] = [];
  const skippedSeen = new Set<string>();
  const skip = (providerId: number | null, reason: string) => {
    const k = `${providerId}:${reason}`;
    if (skippedSeen.has(k)) return;
    skippedSeen.add(k);
    const p = providerId === null ? null : (data.providers.find((x) => x.id === providerId) ?? null);
    skipped.push({ providerId, name: p?.fullName ?? null, reason });
  };

  const moments = new Map<number, { at: Date; weekStart: boolean }>();
  const add = (at: Date, weekStart: boolean) => {
    const have = moments.get(at.getTime());
    moments.set(at.getTime(), { at, weekStart: weekStart || Boolean(have?.weekStart) });
  };
  if (data.schedule.has(date)) add(pacificWallInstant(date, WEEK_STARTS_AT_MINUTE), true);
  for (const o of data.overrides) {
    for (const edge of [o.startsAt, o.endsAt]) {
      if (pacificMinute(edge).date === date) add(firstOnCallMomentFrom(edge), false);
    }
  }

  for (const { at, weekStart } of [...moments.values()].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const ans = onCallAt(at, data);
    if (ans.note === "override_provider_inactive" || ans.note === "override_provider_missing") {
      skip(activeOverride(at, data.overrides)?.providerId ?? null, ans.note);
    }
    if (!ans.provider) {
      if (ans.note !== "override_provider_inactive" && ans.note !== "override_provider_missing") {
        skip(data.schedule.get(ans.weekStartsOn) ?? null, ans.note ?? "nobody_on_call");
      }
      continue;
    }
    const prevAns = onCallAt(lastOnCallMomentBefore(at), data);
    const before = prevAns.provider;
    if (!weekStart && before?.id === ans.provider.id) continue;
    // A cover that began earlier and runs on through the week's start is one
    // uninterrupted shift: no second notice at Tuesday 5 PM, whichever cover
    // row (one, or overlapping ones for the same provider) holds each side.
    // The week's own notice is for a scheduled holder (review of #539,
    // rounds 4 and 5).
    if (weekStart && ans.source === "override" && prevAns.source === "override" && before?.id === ans.provider.id) continue;
    const override = ans.source === "override" ? activeOverride(at, data.overrides) : null;
    found.push({
      provider: ans.provider,
      startsAt: at,
      source: ans.source === "override" ? "override" : "schedule",
      ...(weekStart ? { weekStartsOn: date } : {}),
      ...(override ? { overrideId: override.id } : {}),
    });
  }

  const earliest = new Map<number, ShiftStart>();
  for (const s of found) {
    const have = earliest.get(s.provider.id);
    if (!have || s.startsAt < have.startsAt) earliest.set(s.provider.id, s);
  }
  return { shifts: [...earliest.values()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()), skipped };
}

/** How far ahead the admin page's given shift start is checked against the rotation. */
export const ADMIN_START_LOOKAHEAD_DAYS = 60;

/**
 * Every shift start the provider has after `now`, within `days` Pacific days,
 * earliest first: the same `shiftsStartingOn` the daily job reads, on every
 * date a holder can change (a week start, or an override's start or end).
 */
export function shiftStartsFor(providerId: number, data: RotationData, now: Date, days: number): ShiftStart[] {
  const today = pacificMinute(now).date;
  const horizon = addDays(today, days);
  const dates = new Set<string>();
  for (const week of data.schedule.keys()) dates.add(week);
  for (const o of data.overrides) {
    dates.add(pacificMinute(o.startsAt).date);
    dates.add(pacificMinute(o.endsAt).date);
  }
  const out: ShiftStart[] = [];
  for (const date of dates) {
    if (date < today || date > horizon) continue;
    for (const s of shiftsStartingOn(date, data).shifts) {
      if (s.provider.id === providerId && s.startsAt > now) out.push(s);
    }
  }
  return out.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/**
 * The provider's next shift start after `now`, for the admin page's "send
 * now", looking a year ahead. Null when they have none.
 */
/** How far ahead a blank admin start (their next shift) looks. */
export const NEXT_SHIFT_LOOKAHEAD_DAYS = 366;

export function nextShiftStartFor(providerId: number, data: RotationData, now: Date): ShiftStart | null {
  return shiftStartsFor(providerId, data, now, NEXT_SHIFT_LOOKAHEAD_DAYS)[0] ?? null;
}

// ── The words ───────────────────────────────────────────────────────────────

export interface NoticeContent {
  providerName: string;
  startsAt: Date;
  callNumber: string;
  textNumber: string;
  contactName: string;
  contactPhone: string;
  test: boolean;
  /** The on-call texts carry "Call patient" rather than "Taken? Tap". */
  callPatient?: boolean;
}

/** "Dr. Name": the name as on file, with "Dr." in front when it has none. */
export function greetingName(fullName: string): string {
  const n = fullName.trim().replace(/\s+/g, " ");
  return /^dr\.?\s/i.test(n) ? n : `Dr. ${n}`;
}

function numbersSentence(c: Pick<NoticeContent, "callNumber" | "textNumber">): string {
  return c.callNumber === c.textNumber
    ? `Calls and texts from the on-call service will come from ${formatUsPhone(c.callNumber)}.`
    : `Calls from the on-call service will come from ${formatUsPhone(c.callNumber)} and texts from ${formatUsPhone(c.textNumber)}.`;
}

export const SMS_HOW_IT_WORKS = "How it works: we text the patient details, then call you. Press any key on our call to take the patient.";

/** GSM-7 throughout (a name with an accent or a curly apostrophe would make it UCS-2); the [TEST] tag is added after, as toGsm7 would turn its brackets into parentheses. */
export function noticeSms(c: NoticeContent): string {
  const save = c.callNumber === c.textNumber ? "Please save it" : "Please save both";
  const body = toGsm7(
    `Azul Vision On-Call: Hi ${greetingName(c.providerName)}, you're on call starting ${formatShiftStart(c.startsAt)}. ` +
      `${numbersSentence(c)} ${save} as a contact named "${CONTACT_LABEL}". ` +
      `${SMS_HOW_IT_WORKS} ` +
      `Need anything? ${c.contactName}: ${formatUsPhone(c.contactPhone)}.`,
  );
  return `${c.test ? "[TEST] " : ""}${body}`;
}

/** The email's "How it works" items; only item 3 depends on "Call patient". */
export function howItWorksItems(callPatient: boolean): string[] {
  return [
    `When a patient needs you, "${CONTACT_LABEL}" texts you first with the ticket number, the callback number and the patient's details. Then the service calls you from the same number.`,
    "On the call, press any key to take the patient (any key counts, including # and *). If you pick up and do not press a key, it counts as declined and the next provider is paged.",
    callPatient
      ? 'Texts after the first one (a reminder, or when a patient is passed on to you) carry a "Call patient" link. Tap it and the service calls the patient from the clinic number. When the patient answers, the service calls you; press any key to join. Your own number is never shown to the patient. Tapping the link also takes the patient and stops further paging, so you do not need to press a key on the call too.'
      : 'Texts after the first one carry a "Taken? Tap" link. If you call the patient back yourself, tap it so nobody else is paged.',
    "If you take a live transfer and the patient hangs up first, stay on the line. After the tone, say anything staff need to do for the patient (up to 2 minutes). It is added to the ticket. If there is nothing to add, just hang up.",
    'If the caller speaks Spanish, the text says "Caller speaks SPANISH".',
    "If a text does not reach you, we send a short backup text with the ticket number and callback number. If no text reaches you, the call says so and reads you the callback number after you press a key.",
  ].map((item, i) => `${i + 1}. ${item}`);
}

/** vCard 3.0, CRLF line ends, for the On Call Service contact. */
export function onCallServiceVCard(c: Pick<NoticeContent, "callNumber" | "textNumber">): string {
  const tels =
    c.callNumber === c.textNumber
      ? [`TEL;TYPE=CELL,VOICE,TEXT:${c.callNumber}`]
      : [`TEL;TYPE=VOICE:${c.callNumber}`, `TEL;TYPE=CELL,TEXT:${c.textNumber}`];
  return [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${CONTACT_LABEL}`,
    `N:;${CONTACT_LABEL};;;`,
    "ORG:Azul Vision",
    ...tels,
    "NOTE:Azul Vision after-hours on-call service. Urgent calls and texts for the on-call provider come from this number.",
    "END:VCARD",
    "",
  ].join("\r\n");
}

export interface NoticeEmail {
  subject: string;
  text: string;
  html: string;
  attachments: Array<{ filename: string; content: string; contentType: string }>;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

const HOW_IT_WORKS_HEADING = "How it works";

export function noticeEmail(c: NoticeContent): NoticeEmail {
  const when = formatShiftStart(c.startsAt);
  const tag = c.test ? "[TEST] " : "";
  const subject = `${tag}You're on call starting ${when}: save "${CONTACT_LABEL}"`;
  const lines = [
    ...(c.test ? ["[TEST] This is a test of the day-before on-call notice. It went to the test address, not the provider.", ""] : []),
    `Hi ${greetingName(c.providerName)},`,
    "",
    `You're on call for Azul Vision's after-hours line starting ${when}.`,
    "",
    numbersSentence(c),
    `Please save ${c.callNumber === c.textNumber ? "it" : "both"} as a contact named "${CONTACT_LABEL}" so you recognise the on-call service when it calls or texts. The attached card (${VCARD_FILENAME}) adds it in one tap.`,
    "",
    HOW_IT_WORKS_HEADING,
    ...howItWorksItems(c.callPatient === true),
    "",
    `Need anything? ${c.contactName}: ${formatUsPhone(c.contactPhone)}.`,
    "",
    "Azul Vision",
  ];
  const html =
    `<div style="font-family: Arial, sans-serif; font-size: 15px; line-height: 1.5;">` +
    lines
      .map((l) =>
        !l ? "<br>" : l === HOW_IT_WORKS_HEADING ? `<p style="margin: 0 0 4px;"><b>${escapeHtml(l)}</b></p>` : `<p style="margin: 0 0 4px;">${escapeHtml(l)}</p>`,
      )
      .join("") +
    `</div>`;
  return {
    subject,
    text: lines.join("\n"),
    html,
    attachments: [{ filename: VCARD_FILENAME, content: onCallServiceVCard(c), contentType: "text/vcard; charset=utf-8" }],
  };
}

// ── Sending, once ───────────────────────────────────────────────────────────

export type NoticeAction = "notice.claimed" | "notice.sent" | "notice.failed" | "notice.skipped" | "notice.uncertain";
export type NoticeChannel = "sms" | "email";

export interface NoticeAuditRow {
  actorUserId: string | null;
  actorEmail: string;
  action: NoticeAction;
  entityId: string;
  after: Record<string, unknown>;
  reason: string;
}

/** How many rows of each action one channel key has. */
export interface ChannelHistory {
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
  /** Seconds since the latest claim, by the database clock. */
  lastClaimAgeSec?: number;
}

/**
 * A claim younger than this with no sent/failed outcome may be a send still
 * in flight; even the admin's Resend waits it out, so a Resend pressed while
 * the daily job (or another admin) is sending cannot deliver the same channel
 * twice (review of #539, round 15). Longer than the slowest sender can still
 * be waiting: nodemailer's default socket timeout is 10 minutes (round 16).
 */
export const ACTIVE_CLAIM_SECONDS = 12 * 60;

export interface NoticeTx {
  history(channelKey: string): Promise<ChannelHistory>;
  record(row: NoticeAuditRow): Promise<void>;
}

export interface NoticeStore {
  /** on_call_audit_log is on the Hub. */
  auditAvailable(): Promise<boolean>;
  loadRotation(): Promise<RotationData>;
  /** Runs `fn` in one short transaction holding the key's advisory lock; COMMIT when it returns. */
  withKeyLock<T>(key: string, fn: (tx: NoticeTx) => Promise<T>): Promise<T>;
  /** Writes one row in its own short transaction (an outcome, after the send). */
  record(row: NoticeAuditRow): Promise<void>;
}

export interface NoticeSenders {
  sendSms(input: { to: string; from: string; body: string }): Promise<{ sid: string }>;
  sendEmail(input: NoticeEmail & { to: string }): Promise<{ messageId: string }>;
}

/**
 * `<providerId>:<Pacific date of the shift start>:<mode>`. Keyed by the date,
 * not the instant, so "one notice per provider per day" holds across ticks,
 * workers and same-day schedule edits under the same lock and the same
 * per-channel history: a start moved within that date is not a new notice
 * (the admin's Resend sends the new time on purpose). The exact start is in
 * each row's `after.shiftStartsAt` (review of #539, rounds 6 and 7).
 */
export function noticeKey(providerId: number, startsAt: Date, mode: NoticeMode): string {
  return `${providerId}:${pacificMinute(startsAt).date}:${mode}`;
}

/** The audit entity_id of one channel of one notice: `<key>:sms` or `<key>:email`. */
export function channelKey(key: string, channel: NoticeChannel): string {
  return `${key}:${channel}`;
}

export function maskPhone(phone: string): string {
  return phone.length >= 4 ? `…${phone.slice(-4)}` : "…";
}

export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  return at > 0 ? `${email[0]}***${email.slice(at)}` : "***";
}

export interface ChannelResult {
  /**
   * sent / failed: this call sent, or tried and failed. skipped: no usable
   * destination. already_sent: a notice.sent row exists. uncertain: a send was
   * claimed and has no recorded outcome (in flight, or the process stopped
   * mid-send): never resent automatically. gave_up: MAX_FAILED_TRIES failures.
   */
  status: "sent" | "failed" | "skipped" | "already_sent" | "uncertain" | "gave_up";
  /** Masked, or "test …1234". */
  to?: string;
  sid?: string;
  messageId?: string;
  error?: string;
}

export interface NoticeResult {
  status: "sent" | "failed" | "skipped" | "already_sent" | "uncertain" | "gave_up" | "off" | "no_audit_table";
  key: string | null;
  sms?: ChannelResult;
  email?: ChannelResult;
  reason: string;
}

export interface SendNoticeOptions {
  config: NoticeConfig;
  store: NoticeStore;
  senders: NoticeSenders;
  trigger: "daily" | "admin";
  /** The admin who pressed "send now"; the system actor otherwise. */
  actor?: { userId: string | null; email: string | null };
  /** Admin only: send each channel even when it was already sent, or claimed with no outcome. */
  resend?: boolean;
  /** The admin's reason, kept on the row. */
  adminReason?: string;
  log?: (line: string) => void;
}

/**
 * A sender's error, safe to store and show: an SMTP rejection can quote the
 * address and a Twilio validation error the number, so every email address
 * and phone-like digit run is replaced before it reaches the audit row, the
 * log or the admin response (review of #539, round 2).
 */
export function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m
    .replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g, "[email]")
    // A phone-like run: 7 or more digits, with the usual separators.
    .replace(/\+?\(?\d[\d\s().-]{5,}\d/g, (run) => (run.replace(/\D/g, "").length >= 7 ? "[number]" : run))
    .slice(0, 200);
}

/**
 * True when a sender's error proves nothing went out, so the channel may be
 * retried: Twilio's REST refusal (an HTTP 4xx `status`), an SMTP reply code
 * (`responseCode` 4xx/5xx: the server refused it), an auth, envelope,
 * connection-refused or DNS failure, a sender client that could not start
 * (ESETUP), or our own missing-configuration error.
 * Anything else (a timeout, a reset socket, a 5xx from Twilio, an unknown
 * throw) may have been accepted with the reply lost, and is recorded as
 * uncertain: not retried automatically, admin Resend only (review of #539,
 * round 2).
 */
export function definiteSendFailure(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const x = e as { status?: unknown; responseCode?: unknown; code?: unknown; message?: unknown };
  if (typeof x.status === "number" && x.status >= 400 && x.status < 500) return true;
  if (typeof x.responseCode === "number" && x.responseCode >= 400) return true;
  if (typeof x.code === "string" && ["EAUTH", "EENVELOPE", "ECONNREFUSED", "EDNS", "ENOTFOUND", "ESETUP"].includes(x.code)) return true;
  if (typeof x.message === "string" && /environment variable is not set/.test(x.message)) return true;
  // Nodemailer names the SMTP stage that failed. A named stage before DATA
  // (greeting, TLS, login, sender or recipient) means the server never
  // received the message. "CONN" is also used for a socket timeout at any
  // point, including while awaiting the reply after DATA, so it is definite
  // only for nodemailer's two pre-connection messages; every other CONN
  // error stays uncertain (review of #539, rounds 8 and 9).
  const stage = typeof (e as { command?: unknown }).command === "string" ? ((e as { command: string }).command).trim() : "";
  if (/^(EHLO|HELO|LHLO|STARTTLS|AUTH|MAIL FROM|RCPT TO)\b/i.test(stage)) return true;
  if (/^CONN$/i.test(stage) && typeof x.message === "string" && /^(Connection timeout|Greeting never received)/.test(x.message)) return true;
  return false;
}

/** Sends one shift's notice at most once per channel; see the module comment. */
export async function sendShiftNotice(shift: ShiftStart, o: SendNoticeOptions): Promise<NoticeResult> {
  const log = o.log ?? ((line: string) => console.log(line));
  const cfg = o.config;
  if (cfg.mode === "off") {
    return { status: "off", key: null, reason: `notices are off${cfg.disabledBecause ? `: ${cfg.disabledBecause}` : ""}` };
  }
  if (!(await o.store.auditAvailable())) {
    const reason = "on_call_audit_log is not on the Hub (migrations/add_on_call_admin.sql); a notice is sent only where it can be recorded once";
    log(`[ON-CALL NOTICE] not sent: ${reason}`);
    return { status: "no_audit_table", key: null, reason };
  }
  const test = cfg.mode === "test";
  const resend = o.trigger === "admin" && o.resend === true;
  const key = noticeKey(shift.provider.id, shift.startsAt, cfg.mode);
  const when = formatShiftStart(shift.startsAt);
  const who = shift.provider.fullName;

  const content: NoticeContent = {
    providerName: who,
    startsAt: shift.startsAt,
    callNumber: cfg.callNumber,
    textNumber: cfg.textNumber,
    contactName: cfg.contactName,
    contactPhone: cfg.contactPhone,
    test,
    callPatient: cfg.callPatient === true,
  };

  // Where each channel goes, decided before anything is locked or sent.
  interface Plan {
    channel: NoticeChannel;
    dest: string | null;
    to?: string;
    skipReason?: string;
  }
  const smsTo = test ? cfg.testPhone! : e164(shift.provider.phone);
  const providerEmail = (shift.provider.email ?? "").trim();
  const emailTo = test ? cfg.testEmail! : EMAIL.test(providerEmail) ? providerEmail : null;
  const plans: Plan[] = [
    !smsTo
      ? { channel: "sms", dest: null, skipReason: "no phone number on file" }
      : smsTo === cfg.textNumber
        ? { channel: "sms", dest: null, skipReason: "the phone on file is the on-call service's own number" }
        : { channel: "sms", dest: smsTo, to: test ? `test ${maskPhone(smsTo)}` : maskPhone(smsTo) },
    !emailTo
      ? { channel: "email", dest: null, skipReason: providerEmail ? "the email on file is not an email address" : "no email on file" }
      : { channel: "email", dest: emailTo, to: test ? `test ${maskEmail(emailTo)}` : maskEmail(emailTo) },
  ];

  const actorUserId = o.trigger === "admin" ? (o.actor?.userId ?? null) : null;
  const actorEmail = o.trigger === "admin" ? (o.actor?.email ?? "admin (on-call page)") : NOTICE_SYSTEM_ACTOR;
  const admin = o.adminReason ? `. Admin: ${o.adminReason}` : "";
  const row = (channel: NoticeChannel, action: NoticeAction, result: ChannelResult | { status: "claimed"; to?: string }, what: string): NoticeAuditRow => ({
    actorUserId,
    actorEmail,
    action,
    entityId: channelKey(key, channel),
    after: {
      providerId: shift.provider.id,
      providerName: who,
      shiftStartsAt: shift.startsAt.toISOString(),
      source: shift.source,
      ...(shift.weekStartsOn ? { weekStartsOn: shift.weekStartsOn } : {}),
      ...(shift.overrideId !== undefined ? { overrideId: shift.overrideId } : {}),
      mode: cfg.mode,
      trigger: o.trigger,
      resend,
      channel,
      result,
    },
    reason: `${test ? "[TEST] " : ""}day-before notice (${channel === "sms" ? "text" : "email"}) for ${who}'s shift starting ${when}: ${what}${admin}`,
  });

  // Each channel in turn: 1. CLAIM, under that channel's lock, in a short
  //    transaction that commits before its sender is called. A channel already
  //    sent, or claimed with no outcome (in flight, or a process that died
  //    mid-send), is not sent again unless the admin asks to resend. Claimed
  //    one channel at a time, right before its own send, so a process that
  //    dies during the text leaves the email unclaimed and still sendable
  //    (review of #539, round 2). 2. SEND, outside any transaction.
  //    3. Record the outcome on its own. If that write fails the claim stands
  //    with no outcome, and the daily job will not send the channel again.
  const results = {} as Record<NoticeChannel, ChannelResult>;
  for (const plan of plans) {
    const ck = channelKey(key, plan.channel);
    let claimed = false;
    await o.store.withKeyLock(ck, async (tx) => {
      const h = await tx.history(ck);
      const unresolved = h.claimed > h.sent + h.failed;
      if (resend && unresolved && h.lastClaimAgeSec !== undefined && h.lastClaimAgeSec < ACTIVE_CLAIM_SECONDS) {
        results[plan.channel] = {
          status: "uncertain",
          error: `a send was claimed ${Math.round(h.lastClaimAgeSec)} seconds ago and may still be in flight; wait ${ACTIVE_CLAIM_SECONDS / 60} minutes before Resend`,
        };
        return;
      }
      if (!resend) {
        if (h.sent > 0) {
          results[plan.channel] = { status: "already_sent" };
          return;
        }
        if (h.claimed > h.sent + h.failed) {
          results[plan.channel] = {
            status: "uncertain",
            error: "a send was claimed and has no recorded outcome; it may have gone out, so it is not resent automatically",
          };
          return;
        }
        // Only while the destination is still unusable: once staff fix the
        // phone or email, the next tick sends (review of #539, round 4).
        if (o.trigger === "daily" && h.skipped > 0 && !plan.dest) {
          results[plan.channel] = { status: "skipped", error: "recorded as skipped earlier (no usable contact); send it from the admin page once it is fixed" };
          return;
        }
        if (o.trigger === "daily" && h.failed >= MAX_FAILED_TRIES) {
          results[plan.channel] = { status: "gave_up", error: `${MAX_FAILED_TRIES} tries failed; send it from the admin page` };
          return;
        }
      }
      if (!plan.dest) {
        const r: ChannelResult = { status: "skipped", error: plan.skipReason };
        results[plan.channel] = r;
        await tx.record(row(plan.channel, "notice.skipped", r, `skipped (${plan.skipReason})`));
        return;
      }
      await tx.record(row(plan.channel, "notice.claimed", { status: "claimed", to: plan.to }, `claimed for sending to ${plan.to}`));
      claimed = true;
    });
    if (!claimed) continue;

    let r: ChannelResult;
    let action: NoticeAction;
    try {
      if (plan.channel === "sms") {
        const m = await o.senders.sendSms({ to: plan.dest!, from: cfg.textNumber, body: noticeSms(content) });
        r = { status: "sent", to: plan.to, sid: m.sid };
      } else {
        const m = await o.senders.sendEmail({ ...noticeEmail(content), to: plan.dest! });
        r = { status: "sent", to: plan.to, messageId: m.messageId };
      }
      action = "notice.sent";
    } catch (e) {
      if (definiteSendFailure(e)) {
        r = { status: "failed", to: plan.to, error: errorText(e) };
        action = "notice.failed";
      } else {
        // It may have gone out with the reply lost: the claim stays without a
        // sent/failed outcome, so the daily job never sends it again.
        r = { status: "uncertain", to: plan.to, error: `${errorText(e)}; it may have gone out, so it is not resent automatically` };
        action = "notice.uncertain";
      }
    }
    results[plan.channel] = r;
    const what = r.status === "sent" ? `sent to ${plan.to}` : `${r.status} (${r.error})`;
    try {
      await o.store.record(row(plan.channel, action, r, what));
    } catch (e) {
      results[plan.channel] = {
        ...r,
        status: "uncertain",
        error: "the send outcome could not be recorded; its claim stands, so use admin Resend if another send is needed",
      };
      log(
        `[ON-CALL NOTICE] the ${plan.channel} outcome (${r.status}) for ${who}'s shift starting ${when} could not be recorded (${errorText(e)}); ` +
          "its claim stands, so it will not be resent automatically",
      );
    }
  }

  const sms = results.sms;
  const email = results.email;
  const statuses = [sms.status, email.status];
  const status: NoticeResult["status"] = statuses.includes("sent")
    ? "sent"
    : statuses.includes("failed")
      ? "failed"
      : statuses.includes("uncertain")
        ? "uncertain"
        : statuses.includes("gave_up")
          ? "gave_up"
          : statuses.includes("already_sent")
            ? "already_sent"
            : "skipped";
  const channels = `text ${sms.status}${sms.error ? ` (${sms.error})` : ""}, email ${email.status}${email.error ? ` (${email.error})` : ""}`;
  const reason = `${test ? "[TEST] " : ""}day-before notice for ${who}'s shift starting ${when} (${cfg.mode}): ${channels}${admin}`;
  log(`[ON-CALL NOTICE] ${status}: ${reason}`);
  return { status, key, sms, email, reason };
}

// ── The daily job ───────────────────────────────────────────────────────────

export interface NoticeJobDeps {
  config: NoticeConfig;
  store: NoticeStore;
  senders: NoticeSenders;
  now?: () => Date;
  log?: (line: string) => void;
  tickMs?: number;
}

export interface NoticeTick {
  status: "off" | "before_send_hour" | "busy" | "no_audit_table" | "ran" | "error";
  date?: string;
  results?: NoticeResult[];
  skipped?: ShiftSelection["skipped"];
}

export function createDayBeforeNoticeJob(deps: NoticeJobDeps) {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(line));
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;
  let quietLoggedFor = "";

  async function tick(): Promise<NoticeTick> {
    if (deps.config.mode === "off") return { status: "off" };
    if (busy) return { status: "busy" };
    const p = pacificMinute(now());
    if (p.minute < deps.config.sendHourPt * 60) return { status: "before_send_hour", date: p.date };
    busy = true;
    const tomorrow = addDays(p.date, 1);
    try {
      if (!(await deps.store.auditAvailable())) {
        if (quietLoggedFor !== `audit:${p.date}`) {
          quietLoggedFor = `audit:${p.date}`;
          log("[ON-CALL NOTICE] not sending: on_call_audit_log is not on the Hub (migrations/add_on_call_admin.sql)");
        }
        return { status: "no_audit_table", date: tomorrow };
      }
      const sel = shiftsStartingOn(tomorrow, await deps.store.loadRotation());
      const results: NoticeResult[] = [];
      for (const s of sel.shifts) {
        try {
          results.push(await sendShiftNotice(s, { config: deps.config, store: deps.store, senders: deps.senders, trigger: "daily", log }));
        } catch (e) {
          log(`[ON-CALL NOTICE] the notice for ${s.provider.fullName} could not be handled: ${errorText(e)}`);
        }
      }
      // What was not sent, said once a day rather than every tick.
      if (quietLoggedFor !== tomorrow) {
        quietLoggedFor = tomorrow;
        for (const k of sel.skipped) log(`[ON-CALL NOTICE] not notified: ${k.name ?? `provider #${k.providerId ?? "?"}`} for ${tomorrow} (${k.reason})`);
        if (!sel.shifts.length) log(`[ON-CALL NOTICE] no shift starts ${tomorrow}`);
      }
      return { status: "ran", date: tomorrow, results, skipped: sel.skipped };
    } catch (e) {
      log(`[ON-CALL NOTICE] tick failed: ${errorText(e)}`);
      return { status: "error", date: tomorrow };
    } finally {
      busy = false;
    }
  }

  return {
    tick,
    start() {
      if (timer || deps.config.mode === "off") return;
      void tick();
      timer = setInterval(() => void tick(), deps.tickMs ?? NOTICE_TICK_MS);
      (timer as { unref?: () => void }).unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
