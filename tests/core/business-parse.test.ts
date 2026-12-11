import { describe, expect, it } from "vitest";
import {
  formatBpAsPercent,
  parseMoneyToCents,
  parsePercentToBp,
  parseQuantityToMilli,
} from "../../src/core";

describe("parseMoneyToCents", () => {
  it.each([
    ["1,234.56", 123456],
    ["$1,234.5", 123450],
    ["-5", -500],
    [".07", 7],
    ["0", 0],
    ["-0", 0],
    ["  12 ", 1200],
    ["-$5.25", -525],
  ])("accepts %s", (text, cents) => {
    expect(parseMoneyToCents(text)).toBe(cents);
  });

  it.each(["1.234", "abc", "", "  ", "12a", "1,23.00", ".", "$", "--5", "1e3"])(
    "rejects %j",
    (text) => {
      expect(parseMoneyToCents(text)).toBeNull();
    },
  );
});

describe("parsePercentToBp", () => {
  it.each([
    ["8.25", 825],
    ["0", 0],
    ["100", 10000],
    ["8.5%", 850],
    ["8", 800],
  ])("accepts %s", (text, bp) => {
    expect(parsePercentToBp(text)).toBe(bp);
  });

  it.each(["8.255", "100.01", "101", "-1", "abc", ""])("rejects %j", (text) => {
    expect(parsePercentToBp(text)).toBeNull();
  });
});

describe("parseQuantityToMilli", () => {
  it.each([
    ["2.5", 2500],
    ["1.125", 1125],
    ["3", 3000],
    [".5", 500],
    ["0", 0],
  ])("accepts %s", (text, milli) => {
    expect(parseQuantityToMilli(text)).toBe(milli);
  });

  it.each(["1.2345", "-1", "abc", ""])("rejects %j", (text) => {
    expect(parseQuantityToMilli(text)).toBeNull();
  });
});

describe("formatBpAsPercent", () => {
  it("formats with minimal decimals", () => {
    expect(formatBpAsPercent(825)).toBe("8.25%");
    expect(formatBpAsPercent(800)).toBe("8%");
    expect(formatBpAsPercent(850)).toBe("8.5%");
    expect(formatBpAsPercent(5)).toBe("0.05%");
    expect(formatBpAsPercent(0)).toBe("0%");
  });
});
