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
  /** The database clock (ms) claim ages are read against. Tests move it. */
  clock: () => number;
  claimedAt: Map<NoticeAuditRow, number>;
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
    clock: () => Date.now(),
    claimedAt: new Map(),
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
    async withKeyLock(key, fn) {
      const before = tails.get(key) ?? Promise.resolve();
      const run = before.then(async () => {
        store.locked.push(key);
        // Rows are written only if the whole body succeeds, as at COMMIT.
        const pending: NoticeAuditRow[] = [];
        const out = await fn({
          async history(k) {
            const claims = store.rows.filter((r) => r.entityId === k && r.action === "notice.claimed");
            const last = claims.length ? store.claimedAt.get(claims[claims.length - 1]) : undefined;
            return {
              claimed: count(k, "notice.claimed"),
              sent: count(k, "notice.sent"),
              failed: count(k, "notice.failed"),
              skipped: count(k, "notice.skipped"),
              ...(last !== undefined ? { lastClaimAgeSec: (store.clock() - last) / 1000 } : {}),
            };
          },
          async record(r) {
            pending.push(r);
          },
        });
        for (const r of pending) if (r.action === "notice.claimed") store.claimedAt.set(r, store.clock());
        store.rows.push(...pending);
        return out;
      });
      tails.set(key, run.catch(() => undefined));
      return run;
    },
  };
  return store;
}
