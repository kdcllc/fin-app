import { describe, expect, it } from "vitest";
import { toIif, IIF_ENCODING_NOTE } from "../../src/core/export";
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

describe("toIif", () => {
  it("flattens mixed-type siblings so a subaccount never differs from its parent", () => {
    const accts: ExportAccount[] = [
      acct(1, "Assets:Checking", "bank", "ASSET"),
      acct(2, "Assets:House", "other_asset", "ASSET"),
      acct(3, "Liabilities:Visa", "credit_card", "LIABILITY"),
      acct(4, "Liabilities:Loan:Car", "other_liability", "LIABILITY"),
      acct(5, "Expenses:Food", "expense", "EXPENSE"),
      acct(6, "Expenses:Fuel", "expense", "EXPENSE"),
    ];
    const tx = (id: number, a: number, b: number) => ({
      id,
      date: "2026-05-01",
      payee: "",
      memo: null,
      checkNumber: null,
      splits: [
        { accountId: a, amountCents: -100, memo: null },
        { accountId: b, amountCents: 100, memo: null },
      ],
    });
    const { text, notes } = toIif({
      accounts: accts,
      skipped: [],
      transactions: [tx(1, 1, 2), tx(2, 3, 5), tx(3, 4, 6)],
    });
    expect(notes).toEqual([
      "Some accounts were written without their parent because QuickBooks needs a subaccount to have its parent's type.",
    ]);
    const lines = text.split("\r\n");
    const accnt = lines.filter((l) => l.startsWith("ACCNT\t"));
    expect(accnt).toEqual(
      [
        "ACCNT\tAssets - Checking\tBANK",
        "ACCNT\tAssets - House\tOCASSET",
        "ACCNT\tExpenses\tEXP",
        "ACCNT\tExpenses:Food\tEXP",
        "ACCNT\tExpenses:Fuel\tEXP",
        "ACCNT\tLiabilities - Loan:Car\tOCLIAB",
        "ACCNT\tLiabilities - Loan\tOCLIAB",
        "ACCNT\tLiabilities - Visa\tCCARD",
      ].sort((x, y) => x.localeCompare(y)),
    );
    expect(lines).toContain("TRNS\tGENERAL JOURNAL\t05/01/2026\tAssets - Checking\t-1.00\t\t\t");
    expect(lines).toContain("SPL\tGENERAL JOURNAL\t05/01/2026\tAssets - House\t1.00\t\t\t");
    expect(lines).toContain(
      "TRNS\tGENERAL JOURNAL\t05/01/2026\tLiabilities - Loan:Car\t-1.00\t\t\t",
    );
    expect(text).not.toMatch(/\tAssets:|\tLiabilities:/);
  });

  it("writes exact output with CRLF and tabs", () => {
    const { text, notes } = toIif(selection);
    expect(notes).toEqual([IIF_ENCODING_NOTE]);
    const t = (...c: string[]) => c.join("\t");
    expect(text.split("\r\n")).toEqual([
      t("!ACCNT", "NAME", "ACCNTTYPE"),
      t("ACCNT", "Assets", "BANK"),
      t("ACCNT", "Assets:Checking", "BANK"),
      t("ACCNT", "Assets:Savings", "BANK"),
      t("ACCNT", "Equity", "EQUITY"),
      t("ACCNT", "Equity:Opening", "EQUITY"),
      t("ACCNT", "Expenses", "EXP"),
      t("ACCNT", "Expenses:Food", "EXP"),
      t("ACCNT", "Expenses:Fuel", "EXP"),
      t("ACCNT", "Income", "INC"),
      t("ACCNT", "Income:Salary", "INC"),
      t("ACCNT", "Liabilities", "CCARD"),
      t("ACCNT", "Liabilities:Visa", "CCARD"),
      t("!TRNS", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "NAME"),
      t("!SPL", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "NAME"),
      "!ENDTRNS",
      t("TRNS", "DEPOSIT", "01/05/2026", "Assets:Checking", "2500.00", "", "Pay", "Acme, Inc"),
      t("SPL", "DEPOSIT", "01/05/2026", "Income:Salary", "-2500.00", "", "Pay", "Acme, Inc"),
      "ENDTRNS",
      t("TRNS", "CHECK", "01/06/2026", "Assets:Checking", "-60.50", "1001", "", "Corner Store"),
      t("SPL", "CHECK", "01/06/2026", "Expenses:Food", "40.50", "1001", "snacks", "Corner Store"),
      t("SPL", "CHECK", "01/06/2026", "Expenses:Fuel", "20.00", "1001", "", "Corner Store"),
      "ENDTRNS",
      t("TRNS", "GENERAL JOURNAL", "01/07/2026", "Assets:Checking", "-100.00", "", "move", ""),
      t("SPL", "GENERAL JOURNAL", "01/07/2026", "Assets:Savings", "100.00", "", "move", ""),
      "ENDTRNS",
      t("TRNS", "GENERAL JOURNAL", "01/08/2026", "Liabilities:Visa", "-0.01", "", "", "Café Bar"),
      t("SPL", "GENERAL JOURNAL", "01/08/2026", "Expenses:Food", "0.01", "", "", "Café Bar"),
      "ENDTRNS",
      "",
    ]);
  });

  it("sanitizes fields, writes list blocks and no encoding note for ASCII", () => {
    const sel: ExportSelection = {
      accounts: [accounts[0], accounts[3]],
      skipped: [],
      transactions: [
        {
          id: 1,
          date: "2026-03-01",
          payee: 'Say "hi"\n\tthere',
          memo: null,
          checkNumber: null,
          splits: [
            { accountId: 1, amountCents: -5, memo: null },
            { accountId: 4, amountCents: 5, memo: null },
          ],
        },
      ],
    };
    const { text, notes } = toIif(sel, {
      lists: [{ header: ["!CUST", "NAME"], rows: [["CUST", "A\tB"]] }],
      notes: ["module note"],
    });
    expect(notes).toEqual(["module note"]);
    const lines = text.split("\r\n");
    expect(lines).toContain("!CUST\tNAME");
    expect(lines).toContain("CUST\tA B");
    expect(lines.indexOf("!CUST\tNAME")).toBeLessThan(
      lines.indexOf("!TRNS\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO\tNAME"),
    );
    expect(text).toContain("\tSay 'hi' there\r\n");
  });

  it("every group sums to zero across a generated set", () => {
    const transactions = Array.from({ length: 60 }, (_, i) => {
      const a = ((i * 37) % 9973) + 1;
      const b = ((i * 11) % 777) + 1;
      return {
        id: i + 1,
        date: "2026-04-01",
        payee: `P${i}`,
        memo: null,
        checkNumber: null,
        splits: [
          { accountId: 1, amountCents: -(a + b), memo: null },
          { accountId: 4, amountCents: a, memo: null },
          { accountId: 5, amountCents: b, memo: null },
        ],
      };
    });
    const { text } = toIif({ accounts, skipped: [], transactions });
    const groups = text.split("ENDTRNS\r\n").slice(1, -1);
    expect(groups.length).toBe(60);
    for (const g of groups) {
      const cents = g
        .split("\r\n")
        .filter(Boolean)
        .map((l) => Math.round(Number(l.split("\t")[4]) * 100));
      expect(cents.reduce((x, y) => x + y, 0)).toBe(0);
    }
  });

  it("throws on an unbalanced transaction", () => {
    expect(() =>
      toIif({
        accounts,
        skipped: [],
        transactions: [
          {
            id: 1,
            date: "2026-01-01",
            payee: "",
            memo: null,
            checkNumber: null,
            splits: [{ accountId: 1, amountCents: 1, memo: null }],
          },
        ],
      }),
    ).toThrow(/balance/);
  });
});
