import { describe, expect, it } from "vitest";
import { ageBetween, formatAge, formatDay } from "@/lib/system-age";

const age = (years: number, months: number, days: number) => ({ years, months, days });

describe("system age (TASK-3940)", () => {
  it.each([
    ["2026-02-01", "2026-02-01", age(0, 0, 0)],
    ["2026-02-01", "2026-02-02", age(0, 0, 1)],
    ["2026-02-01", "2026-12-24", age(0, 10, 23)],
    ["2026-02-01", "2027-01-31", age(0, 11, 30)],
    ["2026-02-01", "2027-02-01", age(1, 0, 0)],
    ["2026-12-25", "2029-01-01", age(2, 0, 7)],
    // A month without that day ends on its last one.
    ["2026-01-31", "2026-02-28", age(0, 1, 0)],
    ["2026-01-31", "2026-03-30", age(0, 1, 30)],
    // 29 February: the 28th in a year without one, the 29th in a year with one.
    ["2028-02-29", "2029-02-27", age(0, 11, 29)],
    ["2028-02-29", "2029-02-28", age(1, 0, 0)],
    ["2028-02-29", "2029-03-01", age(1, 0, 1)],
    ["2028-02-29", "2032-02-28", age(3, 11, 30)],
    ["2028-02-29", "2032-02-29", age(4, 0, 0)],
    ["2026-02-28", "2028-02-28", age(2, 0, 0)],
  ])("from %s to %s", (since, today, expected) => {
    expect(ageBetween(since, today)).toEqual(expected);
  });

  it("has no age before the date", () => {
    expect(ageBetween("2026-02-01", "2026-01-31")).toBeNull();
  });

  it("writes the age and the date in the UI's language, without the units that are 0", () => {
    expect(formatAge(age(0, 10, 23), "en")).toBe("10 months, 23 days");
    expect(formatAge(age(1, 0, 1), "en")).toBe("1 year, 1 day");
    expect(formatAge(age(0, 0, 0), "en")).toBe("today");
    expect(formatAge(age(1, 10, 23), "bg")).toBe("1 година, 10 месеца и 23 дни");
    expect(formatDay("2026-02-01", "en-GB")).toBe("1 February 2026");
    expect(formatDay("2026-02-01", "de")).toBe("1. Februar 2026");
  });
});
