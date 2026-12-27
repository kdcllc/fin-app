/** The one list-joining rule (N13): ledger exports it, collections reuses it. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { joinNatural, reconciledLockMessage } from "../../src/core/ledger";

describe("joinNatural", () => {
  it("joins zero, one, two and three items naturally", () => {
    expect(joinNatural([])).toBe("");
    expect(joinNatural(["A"])).toBe("A");
    expect(joinNatural(["A", "B"])).toBe("A and B");
    expect(joinNatural(["A", "B", "C"])).toBe("A, B and C");
  });

  it("is what the reconciled-lock message lists accounts with", () => {
    expect(
      reconciledLockMessage({ date: "2026-01-02", memo: null }, ["A", "B", "C"], "deleted"),
    ).toContain("reconciled in A, B and C and cannot be deleted");
  });

  it("collections has no second copy of the rule", () => {
    const src = readFileSync("src/core/business/collections.ts", "utf8");
    expect(src).not.toMatch(/function joinNatural/);
    expect(src).toMatch(/import \{ joinNatural \} from "\.\.\/ledger"/);
  });
});
