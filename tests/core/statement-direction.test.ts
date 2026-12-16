import { describe, expect, it } from "vitest";
import {
  flipStatementLines,
  sectionDirection,
  writtenSign,
} from "../../src/core/statement-direction";
import type { AccountStatement, StatementLine } from "../../src/core/statement-types";

describe("sectionDirection", () => {
  it.each([
    "Withdrawals",
    "ATM and Cash Withdrawals",
    "ATM",
    "ATM & Debit Card Withdrawals",
    "Debit Card Purchases",
    "Other Debits (continued)",
    "Checks Paid 3",
    "Checks Paid (3)",
    "Payments Made",
    "Electronic Payments",
    "Service Charges & Fees",
    "Fees $12.00",
    "Transfers Out",
    "Withdrawals and Other Subtractions",
    "ATM and Debit Card Subtractions",
    "Other Subtractions",
    "Service Fees",
    "Service Fee",
    "Service Charge",
    "Checks",
    "Checks and Other Debits",
    "Card Purchases",
    "Automatic Withdrawals",
    "Bank Debits",
    "Electronic Debits",
    "Withdrawals - continued",
    "Withdrawals \u2013 Continued",
    "Withdrawals continued",
    "Withdrawals (continued) $40.00",
    "Withdrawals 40.00 - continued",
    "Withdrawals continued 40.00",
    "Withdrawals cont.",
    "Withdrawals - cont. 40.00",
    "Withdrawals 40.00 (cont.)",
  ])("%s is out", (h) => expect(sectionDirection(h)).toBe("out"));

  it.each([
    "Deposits and Additions",
    "DEPOSITS AND OTHER CREDITS",
    "ATM Deposits",
    "Electronic Credits",
    "Interest Paid",
    "Interest",
    "Deposits (Continued)",
    "Bank Credits",
    "Electronic Deposits/Bank Credits",
    "Interest Earned",
    "Transfers In 120.00",
  ])("%s is in", (h) => expect(sectionDirection(h)).toBe("in"));

  it.each(["Deposits and Withdrawals", "Credits & Debits"])("%s is both", (h) =>
    expect(sectionDirection(h)).toBe("both"),
  );

  it.each([
    "Cash Withdrawal Fee Refund",
    "Cash Withdrawals Fees Refund",
    "Withdrawal",
    "Payments",
    "Interest Charged",
    "Continued",
    "Continued Deposits",
    "Transaction Detail",
    "Total Deposits 900.00",
    "Deposits 5 Credits",
    "Deposits 01/05",
    "Other",
    "900.00",
    "",
  ])("%j is not a heading", (h) => expect(sectionDirection(h)).toBeNull());
});

describe("writtenSign", () => {
  it.each([
    ["5.00", "none"],
    ["$1,005.00", "none"],
    ["-5.00", "minus"],
    ["5.00-", "minus"],
    ["(5.00)", "minus"],
    ["5.00 CR", "suffix"],
    ["5.00dr", "suffix"],
  ])("%s is %s", (text, sign) => expect(writtenSign(text)).toBe(sign));
});

describe("flipStatementLines", () => {
  const line = (key: string, cents: number): StatementLine => ({
    line_key: key,
    date: "2031-03-04",
    amount_cents: cents,
    payee: "Invented Shop",
    memo: null,
    check_number: null,
    raw: key,
    direction_uncertain: true,
  });
  const statement: AccountStatement = {
    key: null,
    currency: "USD",
    period_start: null,
    period_end: null,
    ledger_balance: null,
    lines: [line("a", 700), line("b", 900)],
    unparsed: [],
  };

  it("negates only the named lines, keeps their keys and clears the mark", () => {
    const out = flipStatementLines(statement, ["a"]);
    expect(out.lines.map((l) => [l.line_key, l.amount_cents, l.direction_uncertain])).toEqual([
      ["a", -700, undefined],
      ["b", 900, true],
    ]);
    expect(statement.lines[0].amount_cents).toBe(700);
  });
});
