/**
 * The production wiring of the day-before on-call notice
 * (src/runtime/onCall/dayBeforeNotice.ts): the config from the environment,
 * the Hub store, Twilio for the text and the notifications mailbox for the
 * email. Started at boot by server/index.ts; the admin page's "send now"
 * (server/onCallAdmin.ts) goes through `sendNoticeNow` here, the same path and
 * the same mode gate as the daily job.
 *
 * Nothing reaches the Hub, Twilio or SMTP at import: each is opened on first
 * use. With ON_CALL_NOTICE_MODE unset the job never starts.
 */
import {
  ADMIN_START_LOOKAHEAD_DAYS,
  NEXT_SHIFT_LOOKAHEAD_DAYS,
  createDayBeforeNoticeJob,
  formatShiftStart,
  nextShiftStartFor,
  noticeHealth,
  readNoticeConfig,
  sendShiftNotice,
  shiftStartsFor,
  type NoticeConfig,
  type NoticeResult,
  type NoticeSenders,
  type NoticeStore,
  type ShiftStart,
} from "../../src/runtime/onCall/dayBeforeNotice";
import { createPgNoticeStore, type NoticePgPool } from "../../src/runtime/onCall/noticeStore";
import type { RotationData } from "../../src/runtime/onCall/rotation";

type Env = Record<string, string | undefined>;

interface MinimalTwilio {
  messages: { create(opts: { body: string; from: string; to: string }): Promise<{ sid: string }> };
}

function productionSenders(env: Env): NoticeSenders {
  let client: Promise<MinimalTwilio> | null = null;
  const twilio = () => {
    if (!client) {
      client = import("twilio").then(
        ({ default: make }) => make(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN) as unknown as MinimalTwilio,
      );
    }
    return client;
  };
  return {
    async sendSms(input) {
      // A client that cannot start (missing or malformed credentials) has
      // sent nothing: a definite failure (code ESETUP), retried, and not
      // cached, so a restart or a fixed credential is picked up (review of
      // #539, round 3).
      let c: MinimalTwilio;
      // Missing credentials are a known pre-send failure: say so before the
      // client is built, so it is retryable rather than uncertain (round 14).
      if (!(env.TWILIO_ACCOUNT_SID ?? "").trim() || !(env.TWILIO_AUTH_TOKEN ?? "").trim()) {
        throw Object.assign(new Error("the Twilio client could not start: TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN is not set"), { code: "ESETUP" });
      }
      try {
        c = await twilio();
      } catch (e) {
        client = null;
        throw Object.assign(new Error(`the Twilio client could not start: ${e instanceof Error ? e.message : String(e)}`), { code: "ESETUP" });
      }
      const m = await c.messages.create({ body: input.body, from: input.from, to: input.to });
      return { sid: m.sid };
    },
    async sendEmail(input) {
      const { sendEmailWithAttachments } = await import("./emailService");
      return sendEmailWithAttachments({
        to: input.to,
        subject: input.subject,
        html: input.html,
        text: input.text,
        attachments: input.attachments,
      });
    },
  };
}

export interface NoticeService {
  config: NoticeConfig;
  health: ReturnType<typeof noticeHealth>;
  start(): void;
  stop(): void;
  /**
   * The admin page's send: their next shift, or a given start, which must be
   * one of the provider's computed shift starts in the next
   * ADMIN_START_LOOKAHEAD_DAYS days (NoticeRefusal otherwise). A channel
   * already sent, or claimed with no outcome, is not sent again unless `resend`.
   */
  sendNow(input: {
    providerId: number;
    startsAt?: Date;
    /** startsAt is an exact instant (the shift a refusal named): match it exactly, within the full year a blank start looks ahead. */
    exactStart?: boolean;
    resend: boolean;
    actor: { userId: string | null; email: string | null };
    reason: string;
  }): Promise<NoticeResult & { shift?: { providerName: string; startsAt: string } }>;
}

export interface NoticeServiceDeps {
  store?: NoticeStore;
  senders?: NoticeSenders;
  now?: () => Date;
  log?: (line: string) => void;
}

export class NoticeRefusal extends Error {}

export function createNoticeService(env: Env, deps: NoticeServiceDeps = {}): NoticeService {
  const config = readNoticeConfig(env);
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => new Date());
  // The Hub pool is imported on first use and read on every call (server/db.ts
  // reassigns it on a failover).
  const store: NoticeStore =
    deps.store ?? createPgNoticeStore(async () => (await import("../db")).pool as unknown as NoticePgPool, { log });
  const senders = deps.senders ?? productionSenders(env);
  const job = createDayBeforeNoticeJob({ config, store, senders, now, log });

  for (const w of config.warnings) log(`[ON-CALL NOTICE] ${w}`);

  return {
    config,
    health: noticeHealth(config),
    start() {
      log(
        config.mode === "off"
          ? `[ON-CALL NOTICE] day-before notice off${config.disabledBecause ? ` (${config.disabledBecause})` : ""}`
          : `[ON-CALL NOTICE] day-before notice ${config.mode.toUpperCase()}: daily at or after ${config.sendHourPt}:00 Pacific, every 15 minutes${config.mode === "test" ? "; texts and emails go to the test phone and test address only" : ""}`,
      );
      job.start();
    },
    stop: () => job.stop(),
    async sendNow(input) {
      if (config.mode === "off") {
        return { status: "off", key: null, reason: `ON_CALL_NOTICE_MODE is off${config.disabledBecause ? `: ${config.disabledBecause}` : ""}; nothing was sent` };
      }
      const data: RotationData = await store.loadRotation();
      const provider = data.providers.find((p) => p.id === input.providerId);
      if (!provider) throw new NoticeRefusal(`Provider #${input.providerId} is not on file.`);
      if (!provider.active) throw new NoticeRefusal(`${provider.fullName} is inactive.`);
      let shift: ShiftStart | null;
      if (input.startsAt) {
        // Only a shift start the rotation actually gives this provider (the
        // daily job's own computation), so a typo can neither name a false
        // start time in the text nor open a second once-only key.
        const days = input.exactStart ? NEXT_SHIFT_LOOKAHEAD_DAYS : ADMIN_START_LOOKAHEAD_DAYS;
        const starts = shiftStartsFor(provider.id, data, now(), days);
        // A typed Pacific minute: a cover's handoff can fall inside a minute,
        // so a start in the same minute matches and its exact instant is what
        // is sent and keyed (review of #539, round 3). The instant a refusal
        // named (Resend) must match exactly (round 11).
        const minute = (d: Date) => Math.floor(d.getTime() / 60_000);
        shift =
          starts.find((s) =>
            input.exactStart ? s.startsAt.getTime() === input.startsAt!.getTime() : minute(s.startsAt) === minute(input.startsAt!),
          ) ?? null;
        if (!shift) {
          const listed = starts.slice(0, 5).map((s) => formatShiftStart(s.startsAt)).join("; ");
          throw new NoticeRefusal(
            `${formatShiftStart(input.startsAt)} is not one of ${provider.fullName}'s shift starts in the next ${days} days` +
              (listed ? ` (their next: ${listed}).` : " (they have none on the schedule or an override).") +
              " Leave the start blank to send for their next shift.",
          );
        }
      } else {
        shift = nextShiftStartFor(provider.id, data, now());
        if (!shift) throw new NoticeRefusal(`${provider.fullName} has no upcoming shift on the schedule or an override.`);
      }
      const out = await sendShiftNotice(shift, {
        config,
        store,
        senders,
        trigger: "admin",
        actor: input.actor,
        resend: input.resend,
        adminReason: input.reason,
        log,
      });
      return { ...out, shift: { providerName: provider.fullName, startsAt: shift.startsAt.toISOString() } };
    },
  };
}

let service: NoticeService | null = null;

/** One per process, read from process.env. */
export function onCallNoticeService(): NoticeService {
  service ??= createNoticeService(process.env);
  return service;
}

export function startOnCallNoticeJob(): void {
  onCallNoticeService().start();
}
