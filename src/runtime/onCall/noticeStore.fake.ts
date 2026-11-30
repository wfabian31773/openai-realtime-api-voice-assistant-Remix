/**
 * An in-memory NoticeStore with the same rules as the SQL one: one key at a
 * time (the advisory lock), claim rows committed when the locked body
 * returns, and outcome rows written on their own. Tests only.
 */
import type { NoticeAuditRow, NoticeStore } from "./dayBeforeNotice";
import type { RotationData } from "./rotation";

export interface FakeNoticeStore extends NoticeStore {
  rows: NoticeAuditRow[];
  rotation: RotationData;
  auditPresent: boolean;
  /** When set, an outcome write (`record`) throws, as a database blip would. */
  recordFails: boolean;
  /** Keys whose lock was taken, in order. */
  locked: string[];
}

export function createFakeNoticeStore(rotation: RotationData): FakeNoticeStore {
  const tails = new Map<string, Promise<unknown>>();
  const count = (k: string, action: NoticeAuditRow["action"]) => store.rows.filter((r) => r.entityId === k && r.action === action).length;
  const store: FakeNoticeStore = {
    rows: [],
    rotation,
    auditPresent: true,
    recordFails: false,
    locked: [],
    async auditAvailable() {
      return store.auditPresent;
    },
    async loadRotation() {
      return store.rotation;
    },
    async record(r) {
      if (store.recordFails) throw new Error("database unavailable");
      store.rows.push(r);
    },
    async recentClaims(mode) {
      return store.rows
        .filter((r) => r.action === "notice.claimed" && r.after.mode === mode && typeof r.after.shiftStartsAt === "string")
        .map((r) => ({ providerId: Number(r.after.providerId), startsAt: r.after.shiftStartsAt as string }));
    },
    async withKeyLock(key, fn) {
      const before = tails.get(key) ?? Promise.resolve();
      const run = before.then(async () => {
        store.locked.push(key);
        // Rows are written only if the whole body succeeds, as at COMMIT.
        const pending: NoticeAuditRow[] = [];
        const out = await fn({
          async history(k) {
            return { claimed: count(k, "notice.claimed"), sent: count(k, "notice.sent"), failed: count(k, "notice.failed"), skipped: count(k, "notice.skipped") };
          },
          async record(r) {
            pending.push(r);
          },
        });
        store.rows.push(...pending);
        return out;
      });
      tails.set(key, run.catch(() => undefined));
      return run;
    },
  };
  return store;
}
