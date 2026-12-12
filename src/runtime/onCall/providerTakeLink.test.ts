import { describe, expect, it, vi } from "vitest";
import {
  ON_CALL_TAKE_PATH,
  readTakeToken,
  takeLine,
  takeLink,
  takePageGet,
  takePagePost,
  takeToken,
} from "./providerTakeLink";

const ENV = { ON_CALL_LINK_SECRET: "synthetic-link-secret" };

describe('the "Taken" link (Wayne, 2026-12-12)', () => {
  it("signs one level of one escalation and reads it back", () => {
    const token = takeToken(ENV, 29, 1)!;
    expect(readTakeToken(ENV, token)).toEqual({ escalationId: 29, levelIndex: 1 });
    expect(takeLink(ENV, "voice.example.test", 29, 1)).toBe(`https://voice.example.test${ON_CALL_TAKE_PATH}/${token}`);
    expect(takeLine("https://x")).toContain("Tap: https://x");
  });

  it("falls back to the Twilio auth token, and makes no link with no key or host", () => {
    expect(takeToken({ TWILIO_AUTH_TOKEN: "tok" }, 1, 0)).toMatch(/^1\.0\./);
    expect(takeToken({}, 1, 0)).toBeNull();
    expect(takeLink(ENV, "", 1, 0)).toBeNull();
  });

  it("refuses a token moved to another level or escalation, signed with another key, or malformed", () => {
    const [, , sig] = takeToken(ENV, 29, 0)!.split(".");
    expect(readTakeToken(ENV, `29.1.${sig}`)).toBeNull();
    expect(readTakeToken(ENV, `30.0.${sig}`)).toBeNull();
    expect(readTakeToken({ ON_CALL_LINK_SECRET: "other" }, takeToken(ENV, 29, 0)!)).toBeNull();
    expect(readTakeToken(ENV, "29.0")).toBeNull();
    expect(readTakeToken(ENV, "")).toBeNull();
    expect(readTakeToken({}, takeToken(ENV, 29, 0)!)).toBeNull();
  });

  it("opening the link only shows a button; it never takes the patient (link previews open links)", () => {
    const page = takePageGet(ENV, takeToken(ENV, 29, 0)!);
    expect(page.status).toBe(200);
    expect(page.body).toContain('<form method="post">');
    expect(takePageGet(ENV, "29.0.bad").status).toBe(404);
  });

  it("the button takes the patient through the runner, and each answer reads plainly", async () => {
    const tap = vi.fn(async () => "taken" as const);
    const ok = await takePagePost(ENV, takeToken(ENV, 29, 1)!, tap);
    expect(tap).toHaveBeenCalledWith(29, 1);
    expect(ok.body).toContain("This patient is yours");
    expect((await takePagePost(ENV, takeToken(ENV, 29, 1)!, async () => "already_taken")).body).toContain("Another provider");
    expect((await takePagePost(ENV, takeToken(ENV, 29, 1)!, async () => "closed")).body).toContain("closed");
    expect((await takePagePost(ENV, takeToken(ENV, 29, 1)!, undefined)).body).toContain("closed");
  });

  it("a bad token reaches no runner, and a runner failure asks to try again", async () => {
    const tap = vi.fn(async () => "taken" as const);
    expect((await takePagePost(ENV, "29.0.forged", tap)).status).toBe(404);
    expect(tap).not.toHaveBeenCalled();
    const failed = await takePagePost(ENV, takeToken(ENV, 29, 0)!, async () => {
      throw new Error("db down");
    }, () => {});
    expect(failed.status).toBe(503);
  });
});
