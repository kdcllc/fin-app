import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core";
import {
  checkNumberFromCsvCell,
  checkNumberFromDescription,
  isStorableDigitCheckNumber,
  legacyCleanedForms,
  memoMatchesBook,
  memoToWrite,
  normalizeCheckNumber,
  stripLegacyCheckText,
} from "../../src/core/check-number";

describe("normalizeCheckNumber", () => {
  it("trims, maps empty to null and rejects more than 20 characters", () => {
    expect(normalizeCheckNumber(" 1042 ")).toBe("1042");
    expect(normalizeCheckNumber("  ")).toBeNull();
    expect(normalizeCheckNumber(null)).toBeNull();
    expect(normalizeCheckNumber("1".repeat(20))).toBe("1".repeat(20));
    expect(() => normalizeCheckNumber("1".repeat(21))).toThrow(ValidationError);
  });
  it("accepts only 1-20 digits as storable", () => {
    expect(isStorableDigitCheckNumber("1042")).toBe(true);
    expect(isStorableDigitCheckNumber("10a")).toBe(false);
    expect(isStorableDigitCheckNumber("1".repeat(21))).toBe(false);
  });
});

describe("legacy memo text (R11)", () => {
  it.each([
    ["Check 1042 — Sample", "Sample"],
    ["Check 1042", null],
    ["Sample (#1042)", "Sample"],
    ["(#1042)", null],
    ["Check #1042: Sample", "Check: Sample"],
    ["Bill Pmt -Check #1042", "Bill Pmt -Check"],
  ])("strips %s", (memo, cleaned) => {
    expect(stripLegacyCheckText(memo, "1042")).toBe(cleaned);
    expect(memoMatchesBook(memo, cleaned, "1042")).toBe(true);
    expect(memoToWrite(memo, "1042")).toBe(cleaned);
  });
  it("matches a memo holding two forms against every cleaned form", () => {
    const memo = "Check 14 — x (#14)";
    expect(legacyCleanedForms(memo, "14")).toEqual(["Check 14 — x", "x (#14)"]);
    expect(stripLegacyCheckText(memo, "14")).toBe("Check 14 — x");
    expect(memoMatchesBook(memo, "Check 14 — x", "14")).toBe(true);
    expect(memoMatchesBook(memo, "x (#14)", "14")).toBe(true);
    expect(memoMatchesBook(memo, "x", "14")).toBe(false);
    const qb = "Check #101: paint (#101)";
    expect(memoMatchesBook(qb, "Check #101: paint", "101")).toBe(true);
    expect(memoMatchesBook(qb, "Check: paint (#101)", "101")).toBe(true);
  });

  it("refuses a hand-changed memo and keeps the stored memo when there is no number", () => {
    expect(memoMatchesBook("Check 1042 — Sample", "Other", "1042")).toBe(false);
    expect(memoToWrite("Check 1042 — Sample", null)).toBe("Check 1042 — Sample");
    expect(memoMatchesBook("Check 1042 — Sample", "Sample", null)).toBe(false);
  });
});

describe("checkNumberFromDescription", () => {
  it.each([
    ["CHECK 1042", "1042"],
    ["CHECK : 1042", "1042"],
    ["check 1042", "1042"],
    ["Check #1042", "1042"],
    ["CHECK# 1042", "1042"],
    ["CHECK NO 1042", "1042"],
    ["CHECK NO. 1042", "1042"],
    ["CHECK NUM 1042", "1042"],
    ["CHECK NUMBER: 1042", "1042"],
    ["CHECK NUMBER 1042", "1042"],
    ["CHEQUE 77", "77"],
    ["Cheque #0012", "0012"],
    ["CHK #4821", "4821"],
    ["CHK NO 4821 EXAMPLE STORE", "4821"],
    ["CHK 4821", "4821"],
    ["CHK 4821*", "4821"],
    ["CHECK PAID 1042", "1042"],
    ["CHECK WITHDRAWAL #1042", "1042"],
    ["CHECK 1042 EXAMPLE STORE", "1042"],
    ["CHECK 1042*", "1042"],
    ["CHECK 1042: EXAMPLE STORE", "1042"],
    ["CHECK 1042 - EXAMPLE STORE", "1042"],
    ["CHECK 12345678", "12345678"],
    ["  Check 1042  ", "1042"],
  ])("finds a number in %j", (text, expected) => {
    expect(checkNumberFromDescription(text)).toBe(expected);
  });

  it.each([
    ["CHECK 03/05 EXAMPLE STORE"],
    ["CHECK 45.00 CASHED"],
    ["CHECK 1,250.00"],
    ["CHK 4821 TO SAV 5530"],
    ["CHK 4821 EXAMPLE STORE"],
    ["CHECK 1042 STOP PAYMENT FEE"],
    ["CHECK 0"],
    ["CHECK #0000"],
    ["CHECK 1042 RETURNED"],
    ["CHECK 1042 CHARGE"],
    ["CHECK 1042 STOP PAYMENT"],
    ["CHECK 1042 REVERSAL"],
    ["CHECK 1042 ORDER"],
    ["CHECK 1042 XFER"],
    ["CHECK 1042 ADJUSTMENT"],
    ["CHECK 1042 TRANSFER"],
    ["CHECK 1042 DEPOSIT"],
    ["CHECK21 5"],
    ["CHECKCARD 1042"],
    ["CHECKCARD PURCHASE EXAMPLE STORE 1042"],
    ["CHECK CARD 1042"],
    ["CHECKING 1042"],
    ["CHECKING TRANSFER 1042"],
    ["Check deposit 55"],
    ["EXAMPLE STORE CHECK 1042"],
    ["CHECK 123456789"],
    ["CHECK:1042"],
    ["CHECK"],
    ["CHECK #"],
    ["CHECK NO"],
    ["1042"],
    [""],
  ])("finds no number in %j", (text) => {
    expect(checkNumberFromDescription(text)).toBeNull();
  });

  it("gives no number for null or undefined", () => {
    expect(checkNumberFromDescription(null)).toBeNull();
    expect(checkNumberFromDescription(undefined)).toBeNull();
  });

  it("accepts a description of only digits with bareDigits", () => {
    expect(checkNumberFromDescription("1043*", { bareDigits: true })).toBe("1043");
    expect(checkNumberFromDescription("1043", { bareDigits: true })).toBe("1043");
    expect(checkNumberFromDescription("1043")).toBeNull();
    expect(checkNumberFromDescription("0000*", { bareDigits: true })).toBeNull();
    expect(checkNumberFromDescription("1043 STORE", { bareDigits: true })).toBeNull();
    expect(checkNumberFromDescription("123456789", { bareDigits: true })).toBeNull();
    expect(checkNumberFromDescription("CHECK 1042", { bareDigits: true })).toBe("1042");
  });
});

describe("checkNumberFromCsvCell", () => {
  it("trims, keeps leading zeros, and treats empty, zeros and dashes as none", () => {
    expect(checkNumberFromCsvCell(" 0012 ")).toBe("0012");
    expect(checkNumberFromCsvCell("1042")).toBe("1042");
    expect(checkNumberFromCsvCell("")).toBeNull();
    expect(checkNumberFromCsvCell("   ")).toBeNull();
    expect(checkNumberFromCsvCell("0")).toBeNull();
    expect(checkNumberFromCsvCell("000")).toBeNull();
    expect(checkNumberFromCsvCell("-")).toBeNull();
    expect(checkNumberFromCsvCell("--")).toBeNull();
    expect(checkNumberFromCsvCell("–")).toBeNull();
    expect(checkNumberFromCsvCell("—")).toBeNull();
    expect(checkNumberFromCsvCell("0-")).toBeNull();
    expect(checkNumberFromCsvCell(undefined)).toBeNull();
    expect(checkNumberFromCsvCell("10")).toBe("10");
  });
});
