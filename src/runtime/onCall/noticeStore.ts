/**
 * The day-before notice's store (dayBeforeNotice.ts): the rotation read the
 * runtime reads (createPgOnCallStore), and the once-only record in the Hub's
 * on_call_audit_log (migrations/add_on_call_admin.sql). No new table.
 *
 * CLAIM BEFORE SEND. `withKeyLock` runs a short transaction on one client,
 * holding pg_advisory_xact_lock on the notice key from before the history read
 * until its claim rows are written, and COMMITs before the caller sends
 * anything, so two ticks, two processes or a tick and the admin page cannot
 * both claim one channel, and no transaction is held open across a network
 * send. `record` writes an outcome row afterwards, on its own (a single
 * INSERT, its own implicit transaction). The lock is transaction-scoped, so it
 * is safe through PgBouncer's transaction pooler and is released by COMMIT or
 * ROLLBACK. Every statement casts its parameters (the v52 lesson).
 */
import type { ChannelHistory, NoticeStore, NoticeTx } from "./dayBeforeNotice";
import { NOTICE_ENTITY_TYPE } from "./dayBeforeNotice";
import { createPgOnCallStore, type Query } from "./store";

export interface NoticePgClient {
  query: Query;
  release(err?: Error): void;
}
export interface NoticePgPool {
  query: Query;
  connect(): Promise<NoticePgClient>;
}

export const NOTICE_SQL = {
  auditTable: `select 1 from information_schema.tables where table_schema = 'public' and table_name = 'on_call_audit_log'`,
  lock: `select pg_advisory_xact_lock(hashtext('on_call_notice:' || $1::text))`,
  history: `select action, count(*)::integer as n from on_call_audit_log
             where entity_type = '${NOTICE_ENTITY_TYPE}' and entity_id = $1::text group by action`,
  recentClaims: `select (after->>'providerId')::integer as provider_id, after->>'shiftStartsAt' as starts_at from on_call_audit_log
                  where entity_type = '${NOTICE_ENTITY_TYPE}' and action = 'notice.claimed' and after->>'mode' = $1::text
                    and created_at > now() - interval '3 days'`,
  record: `insert into on_call_audit_log (actor_user_id, actor_email, action, entity_type, entity_id, before, after, reason)
           values ($1::text, $2::text, $3::text, '${NOTICE_ENTITY_TYPE}', $4::text, null, $5::jsonb, $6::text)`,
} as const;

export function historyFromRows(rows: Array<{ action?: unknown; n?: unknown }>): ChannelHistory {
  const h: ChannelHistory = { claimed: 0, sent: 0, failed: 0, skipped: 0 };
  for (const r of rows) {
    const n = Number(r.n ?? 0);
    if (r.action === "notice.claimed") h.claimed += n;
    else if (r.action === "notice.sent") h.sent += n;
    else if (r.action === "notice.failed") h.failed += n;
    else if (r.action === "notice.skipped") h.skipped += n;
  }
  return h;
}

export function createPgNoticeStore(
  pool: () => NoticePgPool | Promise<NoticePgPool>,
  deps: { log?: (line: string) => void } = {},
): NoticeStore {
  // Read on every call: server/db.ts reassigns its pool on a failover.
  const query: Query = async (text, params) => (await pool()).query(text, params);
  const rotation = createPgOnCallStore(query, { log: deps.log });
  let auditKnown = false;
  const params = (r: Parameters<NoticeTx["record"]>[0]) => [r.actorUserId, r.actorEmail, r.action, r.entityId, JSON.stringify(r.after), r.reason];
  return {
    async auditAvailable() {
      // Remembered once present; re-read every time while absent (one cheap
      // catalog read per tick at most).
      if (auditKnown) return true;
      try {
        auditKnown = (await query(NOTICE_SQL.auditTable)).rows.length > 0;
      } catch {
        auditKnown = false;
      }
      return auditKnown;
    },
    loadRotation: () => rotation.loadRotation(),
    async record(r) {
      await query(NOTICE_SQL.record, params(r));
    },
    async recentClaims(mode) {
      const rows = (await query(NOTICE_SQL.recentClaims, [mode])).rows as Array<{ provider_id?: unknown; starts_at?: unknown }>;
      return rows
        .filter((r) => typeof r.starts_at === "string" && Number.isInteger(Number(r.provider_id)))
        .map((r) => ({ providerId: Number(r.provider_id), startsAt: r.starts_at as string }));
    },
    async withKeyLock(key, fn) {
      const client = await (await pool()).connect();
      const q = client.query.bind(client);
      const tx: NoticeTx = {
        async history(k) {
          return historyFromRows((await q(NOTICE_SQL.history, [k])).rows);
        },
        async record(r) {
          await q(NOTICE_SQL.record, params(r));
        },
      };
      let broken: Error | undefined;
      try {
        await q("BEGIN");
        await q(NOTICE_SQL.lock, [key]);
        const out = await fn(tx);
        await q("COMMIT");
        return out;
      } catch (e) {
        try {
          await q("ROLLBACK");
        } catch (rollbackError) {
          broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
        }
        throw e;
      } finally {
        client.release(broken);
      }
    },
  };
}
