import { describe, expect, it } from "vitest";
import { displayDate } from "../src/modules/business/display-date";

describe("displayDate (N4)", () => {
  it("formats a stored ISO date for reading", () => {
    expect(displayDate("2026-03-05")).toBe("Thursday, March 5, 2026");
    expect(displayDate("2026-12-31")).toBe("Thursday, December 31, 2026");
  });

  it("returns anything that is not a valid ISO date unchanged", () => {
    expect(displayDate("")).toBe("");
    expect(displayDate("2026-02-30")).toBe("2026-02-30");
    expect(displayDate("soon")).toBe("soon");
  });
});
