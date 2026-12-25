import { describe, expect, it } from "vitest";
import { lateFeeNotice } from "../../src/core/business/invoice-late-fee";
import type { LateFeeRule } from "../../src/core/business/business-types";

const percent: LateFeeRule = { kind: "percent", value: 150, after_days: 30, source: "business" };
const flat: LateFeeRule = { kind: "flat", value: 2500, after_days: 1, source: "customer" };

describe("lateFeeNotice", () => {
  it("states the percent fee, its amount now and the day it applies", () => {
    const n = lateFeeNotice(percent, "2031-04-10", 100_000, "USD");
    expect(n).toEqual({
      applies_on: "2031-05-10",
      fee_cents: 1500,
      text: "1.5% of the unpaid balance ($15.00 now) is added if unpaid on 2031-05-10 (30 days after the due date).",
    });
  });

  it("states a flat fee with a singular day", () => {
    const n = lateFeeNotice(flat, "2031-04-10", 4_200, "EUR");
    expect(n?.text).toBe(
      "A late fee of EUR 25.00 is added if unpaid on 2031-04-11 (1 day after the due date).",
    );
  });

  it("says 'after the due date' when there are no grace days", () => {
    const n = lateFeeNotice({ ...flat, after_days: 0 }, "2031-04-10", 4_200, "USD");
    expect(n?.text).toBe("A late fee of $25.00 is added if unpaid after the due date.");
  });

  it("is null with no rule, no due date, nothing owed or a zero fee", () => {
    expect(lateFeeNotice({ ...percent, kind: "none" }, "2031-04-10", 1000, "USD")).toBeNull();
    expect(lateFeeNotice(percent, null, 1000, "USD")).toBeNull();
    expect(lateFeeNotice(percent, "2031-04-10", 0, "USD")).toBeNull();
    expect(lateFeeNotice(percent, "2031-04-10", 1, "USD")).toBeNull();
  });
});
