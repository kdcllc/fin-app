import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatLocalIsoDate, getRecurringBillSuggestions, localToday } from "../../src/core";
import { defaultYearDateWindow } from "../../src/pages/gnucash/model";
import { openTestDb } from "../support/test-db";

describe("today is the local calendar date, not the UTC one", () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    // 21:30 on 31 December local is already 1 January in UTC.
    vi.setSystemTime(new Date("2026-01-01T02:30:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("localToday and formatLocalIsoDate use the local day", () => {
    expect(localToday()).toBe("2025-12-31");
    expect(formatLocalIsoDate(new Date())).toBe("2025-12-31");
  });

  it("the GnuCash import range stays inside the local year", () => {
    expect(defaultYearDateWindow()).toEqual({ from: "2025-01-01", to: "2025-12-31" });
  });

  it("recurring suggestions look back from the local month", async () => {
    const t = await openTestDb();
    try {
      const list = vi.spyOn(t.repos.payments, "list");
      await getRecurringBillSuggestions(t.repos, { lookbackMonths: 2 });
      expect(list).toHaveBeenCalledWith({ from: "2025-11-01", to: "2025-12-31" });
    } finally {
      await t.close();
    }
  });
});
