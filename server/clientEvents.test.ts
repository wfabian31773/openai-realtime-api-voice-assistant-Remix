import { describe, it, expect } from "vitest";
import { cleanClientEvent } from "./clientEvents";

describe("Hub breadcrumbs keep paths and reasons only", () => {
  it("accepts the three kinds with whitelisted fields", () => {
    expect(cleanClientEvent({ kind: "redirect", detail: { from: "/observatory?x=1", to: "/welcome", reason: "not_signed_in" } }))
      .toEqual({ kind: "redirect", detail: { from: "/observatory", to: "/welcome", reason: "not_signed_in" } });
  });
  it("drops unknown kinds and fields", () => {
    expect(cleanClientEvent({ kind: "anything" })).toBeNull();
    expect(cleanClientEvent({ kind: "page_load", detail: { path: "/", note: "free text", type: "reload" } }))
      .toEqual({ kind: "page_load", detail: { path: "/", type: "reload" } });
  });
});
