import { describe, expect, it } from "vitest";
import { toQboCsv } from "../../src/core/export";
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

describe("toQboCsv", () => {
  it("writes one row per split in the account, signed from its point of view", () => {
    expect(toQboCsv(selection, 1)).toBe(
      [
        "Date,Description,Amount",
        '01/05/2026,"Acme, Inc",2500.00',
        "01/06/2026,Corner Store,-60.50",
        "01/07/2026,move,-100.00",
        "",
      ].join("\r\n"),
    );
    expect(toQboCsv(selection, 3)).toBe(
      ["Date,Description,Amount", "01/08/2026,Café\tBar,-0.01", ""].join("\r\n"),
    );
  });

  it("quotes quotes and line breaks (RFC 4180)", () => {
    const sel: ExportSelection = {
      accounts: [accounts[0], accounts[3]],
      skipped: [],
      transactions: [
        {
          id: 1,
          date: "2026-03-01",
          payee: 'Say "hi"\nnow',
          memo: null,
          checkNumber: null,
          splits: [
            { accountId: 1, amountCents: -5, memo: null },
            { accountId: 4, amountCents: 5, memo: null },
          ],
        },
      ],
    };
    expect(toQboCsv(sel, 1)).toBe(
      'Date,Description,Amount\r\n03/01/2026,"Say ""hi""\nnow",-0.05\r\n',
    );
  });

  it("rejects non bank/card accounts", () => {
    expect(() => toQboCsv(selection, 4)).toThrow(/only bank and credit card/);
    expect(() => toQboCsv(selection, 99)).toThrow();
  });
});
