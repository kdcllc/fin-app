import { describe, expect, it } from "vitest";
import { formatInvoiceNumber, suggestNumberPattern } from "../../src/core";

const ok = (example: string, date = "2026-07-15") => {
  const r = suggestNumberPattern(example, date);
  if ("error" in r) throw new Error(r.error);
  return r;
};

describe("suggestNumberPattern", () => {
  it.each([
    ["INV-2026-0042", "INV-{YYYY}-{SEQ:4}", 43, "INV-2026-0043"],
    ["20260042", "{YYYY}{SEQ:4}", 43, "20260043"],
    ["2026-07-015", "{YYYY}-{MM}-{SEQ:3}", 16, "2026-07-016"],
    ["202607015", "{YYYY}{MM}{SEQ:3}", 16, "202607016"],
    ["26-118", "{YY}-{SEQ:3}", 119, "26-119"],
    ["#153", "#{SEQ:3}", 154, "#154"],
    ["Q7", "Q{SEQ:1}", 8, "Q8"],
    ["ACME/2026/9/A", "ACME/{YYYY}/{SEQ:1}/A", 10, "ACME/2026/10/A"],
  ])("%s -> %s", (example, pattern, next, nextNumber) => {
    const r = ok(example);
    expect(r.pattern).toBe(pattern);
    expect(r.next_seq).toBe(next);
    expect(r.next_number).toBe(nextNumber);
    // The pattern reproduces the example exactly.
    expect(formatInvoiceNumber(r.pattern, { date: "2026-07-15", seq: next - 1 })).toBe(example);
  });

  it("keeps a year that is not the invoice's as text", () => {
    expect(ok("INV-2019-0042").pattern).toBe("INV-2019-{SEQ:4}");
  });

  it("does not take a month that is not right after the year", () => {
    expect(ok("07-INV-0042").pattern).toBe("07-INV-{SEQ:4}");
  });

  it("explains what changes and what stays", () => {
    const r = ok("INV-2026-0042");
    expect(r.notes).toContain("The year follows each invoice's date.");
    expect(r.notes.some((n) => n.includes("leading zeros"))).toBe(true);
    expect(r.notes.some((n) => n.includes("{CUST}"))).toBe(true);
    expect(ok("20260042").notes.some((n) => n.includes("{CUST}"))).toBe(false);
  });

  it.each([
    ["", "Type one of your existing invoice numbers."],
    ["INV-A", "The number needs digits for its counter, e.g. INV-0042."],
    ["INV-{1}", "The number cannot contain { or }."],
    ["INV-1234567890", "The counter part is too long (at most 9 digits)."],
  ])("rejects %j", (example, error) => {
    expect(suggestNumberPattern(example, "2026-07-15")).toEqual({ error });
  });

  it("needs a valid date", () => {
    expect(suggestNumberPattern("INV-1", "")).toEqual({ error: "Enter the date of that invoice." });
  });
});
