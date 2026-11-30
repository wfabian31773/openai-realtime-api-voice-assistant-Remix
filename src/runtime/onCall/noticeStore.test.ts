import { describe, expect, it } from "vitest";
import { createPgNoticeStore, NOTICE_SQL, type NoticePgPool } from "./noticeStore";

function fakePool(rows: (text: string) => any[] = () => []) {
  const seen: Array<{ text: string; params?: unknown[] }> = [];
  const released: Array<Error | undefined> = [];
  const q = async (text: string, params?: unknown[]) => {
    seen.push({ text, params });
    return { rows: rows(text) };
  };
  const pool: NoticePgPool = { query: q, connect: async () => ({ query: q, release: (e?: Error) => void released.push(e) }) };
  return { pool, seen, released };
}

describe("the notice store", () => {
  it("takes the key's advisory lock right after BEGIN, then reads, records and commits", async () => {
    const f = fakePool();
    const store = createPgNoticeStore(() => f.pool);
    await store.withKeyLock("1:2026-12-02T01:00:00.000Z:live", async (tx) => {
      expect(await tx.alreadySent("1:2026-12-02T01:00:00.000Z:live")).toBe(false);
      await tx.record({ actorUserId: null, actorEmail: "system (on-call notice)", action: "notice.sent", entityId: "k", after: { a: 1 }, reason: "r" });
    });
    expect(f.seen.map((s) => s.text)).toEqual(["BEGIN", NOTICE_SQL.lock, NOTICE_SQL.alreadySent, NOTICE_SQL.record, "COMMIT"]);
    expect(f.seen[1].params).toEqual(["1:2026-12-02T01:00:00.000Z:live"]);
    expect(f.released).toEqual([undefined]);
  });

  it("rolls back when the body throws, so no row lands", async () => {
    const f = fakePool();
    const store = createPgNoticeStore(() => f.pool);
    await expect(store.withKeyLock("k", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(f.seen.map((s) => s.text)).toEqual(["BEGIN", NOTICE_SQL.lock, "ROLLBACK"]);
  });

  it("casts every parameter and writes entity_type shift_notice", () => {
    expect(NOTICE_SQL.lock).toContain("pg_advisory_xact_lock(hashtext('on_call_notice:' || $1::text))");
    expect(NOTICE_SQL.record).toMatch(/\$1::text, \$2::text, \$3::text, 'shift_notice', \$4::text, null, \$5::jsonb, \$6::text/);
  });

  it("reports the audit table present or absent", async () => {
    expect(await createPgNoticeStore(() => fakePool(() => []).pool).auditAvailable()).toBe(false);
    expect(await createPgNoticeStore(() => fakePool(() => [{ "?column?": 1 }]).pool).auditAvailable()).toBe(true);
  });
});
