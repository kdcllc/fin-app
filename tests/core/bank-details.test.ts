import { describe, expect, it } from "vitest";
import {
  BANK_DETAILS_FIELDS,
  EMPTY_BANK_DETAILS,
  bankDetailsFieldsFor,
  isValidRoutingNumber,
  last4FromAccountNumber,
  numbersFromStatementKey,
  parseBankDetails,
  type BankDetailsInput,
} from "../../src/core";

function input(overrides: Partial<BankDetailsInput> = {}): BankDetailsInput {
  return {
    bank_name: "",
    holder_name: "",
    routing_number: "",
    wire_routing_number: "",
    swift_code: "",
    account_number: "",
    phone: "",
    website: "",
    address: "",
    notes: "",
    ...overrides,
  };
}

describe("bankDetailsFieldsFor", () => {
  it("gives bank and savings all ten fields", () => {
    expect(bankDetailsFieldsFor("bank")).toHaveLength(10);
    expect(bankDetailsFieldsFor("savings")).toEqual(bankDetailsFieldsFor("bank"));
  });
  it("drops routing, wire routing and SWIFT for cards and loans", () => {
    for (const subtype of ["credit_card", "loan"] as const) {
      const fields = bankDetailsFieldsFor(subtype);
      expect(fields).toHaveLength(7);
      expect(fields).not.toContain("routing_number");
      expect(fields).not.toContain("wire_routing_number");
      expect(fields).not.toContain("swift_code");
      expect(fields).toContain("account_number");
    }
  });
  it("gives cash and no subtype nothing", () => {
    expect(bankDetailsFieldsFor("cash")).toEqual([]);
    expect(bankDetailsFieldsFor(null)).toEqual([]);
  });
  it("exposes an all-null empty value", () => {
    expect(Object.keys(EMPTY_BANK_DETAILS)).toEqual([...BANK_DETAILS_FIELDS]);
    expect(Object.values(EMPTY_BANK_DETAILS).every((v) => v === null)).toBe(true);
  });
});

describe("isValidRoutingNumber", () => {
  it("accepts a real routing number and rejects a typo", () => {
    expect(isValidRoutingNumber("021000021")).toBe(true);
    expect(isValidRoutingNumber("021000022")).toBe(false);
  });
  it("uses weight 7 on the 2nd, 5th and 8th digits", () => {
    // 3*(1+0+0) + 7*(0+0+0) + (0+0+7) = 10 passes; moving the 1 to digit 2 gives 7+7 = 14 fails.
    expect(isValidRoutingNumber("100000007")).toBe(true);
    expect(isValidRoutingNumber("010000007")).toBe(false);
  });
  it("rejects all zeros, wrong length and non-digits", () => {
    expect(isValidRoutingNumber("000000000")).toBe(false);
    expect(isValidRoutingNumber("02100002")).toBe(false);
    expect(isValidRoutingNumber("0210000210")).toBe(false);
    expect(isValidRoutingNumber("02100002a")).toBe(false);
  });
});

describe("parseBankDetails", () => {
  const all = BANK_DETAILS_FIELDS;

  it("trims text and turns empty into null", () => {
    const { values, errors } = parseBankDetails(input({ bank_name: "  Chase  " }), all);
    expect(errors).toEqual({});
    expect(values.bank_name).toBe("Chase");
    expect(values.holder_name).toBeNull();
  });

  it("reads only the listed fields so others are never cleared", () => {
    const { values, errors } = parseBankDetails(
      input({ bank_name: "Chase", routing_number: "bad" }),
      ["bank_name"],
    );
    expect(values).toEqual({ bank_name: "Chase" });
    expect(errors).toEqual({});
    expect("routing_number" in values).toBe(false);
  });

  it("strips spaces and hyphens from routing, wire routing and account numbers", () => {
    const { values, errors } = parseBankDetails(
      input({
        routing_number: "021-000 021",
        wire_routing_number: " 021000021 ",
        account_number: "12-34 5678",
      }),
      all,
    );
    expect(errors).toEqual({});
    expect(values.routing_number).toBe("021000021");
    expect(values.wire_routing_number).toBe("021000021");
    expect(values.account_number).toBe("12345678");
  });

  it("removes whitespace from SWIFT and upper-cases it", () => {
    const { values, errors } = parseBankDetails(input({ swift_code: " chas us33 " }), all);
    expect(errors).toEqual({});
    expect(values.swift_code).toBe("CHASUS33");
    expect(parseBankDetails(input({ swift_code: "chasus33xxx" }), all).values.swift_code).toBe(
      "CHASUS33XXX",
    );
  });

  it("reports the exact routing errors", () => {
    expect(parseBankDetails(input({ routing_number: "12345" }), all).errors.routing_number).toBe(
      "Enter the 9-digit routing number.",
    );
    expect(
      parseBankDetails(input({ wire_routing_number: "abcdefghi" }), all).errors.wire_routing_number,
    ).toBe("Enter the 9-digit routing number.");
    expect(
      parseBankDetails(input({ routing_number: "021000022" }), all).errors.routing_number,
    ).toBe("This routing number isn't valid. Check for a typo.");
  });

  it("reports the exact SWIFT and account number errors", () => {
    expect(parseBankDetails(input({ swift_code: "ABC123" }), all).errors.swift_code).toBe(
      "A SWIFT code has 8 or 11 letters and numbers.",
    );
    expect(parseBankDetails(input({ swift_code: "ABCDEF1G2H" }), all).errors.swift_code).toBe(
      "A SWIFT code has 8 or 11 letters and numbers.",
    );
    expect(parseBankDetails(input({ account_number: "12_34" }), all).errors.account_number).toBe(
      "Use up to 34 letters and numbers.",
    );
    expect(
      parseBankDetails(input({ account_number: "1".repeat(35) }), all).errors.account_number,
    ).toBe("Use up to 34 letters and numbers.");
    expect(
      parseBankDetails(input({ account_number: "1".repeat(34) }), all).errors.account_number,
    ).toBeUndefined();
  });

  it("enforces the text length limits at the boundary", () => {
    const limits = {
      bank_name: 120,
      holder_name: 120,
      phone: 40,
      address: 500,
      notes: 2000,
    } as const;
    for (const [field, max] of Object.entries(limits) as [keyof typeof limits, number][]) {
      expect(
        parseBankDetails(input({ [field]: "a".repeat(max) }), all).errors[field],
      ).toBeUndefined();
      expect(parseBankDetails(input({ [field]: "a".repeat(max + 1) }), all).errors[field]).toBe(
        `Use ${max} characters or fewer.`,
      );
    }
    const long = `https://example.com/${"a".repeat(300)}`;
    expect(parseBankDetails(input({ website: long }), all).errors.website).toBe(
      "Use 300 characters or fewer.",
    );
    const grows = `c.com/${"a".repeat(290)}`;
    expect(parseBankDetails(input({ website: grows }), all).errors.website).toBe(
      "Use 300 characters or fewer.",
    );
  });

  describe("website", () => {
    const site = (website: string) => parseBankDetails(input({ website }), all);

    it("adds https:// and drops a lone trailing slash", () => {
      expect(site("chase.com").values.website).toBe("https://chase.com");
      expect(site("https://www.chase.com/").values.website).toBe("https://www.chase.com");
      expect(site("http://chase.com/login").values.website).toBe("http://chase.com/login");
      expect(site("chase.com:8080").values.website).toBe("https://chase.com:8080");
    });
    it("rejects other schemes, bad hosts and credentials", () => {
      for (const bad of [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "ftp://chase.com",
        "localhost",
        "https://user:pw@chase.com",
        "https://user@chase.com",
        "not a url",
      ]) {
        const { errors, values } = site(bad);
        expect(errors.website, bad).toBe("Enter a web address, such as chase.com.");
        expect(values.website).toBeUndefined();
      }
    });
  });
});

describe("last4FromAccountNumber", () => {
  it("returns the last four digits after stripping spaces and hyphens", () => {
    expect(last4FromAccountNumber("1234-5678 9012")).toBe("9012");
    expect(last4FromAccountNumber("1234")).toBe("1234");
  });
  it("returns null for short or non-digit endings", () => {
    expect(last4FromAccountNumber("123")).toBeNull();
    expect(last4FromAccountNumber("12345ABCD")).toBeNull();
    expect(last4FromAccountNumber("")).toBeNull();
  });
});

describe("numbersFromStatementKey", () => {
  it("reads a valid routing number and the account number", () => {
    expect(numbersFromStatementKey("ofx:021000021:1234-5678")).toEqual({
      routing_number: "021000021",
      account_number: "12345678",
    });
  });
  it("drops an invalid or empty BANKID but keeps the account number", () => {
    expect(numbersFromStatementKey("ofx:021000022:12345678")).toEqual({
      routing_number: null,
      account_number: "12345678",
    });
    expect(numbersFromStatementKey("ofx::12345678")).toEqual({
      routing_number: null,
      account_number: "12345678",
    });
  });
  it("rejects masked, short, long and non-digit-ending account numbers", () => {
    for (const acct of ["XXXX1234", "xx1234", "****1234", "12*4", "123", "ABCD", "1".repeat(35)]) {
      expect(numbersFromStatementKey(`ofx:021000021:${acct}`), acct).toBeNull();
    }
    expect(numbersFromStatementKey("ofx::x1234")).toEqual({
      routing_number: null,
      account_number: "x1234",
    });
  });
  it("returns null for other key shapes", () => {
    expect(numbersFromStatementKey("csv:abc")).toBeNull();
    expect(numbersFromStatementKey("ofx:021000021")).toBeNull();
    expect(numbersFromStatementKey("")).toBeNull();
  });
});
