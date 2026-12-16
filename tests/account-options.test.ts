import { describe, expect, it } from "vitest";
import type { LedgerAccount } from "../src/core";
import { accountOptions } from "../src/pages/account-options";

function acct(
  id: number,
  name: string,
  type: LedgerAccount["type"],
  parent: number | null,
  extra: Partial<LedgerAccount> = {},
): LedgerAccount {
  return {
    id,
    name,
    type,
    subtype: null,
    parent_id: parent,
    placeholder: parent === null,
    system_role: null,
    last4: null,
    gnucash_guid: null,
    archived: false,
    ...extra,
  };
}

const accounts: LedgerAccount[] = [
  acct(1, "Assets", "ASSET", null),
  acct(2, "Expenses", "EXPENSE", null),
  acct(3, "Income", "INCOME", null),
  acct(4, "Liabilities", "LIABILITY", null),
  acct(5, "Equity", "EQUITY", null),
  acct(10, "Zeta Savings", "ASSET", 1),
  acct(11, "Alpha Checking", "ASSET", 1),
  acct(12, "Pocket", "ASSET", 11),
  acct(20, "Groceries", "EXPENSE", 2),
  acct(21, "Old Shop", "EXPENSE", 2, { archived: true }),
  acct(30, "Salary", "INCOME", 3),
  acct(40, "Card", "LIABILITY", 4),
  acct(50, "Opening", "EQUITY", 5),
  acct(60, "Folder", "EXPENSE", 2, { placeholder: true }),
];

describe("accountOptions", () => {
  it("groups in the fixed order, sorts by path, and hints only below a non-root parent", () => {
    const opts = accountOptions(accounts);
    expect(opts.map((o) => o.group)).toEqual([
      "Income",
      "Expenses",
      "Assets",
      "Assets",
      "Assets",
      "Liabilities",
      "Equity",
    ]);
    expect(opts.map((o) => o.label)).toEqual([
      "Salary",
      "Groceries",
      "Alpha Checking",
      "Pocket",
      "Zeta Savings",
      "Card",
      "Opening",
    ]);
    expect(opts.find((o) => o.label === "Pocket")?.hint).toBe("Assets : Alpha Checking");
    expect(opts.find((o) => o.label === "Alpha Checking")).not.toHaveProperty("hint");
  });

  it("leaves out placeholders, archived accounts and the excluded id", () => {
    const labels = (o: ReturnType<typeof accountOptions>) => o.map((x) => x.label);
    expect(labels(accountOptions(accounts))).not.toContain("Folder");
    expect(labels(accountOptions(accounts))).not.toContain("Old Shop");
    expect(labels(accountOptions(accounts, { includeArchived: true }))).toContain("Old Shop");
    expect(labels(accountOptions(accounts, { excludeId: 20 }))).not.toContain("Groceries");
  });

  it("sorts names with locale rules, not code units", () => {
    const list = [
      acct(1, "Assets", "ASSET", null),
      acct(2, "beta", "ASSET", 1),
      acct(3, "Gamma", "ASSET", 1),
      acct(4, "alpha", "ASSET", 1),
    ];
    expect(accountOptions(list).map((o) => o.label)).toEqual(["alpha", "beta", "Gamma"]);
  });
});
