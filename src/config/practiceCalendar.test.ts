import { describe, expect, it } from "vitest";
import {
  CLOSED_HOLIDAYS_SPOKEN,
  describeClosedHolidays,
  federalHolidaysFor,
  isPracticeClosedHoliday,
  practiceClosedHolidayDays,
  practiceClosedHolidaysFor,
  practiceOpenHolidaysFor,
  spokenDate,
} from "./practiceCalendar";

describe("the practice calendar (Wayne's ruling, 2026-12-09)", () => {
  it("is OPEN on MLK Day, Juneteenth, Columbus Day and Veterans Day", () => {
    expect(practiceOpenHolidaysFor(2026)).toEqual(["2026-01-19", "2026-06-19", "2026-10-12", "2026-11-11"]);
    expect(practiceOpenHolidaysFor(2027)).toEqual(["2027-01-18", "2027-06-18", "2027-10-11", "2027-11-11"]);
    for (const y of [2026, 2027, 2028]) {
      for (const d of practiceOpenHolidaysFor(y)) expect(isPracticeClosedHoliday(d)).toBe(false);
    }
  });

  it("is CLOSED on the rest, Christmas Eve and New Year's Eve included (2027)", () => {
    expect(practiceClosedHolidaysFor(2027)).toEqual([
      "2027-01-01", // New Year's Day
      "2027-02-15", // Presidents' Day
      "2027-05-31", // Memorial Day
      "2027-07-05", // Independence Day, observed (July 4 is a Sunday)
      "2027-09-06", // Labor Day
      "2027-11-25", // Thanksgiving
      "2027-11-26", // day after
      "2027-12-24", // Christmas Eve, and Christmas observed (Dec 25 is a Saturday)
      "2027-12-31", // New Year's Eve, and 2028's New Year's Day observed
    ]);
  });

  it("is CLOSED on the rest in 2026, with the year's last three weeks as named", () => {
    expect(practiceClosedHolidaysFor(2026)).toEqual([
      "2026-01-01", "2026-02-16", "2026-05-25", "2026-07-03", "2026-09-07",
      "2026-11-26", "2026-11-27", "2026-12-24", "2026-12-25", "2026-12-31",
    ]);
  });

  it("never lists the same day twice and never lists an open day as closed", () => {
    for (let y = 2026; y <= 2040; y++) {
      const closed = practiceClosedHolidaysFor(y);
      expect(new Set(closed).size).toBe(closed.length);
      const open = new Set(practiceOpenHolidaysFor(y));
      for (const d of closed) expect(open.has(d)).toBe(false);
      for (const d of closed) expect(d.startsWith(`${y}-`)).toBe(true);
    }
  });

  it("keeps every open day on the federal list, so nothing open is invented", () => {
    for (let y = 2026; y <= 2040; y++) {
      const federal = new Set(federalHolidaysFor(y));
      for (const d of practiceOpenHolidaysFor(y)) expect(federal.has(d)).toBe(true);
    }
  });

  it("names every closed day in the spoken sentence", () => {
    const names = practiceClosedHolidayDays(2027).map((d) => d.label);
    for (const n of names) {
      const phrase = n.startsWith("the Friday after Thanksgiving") ? "Thanksgiving and the Friday after it" : n;
      expect(CLOSED_HOLIDAYS_SPOKEN).toContain(phrase);
    }
  });

  it("speaks dates, never ISO, and skips weekends", () => {
    expect(spokenDate("2027-01-18")).toBe("Monday, January 18, 2027");
    const text = describeClosedHolidays([2027], "2027-01-01");
    expect(text).toContain("Friday, January 1, 2027: New Year's Day");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(text).not.toContain("Martin Luther");
    expect(text).not.toContain("Saturday");
  });
});
