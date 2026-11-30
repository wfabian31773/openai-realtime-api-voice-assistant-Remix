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
  createDayBeforeNoticeJob,
  nextShiftStartFor,
  noticeHealth,
  readNoticeConfig,
  sendShiftNotice,
  type NoticeConfig,
  type NoticeResult,
  type NoticeSenders,
  type NoticeStore,
  type ShiftStart,
} from "../../src/runtime/onCall/dayBeforeNotice";
import { createPgNoticeStore, type NoticePgPool } from "../../src/runtime/onCall/noticeStore";
import { pacificMinute, type RotationData } from "../../src/runtime/onCall/rotation";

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
      const m = await (await twilio()).messages.create({ body: input.body, from: input.from, to: input.to });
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
   * The admin page's send: the provider's given shift start, or their next one.
   * Refuses a key already sent unless `resend`.
   */
  sendNow(input: {
    providerId: number;
    startsAt?: Date;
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
        shift = { provider, startsAt: input.startsAt, source: "schedule" };
        const p = pacificMinute(input.startsAt);
        if (p.weekday === 2 && data.schedule.has(p.date)) shift.weekStartsOn = p.date;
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
