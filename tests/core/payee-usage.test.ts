import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  duplicatePayeeGroups,
  payeeIsInUse,
  payeeNameKey,
  payeeUsageText,
  statementNameKey,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

const none = { transactions: 0, bills: 0, recurringBills: 0, insurancePolicies: 0, receipts: 0 };

describe("payeeNameKey", () => {
  it("is the one key: apostrophes join, punctuation and case are ignored", () => {
    expect(payeeNameKey("Wendy's")).toBe(payeeNameKey("WENDYS"));
    expect(payeeNameKey("  Acme,  Store ")).toBe("acme store");
    expect(statementNameKey("Wendy's")).toBe(payeeNameKey("WENDYS"));
  });
});

describe("payeeUsageText", () => {
  it("lists what uses the payee, and says when it can be deleted", () => {
    expect(payeeUsageText({ ...none, transactions: 12, bills: 1, receipts: 2 })).toBe(
      "Used by 12 transactions · 1 bill · 2 receipts",
    );
    expect(payeeUsageText({ ...none, recurringBills: 1, insurancePolicies: 2 })).toBe(
      "Used by 1 recurring bill · 2 insurance policies",
    );
    expect(payeeUsageText(none)).toBe(
      "Not used by any transaction, bill or policy: it can be deleted",
    );
    expect(payeeUsageText({ ...none, receipts: 1 })).toBe(
      "Not used by any transaction, bill or policy: it can be deleted (its 1 receipt will have no payee)",
    );
  });

  it("counts only rows that block a delete as in use", () => {
    expect(payeeIsInUse({ ...none, receipts: 3 })).toBe(false);
    expect(payeeIsInUse({ ...none, insurancePolicies: 1 })).toBe(true);
  });
});

describe("duplicatePayeeGroups", () => {
  it("groups active payees whose names differ only in case, spaces or punctuation", () => {
    const p = (id: number, name: string, archived = false) => ({ id, name, archived });
    const groups = duplicatePayeeGroups([
      p(5, "Blue Heron Cafe."),
      p(2, "Northwind Supply"),
      p(3, "blue  heron cafe"),
      p(4, "Contoso Office"),
      p(6, "CONTOSO OFFICE"),
      p(7, "Contoso Office", true),
      p(8, "Northwind"),
      p(9, "!!!"),
      p(10, "???"),
    ]);
    expect(groups.map((g) => g.map((x) => x.id))).toEqual([
      [3, 5],
      [4, 6],
    ]);
  });
});

describe("payees.usage and payees.unarchive", () => {
  it("counts the rows that refer to a payee, and brings an archived payee back", async () => {
    const payee = await t.repos.payees.insert({ name: "Litware Garage" });
    const card = await t.repos.accounts.insert({ name: "Work Card", kind: "credit" });
    for (const date of ["2026-02-01", "2026-03-01"]) {
      await t.repos.payments.insert({
        payee_id: payee.id,
        account_id: card.id,
        category_id: null,
        date,
        amount_cents: 4_200,
        memo: null,
        source: "manual",
      });
    }
    await t.repos.receipts.insert({
      business_id: null,
      payee_id: payee.id,
      archived_path: "receipts/Personal/2026/r.pdf",
      sha256: "1".repeat(64),
      original_name: "r.pdf",
    });
    expect(await t.repos.payees.usage(payee.id)).toEqual({
      ...none,
      transactions: 2,
      receipts: 1,
    });
    expect(await t.repos.payees.usage(999_999)).toEqual(none);

    await t.repos.payees.archive(payee.id);
    expect((await t.repos.payees.list()).map((p) => p.id)).not.toContain(payee.id);
    expect(await t.repos.payees.unarchive(payee.id)).toBe(true);
    expect((await t.repos.payees.list()).map((p) => p.id)).toContain(payee.id);
    expect(await t.repos.payees.unarchive(999_999)).toBe(false);
  });
});
