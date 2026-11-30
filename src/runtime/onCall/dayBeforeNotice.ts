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
 * ONE SEND PER KEY. The key is `<providerId>:<shift start, ISO UTC>:<mode>`.
 * A send runs inside one transaction holding pg_advisory_xact_lock on the key,
 * reads on_call_audit_log for a `notice.sent` row with that key, sends, and
 * writes its own row (`notice.sent`, `notice.failed`, or `notice.skipped`)
 * before COMMIT, so two ticks or two processes cannot both send. A row is
 * `notice.sent` when either channel went out, with each channel's result in
 * `after`: a partly failed notice is not sent again by the daily job (a
 * second text because the email failed would be noise); the admin page's
 * "send now" with resend can. A notice where every channel failed is
 * `notice.failed` and the daily job tries it again on its next ticks, at most
 * MAX_FAILED_TRIES times. Without on_call_audit_log nothing is sent: the
 * once-only promise needs it.
 *
 * Nothing here carries patient data: the notice is about a shift.
 */
import { e164, callerIdFrom } from "./config";
import {
  activeOverride,
  addDays,
  onCallAt,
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
/** The daily job stops retrying a key after this many all-failed tries. */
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
  const base = { sendHourPt, contactName, contactPhone, warnings };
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
 * Every shift that starts on Pacific date `date`: (a) the week starting that
 * day, whose holder at its 5:00 PM start is read with the rotation's own
 * precedence (`onCallAt`: a cover running at that moment wins over the
 * schedule), and (b) every cover that starts that day and is the one the
 * rotation would pick at its start. One notice per provider per day, at the
 * earliest of their starts. An inactive provider is not notified.
 */
export function shiftsStartingOn(date: string, data: RotationData): ShiftSelection {
  const found: ShiftStart[] = [];
  const skipped: ShiftSelection["skipped"] = [];
  const byId = (id: number) => data.providers.find((p) => p.id === id) ?? null;

  if (data.schedule.has(date)) {
    const startsAt = pacificWallInstant(date, WEEK_STARTS_AT_MINUTE);
    const ans = onCallAt(startsAt, data);
    if (ans.provider) {
      found.push({ provider: ans.provider, startsAt, source: ans.source === "override" ? "override" : "schedule", weekStartsOn: date });
    } else {
      const scheduled = byId(data.schedule.get(date)!);
      skipped.push({ providerId: scheduled?.id ?? null, name: scheduled?.fullName ?? null, reason: ans.note ?? "nobody_on_call" });
    }
  }

  for (const o of data.overrides) {
    if (pacificMinute(o.startsAt).date !== date) continue;
    if (activeOverride(o.startsAt, data.overrides)?.id !== o.id) continue;
    const p = byId(o.providerId);
    if (!p) skipped.push({ providerId: o.providerId, name: null, reason: "override_provider_missing" });
    else if (!p.active) skipped.push({ providerId: p.id, name: p.fullName, reason: "override_provider_inactive" });
    else found.push({ provider: p, startsAt: o.startsAt, source: "override", overrideId: o.id });
  }

  const earliest = new Map<number, ShiftStart>();
  for (const s of found) {
    const have = earliest.get(s.provider.id);
    if (!have || s.startsAt < have.startsAt) earliest.set(s.provider.id, s);
  }
  return { shifts: [...earliest.values()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()), skipped };
}

/**
 * The provider's next shift start after `now`, for the admin page's "send
 * now": the earliest week start they hold (by the rotation's precedence) or
 * cover they start, looking a year ahead. Null when they have none.
 */
export function nextShiftStartFor(providerId: number, data: RotationData, now: Date): ShiftStart | null {
  let best: ShiftStart | null = null;
  const consider = (s: ShiftStart) => {
    if (s.provider.id === providerId && s.startsAt > now && (!best || s.startsAt < best.startsAt)) best = s;
  };
  const today = pacificMinute(now).date;
  const horizon = addDays(today, 366);
  for (const week of data.schedule.keys()) {
    if (week < today || week > horizon) continue;
    for (const s of shiftsStartingOn(week, data).shifts) consider(s);
  }
  for (const o of data.overrides) {
    if (o.providerId !== providerId || o.startsAt <= now) continue;
    for (const s of shiftsStartingOn(pacificMinute(o.startsAt).date, data).shifts) consider(s);
  }
  return best;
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

export function noticeSms(c: NoticeContent): string {
  const save = c.callNumber === c.textNumber ? "Please save it" : "Please save both";
  return (
    `${c.test ? "[TEST] " : ""}Azul Vision On-Call: Hi ${greetingName(c.providerName)}, you're on call starting ${formatShiftStart(c.startsAt)}. ` +
    `${numbersSentence(c)} ${save} as a contact named "${CONTACT_LABEL}". ` +
    `Need anything? ${c.contactName}: ${formatUsPhone(c.contactPhone)}.`
  );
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
    `Need anything? ${c.contactName}: ${formatUsPhone(c.contactPhone)}.`,
    "",
    "Azul Vision",
  ];
  const html =
    `<div style="font-family: Arial, sans-serif; font-size: 15px; line-height: 1.5;">` +
    lines.map((l) => (l ? `<p style="margin: 0 0 4px;">${escapeHtml(l)}</p>` : "<br>")).join("") +
    `</div>`;
  return {
    subject,
    text: lines.join("\n"),
    html,
    attachments: [{ filename: VCARD_FILENAME, content: onCallServiceVCard(c), contentType: "text/vcard; charset=utf-8" }],
  };
}

// ── Sending, once ───────────────────────────────────────────────────────────

export type NoticeAction = "notice.sent" | "notice.failed" | "notice.skipped";

export interface NoticeAuditRow {
  actorUserId: string | null;
  actorEmail: string;
  action: NoticeAction;
  entityId: string;
  after: Record<string, unknown>;
  reason: string;
}

export interface NoticeTx {
  /** A notice.sent row exists for the key. */
  alreadySent(key: string): Promise<boolean>;
  /** How many notice.failed rows the key has. */
  failedTries(key: string): Promise<number>;
  record(row: NoticeAuditRow): Promise<void>;
}

export interface NoticeStore {
  /** on_call_audit_log is on the Hub. */
  auditAvailable(): Promise<boolean>;
  loadRotation(): Promise<RotationData>;
  /** Runs `fn` in one transaction holding the key's advisory lock. */
  withKeyLock<T>(key: string, fn: (tx: NoticeTx) => Promise<T>): Promise<T>;
}

export interface NoticeSenders {
  sendSms(input: { to: string; from: string; body: string }): Promise<{ sid: string }>;
  sendEmail(input: NoticeEmail & { to: string }): Promise<{ messageId: string }>;
}

export function noticeKey(providerId: number, startsAt: Date, mode: NoticeMode): string {
  return `${providerId}:${startsAt.toISOString()}:${mode}`;
}

export function maskPhone(phone: string): string {
  return phone.length >= 4 ? `…${phone.slice(-4)}` : "…";
}

export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  return at > 0 ? `${email[0]}***${email.slice(at)}` : "***";
}

export interface ChannelResult {
  status: "sent" | "failed" | "skipped";
  /** Masked, or "test …1234". */
  to?: string;
  sid?: string;
  messageId?: string;
  error?: string;
}

export interface NoticeResult {
  status: "sent" | "failed" | "skipped" | "already_sent" | "gave_up" | "off" | "no_audit_table";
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
  /** Admin only: send even when the key already has a notice.sent row. */
  resend?: boolean;
  /** The admin's reason, kept on the row. */
  adminReason?: string;
  log?: (line: string) => void;
}

function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.slice(0, 200);
}

/** Sends one shift's notice at most once per key; see the module comment. */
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
  const key = noticeKey(shift.provider.id, shift.startsAt, cfg.mode);
  const when = formatShiftStart(shift.startsAt);
  const who = shift.provider.fullName;

  return o.store.withKeyLock(key, async (tx) => {
    if (!o.resend && (await tx.alreadySent(key))) {
      return { status: "already_sent", key, reason: `the notice for ${who}'s shift starting ${when} (${cfg.mode}) was already sent` };
    }
    if (o.trigger === "daily" && (await tx.failedTries(key)) >= MAX_FAILED_TRIES) {
      return { status: "gave_up", key, reason: `${MAX_FAILED_TRIES} tries failed for ${who}'s notice; send it from the admin page` };
    }
    const content: NoticeContent = {
      providerName: who,
      startsAt: shift.startsAt,
      callNumber: cfg.callNumber,
      textNumber: cfg.textNumber,
      contactName: cfg.contactName,
      contactPhone: cfg.contactPhone,
      test,
    };

    let sms: ChannelResult;
    const smsTo = test ? cfg.testPhone! : e164(shift.provider.phone);
    if (!smsTo) sms = { status: "skipped", error: "no phone number on file" };
    else if (smsTo === cfg.textNumber) sms = { status: "skipped", error: "the phone on file is the on-call service's own number" };
    else {
      const to = test ? `test ${maskPhone(smsTo)}` : maskPhone(smsTo);
      try {
        const m = await o.senders.sendSms({ to: smsTo, from: cfg.textNumber, body: noticeSms(content) });
        sms = { status: "sent", to, sid: m.sid };
      } catch (e) {
        sms = { status: "failed", to, error: errorText(e) };
      }
    }

    let email: ChannelResult;
    const providerEmail = (shift.provider.email ?? "").trim();
    const emailTo = test ? cfg.testEmail! : EMAIL.test(providerEmail) ? providerEmail : null;
    if (!emailTo) email = { status: "skipped", error: providerEmail ? "the email on file is not an email address" : "no email on file" };
    else {
      const to = test ? `test ${maskEmail(emailTo)}` : maskEmail(emailTo);
      try {
        const m = await o.senders.sendEmail({ ...noticeEmail(content), to: emailTo });
        email = { status: "sent", to, messageId: m.messageId };
      } catch (e) {
        email = { status: "failed", to, error: errorText(e) };
      }
    }

    const anySent = sms.status === "sent" || email.status === "sent";
    const anyFailed = sms.status === "failed" || email.status === "failed";
    const action: NoticeAction = anySent ? "notice.sent" : anyFailed ? "notice.failed" : "notice.skipped";
    const status: NoticeResult["status"] = anySent ? "sent" : anyFailed ? "failed" : "skipped";
    const channels = `text ${sms.status}${sms.error ? ` (${sms.error})` : ""}, email ${email.status}${email.error ? ` (${email.error})` : ""}`;
    const reason = `${test ? "[TEST] " : ""}day-before notice for ${who}'s shift starting ${when}: ${channels}${o.adminReason ? `. Admin: ${o.adminReason}` : ""}`;
    await tx.record({
      actorUserId: o.trigger === "admin" ? (o.actor?.userId ?? null) : null,
      actorEmail: o.trigger === "admin" ? (o.actor?.email ?? "admin (on-call page)") : NOTICE_SYSTEM_ACTOR,
      action,
      entityId: key,
      after: {
        providerId: shift.provider.id,
        providerName: who,
        shiftStartsAt: shift.startsAt.toISOString(),
        source: shift.source,
        ...(shift.weekStartsOn ? { weekStartsOn: shift.weekStartsOn } : {}),
        ...(shift.overrideId !== undefined ? { overrideId: shift.overrideId } : {}),
        mode: cfg.mode,
        trigger: o.trigger,
        resend: Boolean(o.resend),
        sms,
        email,
      },
      reason,
    });
    log(`[ON-CALL NOTICE] ${action}: ${reason}`);
    return { status, key, sms, email, reason };
  });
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
