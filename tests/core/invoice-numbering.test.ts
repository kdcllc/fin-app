import { describe, expect, it } from "vitest";
import {
  ValidationError,
  formatInvoiceNumber,
  nextNumberPreview,
  parseNumberSeq,
  validateNumberPattern,
  type Business,
} from "../../src/core";

function business(over: Partial<Business> = {}): Business {
  return {
    number_pattern: "{YYYY}{SEQ:4}",
    next_seq: 53,
    seq_reset_yearly: true,
    seq_year: 2026,
    credit_number_pattern: "CN-{YYYY}{SEQ:4}",
    credit_next_seq: 7,
    credit_seq_year: 2026,
    seq_scope: "business",
    ...over,
  } as Business;
}

describe("validateNumberPattern", () => {
  it.each(["{YYYY}{SEQ:4}", "{SEQ}", "INV-{YY}{MM}-{SEQ:9}", "{CUST}-{SEQ:1}"])(
    "accepts %s",
    (p) => {
      expect(validateNumberPattern(p)).toBeNull();
    },
  );

  it.each([
    "",
    "  ",
    "{YYYY}",
    "{SEQ}{SEQ}",
    "{FOO}{SEQ}",
    "{SEQ:0}",
    "{SEQ:10}",
    "{SEQ:x}",
    "{SEQ}{",
    "}{SEQ}",
    "{yyyy}{SEQ}",
  ])("rejects %j", (p) => {
    expect(validateNumberPattern(p)).toEqual(expect.any(String));
  });
});

describe("formatInvoiceNumber", () => {
  it("formats tokens", () => {
    expect(formatInvoiceNumber("{YYYY}{SEQ:4}", { date: "2026-12-11", seq: 53 })).toBe("20260053");
    expect(formatInvoiceNumber("{YY}{MM}-{SEQ}", { date: "2026-03-01", seq: 7 })).toBe("2603-7");
    expect(
      formatInvoiceNumber("{CUST}/{SEQ:2}", {
        date: "2026-03-01",
        seq: 5,
        customerExternalId: "ACME",
      }),
    ).toBe("ACME/05");
    expect(formatInvoiceNumber("{CUST}{SEQ}", { date: "2026-03-01", seq: 5 })).toBe("5");
  });

  it("does not truncate a sequence longer than the padding", () => {
    expect(formatInvoiceNumber("{SEQ:2}", { date: "2026-01-01", seq: 123 })).toBe("123");
  });
});

describe("formatInvoiceNumber errors", () => {
  it("throws ValidationError with the unchanged message for an invalid pattern", () => {
    const ctx = { date: "2026-01-01", seq: 1 };
    expect(() => formatInvoiceNumber("{BAD}", ctx)).toThrow(ValidationError);
    expect(() => formatInvoiceNumber("{BAD}", ctx)).toThrow(
      validateNumberPattern("{BAD}") as string,
    );
    expect(() => formatInvoiceNumber("no seq", ctx)).toThrow(ValidationError);
  });
});

describe("parseNumberSeq", () => {
  const ctx = { date: "2026-12-11" };

  it("extracts the sequence for a matching number", () => {
    expect(parseNumberSeq("{YYYY}{SEQ:4}", "20260052", ctx)).toBe(52);
  });

  it("rejects the 7-digit legacy number and other mismatches", () => {
    expect(parseNumberSeq("{YYYY}{SEQ:4}", "2026010", ctx)).toBeNull();
    expect(parseNumberSeq("{YYYY}{SEQ:4}", "20250052", ctx)).toBeNull();
    expect(parseNumberSeq("{YYYY}{SEQ:4}", "x20260052", ctx)).toBeNull();
    expect(parseNumberSeq("{YYYY}{SEQ:4}", "20260000", ctx)).toBeNull();
    expect(parseNumberSeq("bad{", "1", ctx)).toBeNull();
  });

  it("round-trips with CUST and literal regex characters", () => {
    const c = { date: "2026-12-11", customerExternalId: "A.B" };
    const n = formatInvoiceNumber("{CUST}+{SEQ}", { ...c, seq: 12 });
    expect(parseNumberSeq("{CUST}+{SEQ}", n, c)).toBe(12);
    expect(parseNumberSeq("{CUST}+{SEQ}", "AxB+12", c)).toBeNull();
  });
});

describe("nextNumberPreview", () => {
  it("uses the stored sequence within the same year", () => {
    expect(nextNumberPreview(business(), "2026-12-11")).toBe("20260053");
  });

  it("resets to 1 in a new year when reset is on", () => {
    expect(nextNumberPreview(business(), "2027-01-02")).toBe("20270001");
  });

  it("keeps the sequence across years when reset is off", () => {
    expect(nextNumberPreview(business({ seq_reset_yearly: false }), "2027-01-02")).toBe("20270053");
  });

  it("uses the credit-note series for credit notes", () => {
    expect(nextNumberPreview(business(), "2026-12-11", "credit_note")).toBe("CN-20260007");
    expect(nextNumberPreview(business(), "2027-12-11", "credit_note")).toBe("CN-20270001");
    expect(
      nextNumberPreview(
        business({ seq_year: 2020, credit_seq_year: 2026 }),
        "2026-05-05",
        "credit_note",
      ),
    ).toBe("CN-20260007");
  });
});
