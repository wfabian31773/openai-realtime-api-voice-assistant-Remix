import { describe, it, expect, vi } from "vitest";
import { sharedRefresh } from "./tokenRefresh";

describe("one token refresh per refresh token (the Hub bounce, 2026-12-14)", () => {
  it("concurrent requests share the first refresh instead of each spending the token", async () => {
    let calls = 0;
    const grant = vi.fn(async () => {
      calls += 1;
      if (calls > 1) throw new Error("invalid_grant: refresh token already used");
      return { access_token: "new" };
    });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => sharedRefresh("rt-1", grant)));
    expect(grant).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.access_token === "new")).toBe(true);
    // A straggler a moment later still gets the result, not a second grant.
    await expect(sharedRefresh("rt-1", grant)).resolves.toEqual({ access_token: "new" });
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it("a failed refresh is not cached: the next request may try again", async () => {
    const grant = vi.fn().mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({ ok: true });
    await expect(sharedRefresh("rt-2", grant)).rejects.toThrow("network");
    await Promise.resolve();
    await expect(sharedRefresh("rt-2", grant)).resolves.toEqual({ ok: true });
  });
});
