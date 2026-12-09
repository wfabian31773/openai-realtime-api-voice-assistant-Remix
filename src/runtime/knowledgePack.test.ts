import { describe, it, expect } from "vitest";
import { buildKnowledgePack, KNOWLEDGE_PACK_VERSION } from "./knowledgePack";
import { AZUL_VISION_LOCATIONS } from "../config/azulVisionKnowledge";

describe("the knowledge pack every agent knows by heart", () => {
  it("is BYTE-IDENTICAL between calls — a prefix that varies is a prefix that is never cached", () => {
    expect(buildKnowledgePack()).toBe(buildKnowledgePack());
  });

  it("contains nothing volatile: no date, no time, no caller, no lane", () => {
    const pack = buildKnowledgePack();
    // A timestamp anywhere in the prefix would miss the cache on every
    // single call, which is the failure this test exists to catch.
    expect(pack).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
    expect(pack).not.toMatch(/\b\d{1,2}:\d{2}\s?(am|pm)\b/i);
    expect(pack).not.toMatch(/today|current date|right now/i);
  });

  it("carries every office with its address, phone, FAX and hours", () => {
    const pack = buildKnowledgePack();
    for (const loc of AZUL_VISION_LOCATIONS) {
      expect(pack).toContain(loc.address);
      expect(pack).toContain(loc.phone);
      // Fax numbers were named explicitly: an office asking where to send
      // a referral is a routine call, and the shared compact reference
      // drops them.
      expect(pack).toContain(loc.fax);
    }
    expect(pack).toContain(AZUL_VISION_LOCATIONS[0].hours);
  });

  it("tells the agent whose organization it works inside", () => {
    const pack = buildKnowledgePack();
    expect(pack).toContain("Azul Vision");
    expect(pack).toMatch(/eye-care organization/i);
    expect(pack).toMatch(/never a person/i);
  });

  it("names providers and services, so the agent is not guessing at either", () => {
    const pack = buildKnowledgePack();
    expect(pack).toMatch(/OPHTHALMOLOGISTS/);
    expect(pack).toMatch(/OPTOMETRISTS/);
    expect(pack).toMatch(/cataract/i);
    expect(pack).toMatch(/LASIK/);
  });

  it("ends with the accuracy floor — the model must not reconstruct a fact it was not given", () => {
    const pack = buildKnowledgePack();
    expect(pack).toMatch(/do not reconstruct an address/i);
    expect(pack.replace(/\s+/g, " ")).toMatch(
      /saying you do not know is the correct answer/i,
    );
  });

  it("contains no patient data of any kind — it is spoken to whoever dials", () => {
    const pack = buildKnowledgePack();
    expect(pack).not.toMatch(/date of birth|DOB|patient_id|MRN/i);
    expect(pack).not.toMatch(/\b\d{2}\/\d{2}\/\d{4}\b/);
  });

  it("declares a version, so a cache-rate change can be attributed rather than guessed", () => {
    expect(KNOWLEDGE_PACK_VERSION).toMatch(/^v\d+$/);
  });
});

describe("the office holidays in the pack (Wayne's ruling, 2026-12-09)", () => {
  const pack = buildKnowledgePack().replace(/\s+/g, " ");

  it("says plainly the offices are OPEN on MLK Day, Juneteenth, Columbus Day and Veterans Day", () => {
    expect(pack).toMatch(/OPEN at normal hours on Martin Luther King Jr\. Day, Juneteenth, Columbus Day and Veterans Day/);
    expect(pack).toMatch(/We are open on Martin Luther King Jr\. Day, Juneteenth, Columbus Day and Veterans Day/);
  });

  it("lists the closed dates, Christmas Eve and New Year's Eve included, and not MLK Day", () => {
    expect(pack).toContain("Friday, November 27, 2026: the Friday after Thanksgiving (Black Friday)");
    expect(pack).toContain("Thursday, December 24, 2026: Christmas Eve");
    expect(pack).toContain("Thursday, December 31, 2026: New Year's Eve");
    expect(pack).toContain("Friday, January 1, 2027: New Year's Day");
    expect(pack).toContain("Monday, February 15, 2027: Presidents' Day");
    expect(pack).not.toContain("Monday, January 18, 2027");
    expect(pack).not.toContain("Friday, June 18, 2027");
    expect(pack).not.toMatch(/Closed on major holidays/);
  });

  it("forbids calling an appointment impossible for a holiday that is not on the list, and says to look it up", () => {
    expect(pack).toMatch(/Never tell a caller an appointment cannot happen, is cancelled or must be rescheduled because of a holiday unless that exact date is on the list/);
    expect(pack).toMatch(/look the appointment up/);
  });

  it("limits 'unlisted means open' to weekdays from 2026 to 2028 everywhere it is said", () => {
    expect(pack).toMatch(/Between 2026 and 2028, a weekday holiday that is NOT on the list above is a normal business day/);
    expect(pack).toMatch(/A Monday to Friday between 2026 and 2028 that is not on it is open\. Saturdays and Sundays are closed/);
  });

  it("lets a ticket record a weekend closure but not an unlisted holiday closure", () => {
    expect(pack).toMatch(/Never file a ticket that says the office is closed for a holiday unless the date is on the list above\. A ticket may say the office is closed on a Saturday or Sunday/);
  });

  it("asks for confirmation both when the date is unclear and when it is outside the years listed", () => {
    expect(pack).toMatch(/someone confirm when you are not sure of the date itself, or when it is before 2026 or after 2028/);
  });

  it("only calls an unlisted date open when it is a weekday in range; weekends stay closed", () => {
    expect(pack).toMatch(/Monday to Friday between 2026 and 2028 and is not on the list, tell them the office is open/);
    expect(pack).toMatch(/A Saturday or Sunday is closed, holiday or not/);
    expect(pack).toMatch(/before 2026 or after 2028, say someone will confirm/);
  });

  it("is version v2, since its shape changed", () => {
    expect(KNOWLEDGE_PACK_VERSION).toBe("v2");
  });
});
