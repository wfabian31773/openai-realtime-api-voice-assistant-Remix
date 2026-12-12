/**
 * Dr. Koudsi, 2026-12-12: "what to do with Spanish-only callers". The on-call
 * provider learns the caller's language before calling back: on the text and
 * in the warm transfer's spoken briefing. Synthetic words only.
 */
import { describe, expect, it } from "vitest";
import { callerSpokeSpanish } from "../services/callerLanguage";
import { buildUrgentTransferSms } from "../services/urgentTransferAlert";
import { briefingFor } from "../runtime/runtimeTransfer";

const META = { callSid: "CAx", callId: "CAx", callerPhone: "+15551234567", dialedNumber: "+15559876543" };

describe("the on-call provider is told the caller speaks Spanish", () => {
  it("reads two Spanish lines from the caller as Spanish, and English or one stray line as not", () => {
    expect(callerSpokeSpanish(["Hola, buenas noches", "Tengo mucho dolor en el ojo y no puedo ver bien"])).toBe(true);
    expect(callerSpokeSpanish(["Hello", "My eye hurts and I cannot see well"])).toBe(false);
    expect(callerSpokeSpanish(["Hola, buenas noches", "My eye hurts"])).toBe(false);
    expect(callerSpokeSpanish([])).toBe(false);
  });

  it("the text carries a language line when the caller speaks Spanish, and none otherwise", () => {
    const es = buildUrgentTransferSms(
      { callerNumber: "+15550199999", escalationDetails: { reason: "Eye pain", callerLanguage: "es" } as any },
      "9:45 PM",
    );
    expect(es).toContain("CALLER SPEAKS SPANISH");
    const en = buildUrgentTransferSms({ callerNumber: "+15550199999", escalationDetails: { reason: "Eye pain" } as any }, "9:45 PM");
    expect(en).not.toContain("SPANISH");
  });

  it("the warm transfer briefing says it before the reason", () => {
    const text = briefingFor("no-ivr", META, { reason: "Eye pain", callerLanguage: "es" });
    expect(text).toContain("The caller speaks Spanish.");
    expect(text.indexOf("Spanish")).toBeLessThan(text.indexOf("Eye pain"));
    expect(briefingFor("no-ivr", META, { reason: "Eye pain" })).not.toContain("Spanish");
  });
});
