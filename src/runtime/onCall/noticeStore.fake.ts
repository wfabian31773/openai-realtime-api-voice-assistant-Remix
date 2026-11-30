/**
 * An in-memory NoticeStore with the same rules as the SQL one: one key at a
 * time (the advisory lock), and the audit rows the "already sent?" read sees.
 * Tests only.
 */
import type { NoticeAuditRow, NoticeStore } from "./dayBeforeNotice";
import type { RotationData } from "./rotation";

export interface FakeNoticeStore extends NoticeStore {
  rows: NoticeAuditRow[];
  rotation: RotationData;
  auditPresent: boolean;
  /** Keys whose lock was taken, in order. */
  locked: string[];
}

export function createFakeNoticeStore(rotation: RotationData): FakeNoticeStore {
  const tails = new Map<string, Promise<unknown>>();
  const store: FakeNoticeStore = {
    rows: [],
    rotation,
    auditPresent: true,
    locked: [],
    async auditAvailable() {
      return store.auditPresent;
    },
    async loadRotation() {
      return store.rotation;
    },
    async withKeyLock(key, fn) {
      const before = tails.get(key) ?? Promise.resolve();
      const run = before.then(async () => {
        store.locked.push(key);
        // Rows are written only if the whole body succeeds, as at COMMIT.
        const pending: NoticeAuditRow[] = [];
        const out = await fn({
          async alreadySent(k) {
            return store.rows.some((r) => r.entityId === k && r.action === "notice.sent");
          },
          async failedTries(k) {
            return store.rows.filter((r) => r.entityId === k && r.action === "notice.failed").length;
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
