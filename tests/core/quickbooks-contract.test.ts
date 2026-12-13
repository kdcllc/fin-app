import { afterEach, describe, expect, it } from "vitest";
import {
  QUICKBOOKS_ROW_OUTCOMES,
  QUICKBOOKS_TYPE_MAP,
  normalizeQuickbooksType,
  type QuickbooksAccountType,
  type QuickbooksRowOutcome,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const LABELS: [string, QuickbooksAccountType][] = [
  ["bank", "bank"],
  ["accounts receivable", "accounts_receivable"],
  ["accounts receivable (a/r)", "accounts_receivable"],
  ["ar", "accounts_receivable"],
  ["other current asset", "other_current_asset"],
  ["other current assets", "other_current_asset"],
  ["ocasset", "other_current_asset"],
  ["fixed asset", "fixed_asset"],
  ["fixed assets", "fixed_asset"],
  ["fixasset", "fixed_asset"],
  ["other asset", "other_asset"],
  ["other assets", "other_asset"],
  ["oasset", "other_asset"],
  ["accounts payable", "accounts_payable"],
  ["accounts payable (a/p)", "accounts_payable"],
  ["ap", "accounts_payable"],
  ["credit card", "credit_card"],
  ["ccard", "credit_card"],
  ["other current liability", "other_current_liability"],
  ["other current liabilities", "other_current_liability"],
  ["ocliab", "other_current_liability"],
  ["long term liability", "long_term_liability"],
  ["long term liabilities", "long_term_liability"],
  ["long-term liabilities", "long_term_liability"],
  ["ltliab", "long_term_liability"],
  ["equity", "equity"],
  ["income", "income"],
  ["inc", "income"],
  ["other income", "other_income"],
  ["exinc", "other_income"],
  ["cost of goods sold", "cost_of_goods_sold"],
  ["cogs", "cost_of_goods_sold"],
  ["expense", "expense"],
  ["expenses", "expense"],
  ["exp", "expense"],
  ["other expense", "other_expense"],
  ["other expenses", "other_expense"],
  ["exexp", "other_expense"],
  ["non-posting", "non_posting"],
  ["nonposting", "non_posting"],
];

describe("normalizeQuickbooksType", () => {
  it.each(LABELS)("maps %j to %s", (label, expected) => {
    expect(normalizeQuickbooksType(label)).toBe(expected);
  });

  it("is case-insensitive, trims and collapses internal whitespace", () => {
    expect(normalizeQuickbooksType("  Other   Current\tAsset ")).toBe("other_current_asset");
    expect(normalizeQuickbooksType("Accounts Receivable (A/R)")).toBe("accounts_receivable");
    expect(normalizeQuickbooksType("OCLIAB")).toBe("other_current_liability");
    expect(normalizeQuickbooksType("Long-Term Liabilities")).toBe("long_term_liability");
  });

  it("maps unrecognized labels to unknown", () => {
    expect(normalizeQuickbooksType("Savings")).toBe("unknown");
    expect(normalizeQuickbooksType("")).toBe("unknown");
  });
});

describe("QUICKBOOKS_ROW_OUTCOMES", () => {
  it("lists the five row outcomes in order", () => {
    const outcomes: readonly QuickbooksRowOutcome[] = QUICKBOOKS_ROW_OUTCOMES;
    expect(outcomes).toEqual(["account", "line", "recognized", "skipped", "unparsed"]);
  });
});

describe("QUICKBOOKS_TYPE_MAP", () => {
  it("maps all 17 QuickBooks account types exactly", () => {
    expect(QUICKBOOKS_TYPE_MAP).toEqual({
      bank: { type: "ASSET", subtype: "bank" },
      accounts_receivable: { type: "ASSET", subtype: null },
      other_current_asset: { type: "ASSET", subtype: null },
      fixed_asset: { type: "ASSET", subtype: null },
      other_asset: { type: "ASSET", subtype: null },
      accounts_payable: { type: "LIABILITY", subtype: null },
      credit_card: { type: "LIABILITY", subtype: "credit_card" },
      other_current_liability: { type: "LIABILITY", subtype: null },
      long_term_liability: { type: "LIABILITY", subtype: "loan" },
      equity: { type: "EQUITY", subtype: null },
      income: { type: "INCOME", subtype: null },
      other_income: { type: "INCOME", subtype: null },
      cost_of_goods_sold: { type: "EXPENSE", subtype: null },
      expense: { type: "EXPENSE", subtype: null },
      other_expense: { type: "EXPENSE", subtype: null },
      non_posting: null,
      unknown: null,
    });
    expect(Object.keys(QUICKBOOKS_TYPE_MAP)).toHaveLength(17);
  });
});

describe("QuickBooks repository and schema (migration 0022)", () => {
  let t: TestDb | undefined;
  afterEach(() => {
    t?.close();
    t = undefined;
  });

  it("exposes repos.quickbooks, also inside withTransaction", async () => {
    t = openTestDb();
    const methods = ["listAccountLinks", "listTxnLinks", "listSplitsInRange", "commitImport"];
    for (const method of methods) {
      expect(typeof (t.repos.quickbooks as unknown as Record<string, unknown>)[method]).toBe(
        "function",
      );
    }
    const inner = await t.repos.withTransaction(async (repos) => repos.quickbooks);
    expect(typeof inner.commitImport).toBe("function");
  });

  it("creates the three provenance tables", async () => {
    t = openTestDb();
    const rows = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'quickbooks%' ORDER BY name",
    );
    expect(rows.map((row) => row.name)).toEqual([
      "quickbooks_import_accounts",
      "quickbooks_import_txns",
      "quickbooks_imports",
    ]);
  });

  it("removes a transaction's quickbooks_import_txns row when the transaction is deleted", async () => {
    t = openTestDb();
    await t.db.execute(
      "INSERT INTO quickbooks_imports (id, mode, file_names) VALUES (1, 'full_history', '[\"book.iif\"]')",
    );
    await t.db.execute("INSERT INTO transactions (id, date, memo) VALUES (7, '2026-01-02', 'qb')");
    await t.db.execute(
      "INSERT INTO quickbooks_import_txns (txn_key, transaction_id, import_id) VALUES ('txn:1', 7, 1)",
    );
    const count = async () =>
      (
        await t!.db.select<{ n: number }>(
          "SELECT COUNT(*) AS n FROM quickbooks_import_txns WHERE txn_key = 'txn:1'",
        )
      )[0].n;
    expect(await count()).toBe(1);
    await t.db.execute("DELETE FROM transactions WHERE id = 7");
    expect(await count()).toBe(0);
  });

  it("rejects an unknown import mode", async () => {
    t = openTestDb();
    await expect(
      t.db.execute("INSERT INTO quickbooks_imports (mode, file_names) VALUES ('other', '[]')"),
    ).rejects.toThrow();
  });
});
