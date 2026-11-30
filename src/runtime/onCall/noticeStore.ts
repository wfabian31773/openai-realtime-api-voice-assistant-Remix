/**
 * The day-before notice's store (dayBeforeNotice.ts): the rotation read the
 * runtime reads (createPgOnCallStore), and the once-only record in the Hub's
 * on_call_audit_log (migrations/add_on_call_admin.sql). No new table.
 *
 * A send runs on one client between BEGIN and COMMIT, holding
 * pg_advisory_xact_lock on the notice key from before the "already sent?"
 * read until its own row is written, so two ticks, two processes or a tick and
 * the admin page cannot both send one key. Transaction-scoped, so it is safe
 * through PgBouncer's transaction pooler and is released by COMMIT or
 * ROLLBACK. Every statement casts its parameters (the v52 lesson).
 */
import type { NoticeStore, NoticeTx } from "./dayBeforeNotice";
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
  alreadySent: `select 1 from on_call_audit_log
                 where entity_type = '${NOTICE_ENTITY_TYPE}' and entity_id = $1::text and action = 'notice.sent' limit 1`,
  failedTries: `select count(*)::integer as n from on_call_audit_log
                 where entity_type = '${NOTICE_ENTITY_TYPE}' and entity_id = $1::text and action = 'notice.failed'`,
  record: `insert into on_call_audit_log (actor_user_id, actor_email, action, entity_type, entity_id, before, after, reason)
           values ($1::text, $2::text, $3::text, '${NOTICE_ENTITY_TYPE}', $4::text, null, $5::jsonb, $6::text)`,
} as const;

export function createPgNoticeStore(
  pool: () => NoticePgPool | Promise<NoticePgPool>,
  deps: { log?: (line: string) => void } = {},
): NoticeStore {
  // Read on every call: server/db.ts reassigns its pool on a failover.
  const query: Query = async (text, params) => (await pool()).query(text, params);
  const rotation = createPgOnCallStore(query, { log: deps.log });
  let auditKnown = false;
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
    async withKeyLock(key, fn) {
      const client = await (await pool()).connect();
      const q = client.query.bind(client);
      const tx: NoticeTx = {
        async alreadySent(k) {
          return (await q(NOTICE_SQL.alreadySent, [k])).rows.length > 0;
        },
        async failedTries(k) {
          return Number((await q(NOTICE_SQL.failedTries, [k])).rows[0]?.n ?? 0);
        },
        async record(r) {
          await q(NOTICE_SQL.record, [r.actorUserId, r.actorEmail, r.action, r.entityId, JSON.stringify(r.after), r.reason]);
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
