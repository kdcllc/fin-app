import { describe, expect, it } from "vitest";
import { toQif } from "../../src/core/export";
import { formatCents, formatUsDate } from "../../src/core/export/money";
import type { ExportAccount, ExportSelection } from "../../src/core/export";

const acct = (
  id: number,
  name: string,
  kind: ExportAccount["kind"],
  type: ExportAccount["type"],
): ExportAccount => ({ id, name, kind, type, archived: false });

const accounts: ExportAccount[] = [
  acct(1, "Assets:Checking", "bank", "ASSET"),
  acct(2, "Assets:Savings", "bank", "ASSET"),
  acct(3, "Liabilities:Visa", "credit_card", "LIABILITY"),
  acct(4, "Expenses:Food", "expense", "EXPENSE"),
  acct(5, "Expenses:Fuel", "expense", "EXPENSE"),
  acct(6, "Income:Salary", "income", "INCOME"),
  acct(7, "Equity:Opening", "equity", "EQUITY"),
];

const selection: ExportSelection = {
  accounts,
  skipped: [],
  transactions: [
    {
      id: 1,
      date: "2026-01-05",
      payee: "Acme, Inc",
      memo: "Pay",
      checkNumber: null,
      splits: [
        { accountId: 1, amountCents: 250000, memo: null },
        { accountId: 6, amountCents: -250000, memo: null },
      ],
    },
    {
      id: 2,
      date: "2026-01-06",
      payee: "Corner Store",
      memo: null,
      checkNumber: "1001",
      splits: [
        { accountId: 1, amountCents: -6050, memo: null },
        { accountId: 4, amountCents: 4050, memo: "snacks" },
        { accountId: 5, amountCents: 2000, memo: null },
      ],
    },
    {
      id: 3,
      date: "2026-01-07",
      payee: "",
      memo: "move",
      checkNumber: null,
      splits: [
        { accountId: 1, amountCents: -10000, memo: null },
        { accountId: 2, amountCents: 10000, memo: null },
      ],
    },
    {
      id: 4,
      date: "2026-01-08",
      payee: "Café\tBar",
      memo: null,
      checkNumber: null,
      splits: [
        { accountId: 3, amountCents: -1, memo: null },
        { accountId: 4, amountCents: 1, memo: null },
      ],
    },
  ],
};

describe("money", () => {
  it("formats integer cents", () => {
    expect(formatCents(0)).toBe("0.00");
    expect(formatCents(1)).toBe("0.01");
    expect(formatCents(-1)).toBe("-0.01");
    expect(formatCents(1067391)).toBe("10673.91");
    expect(formatCents(-100)).toBe("-1.00");
    expect(formatCents(9007199254740991)).toBe("90071992547409.91");
    expect(() => formatCents(1.5)).toThrow();
    expect(formatUsDate("2026-01-05")).toBe("01/05/2026");
  });
});

describe("toQif", () => {
  it("writes exact output, transfer once, splits summing to T", () => {
    const { text, notes } = toQif(selection);
    expect(notes).toEqual([]);
    expect(text).toBe(
      [
        "!Option:AutoSwitch",
        "!Account",
        "NAssets:Checking",
        "TBank",
        "^",
        "NAssets:Savings",
        "TBank",
        "^",
        "NLiabilities:Visa",
        "TCCard",
        "^",
        "NEquity:Opening",
        "TOth L",
        "^",
        "!Clear:AutoSwitch",
        "!Type:Cat",
        "NExpenses:Food",
        "E",
        "^",
        "NExpenses:Fuel",
        "E",
        "^",
        "NIncome:Salary",
        "I",
        "^",
        "!Account",
        "NAssets:Checking",
        "TBank",
        "^",
        "!Type:Bank",
        "D01/05/2026",
        "T2500.00",
        "PAcme, Inc",
        "MPay",
        "LIncome:Salary",
        "^",
        "D01/06/2026",
        "T-60.50",
        "PCorner Store",
        "N1001",
        "SExpenses:Food",
        "Esnacks",
        "$-40.50",
        "SExpenses:Fuel",
        "$-20.00",
        "^",
        "D01/07/2026",
        "T-100.00",
        "Mmove",
        "L[Assets:Savings]",
        "^",
        "!Account",
        "NLiabilities:Visa",
        "TCCard",
        "^",
        "!Type:CCard",
        "D01/08/2026",
        "T-0.01",
        "PCafé Bar",
        "LExpenses:Food",
        "^",
        "",
      ].join("\n"),
    );
    // transfer not doubled: no block for Savings
    expect(text.match(/!Type:Bank/g)).toHaveLength(1);
  });

  it("writes equity as Oth L and counts category-only transactions", () => {
    const sel: ExportSelection = {
      accounts,
      skipped: [],
      transactions: [
        {
          id: 9,
          date: "2026-02-01",
          payee: "",
          memo: null,
          checkNumber: null,
          splits: [
            { accountId: 7, amountCents: -500, memo: null },
            { accountId: 1, amountCents: 500, memo: null },
          ],
        },
        {
          id: 10,
          date: "2026-02-02",
          payee: "",
          memo: null,
          checkNumber: null,
          splits: [
            { accountId: 4, amountCents: 100, memo: null },
            { accountId: 6, amountCents: -100, memo: null },
          ],
        },
      ],
    };
    const { text, notes } = toQif(sel);
    expect(text).toContain("NEquity:Opening\nTOth L\n^");
    expect(notes).toHaveLength(1);
  });

  it("throws on an unbalanced transaction", () => {
    const bad: ExportSelection = {
      accounts,
      skipped: [],
      transactions: [
        {
          id: 5,
          date: "2026-01-01",
          payee: "",
          memo: null,
          checkNumber: null,
          splits: [
            { accountId: 1, amountCents: 100, memo: null },
            { accountId: 4, amountCents: -90, memo: null },
          ],
        },
      ],
    };
    expect(() => toQif(bad)).toThrow(/balance/);
  });
});
