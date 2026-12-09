import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PdfLayout } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let accountId: number;

const LAYOUT: PdfLayout = {
  columns: {
    date: [10, 60],
    description: [70, 300],
    amount: [400, 480],
    debit: null,
    credit: null,
    balance: [490, 560],
  },
  date_format: "MM/DD",
  year_hint: "period_end",
  sign: "bank",
  opening_labels: ["Beginning balance"],
  closing_labels: ["Ending balance"],
  period_labels: ["Statement period"],
  skip_patterns: ["^Page \\d+"],
};

beforeEach(async () => {
  t = openTestDb();
  const asset = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  accountId = (
    await t.repos.ledger.insertAccount({
      name: "Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    })
  ).id;
});
afterEach(() => t.close());

describe("PdfLayoutsRepo", () => {
  it("returns null for an unknown fingerprint", async () => {
    expect(await t.repos.pdfLayouts.findByFingerprint("nope")).toBeNull();
  });

  it("round-trips a layout through upsert and findByFingerprint", async () => {
    const saved = await t.repos.pdfLayouts.upsert({
      fingerprint: "fp1",
      account_id: accountId,
      name: "Bank checking",
      layout: LAYOUT,
      source: "layout_ai",
    });
    expect(saved.id).toBeGreaterThan(0);
    const found = await t.repos.pdfLayouts.findByFingerprint("fp1");
    expect(found).toEqual(saved);
    expect(found?.layout).toEqual(LAYOUT);
    expect(found?.source).toBe("layout_ai");
    expect(found?.account_id).toBe(accountId);
    expect(found?.created_at).toBeTruthy();
  });

  it("upserting an existing fingerprint updates in place (one row, same id)", async () => {
    const first = await t.repos.pdfLayouts.upsert({
      fingerprint: "fp1",
      account_id: null,
      name: "Old",
      layout: LAYOUT,
      source: "heuristic",
    });
    const changed: PdfLayout = { ...LAYOUT, sign: "card" };
    const second = await t.repos.pdfLayouts.upsert({
      fingerprint: "fp1",
      account_id: accountId,
      name: "New",
      layout: changed,
      source: "manual",
    });
    expect(second.id).toBe(first.id);
    expect(second.name).toBe("New");
    expect(second.source).toBe("manual");
    expect(second.account_id).toBe(accountId);
    expect(second.layout.sign).toBe("card");
    expect(second.created_at).toBe(first.created_at);
    expect(await t.db.select("SELECT 1 FROM pdf_layouts")).toHaveLength(1);
  });

  it("lists layouts for an account only", async () => {
    await t.repos.pdfLayouts.upsert({
      fingerprint: "a",
      account_id: accountId,
      name: "A",
      layout: LAYOUT,
      source: "manual",
    });
    await t.repos.pdfLayouts.upsert({
      fingerprint: "b",
      account_id: null,
      name: "B",
      layout: LAYOUT,
      source: "manual",
    });
    const list = await t.repos.pdfLayouts.listForAccount(accountId);
    expect(list.map((r) => r.fingerprint)).toEqual(["a"]);
    expect(await t.repos.pdfLayouts.listForAccount(accountId + 999)).toEqual([]);
  });

  it("removes by id and reports whether a row was deleted", async () => {
    const saved = await t.repos.pdfLayouts.upsert({
      fingerprint: "a",
      account_id: null,
      name: "A",
      layout: LAYOUT,
      source: "manual",
    });
    expect(await t.repos.pdfLayouts.remove(saved.id)).toBe(true);
    expect(await t.repos.pdfLayouts.remove(saved.id)).toBe(false);
    expect(await t.repos.pdfLayouts.findByFingerprint("a")).toBeNull();
  });

  it("rejects an invalid source via the schema CHECK", async () => {
    await expect(
      t.repos.pdfLayouts.upsert({
        fingerprint: "x",
        account_id: null,
        name: "X",
        layout: LAYOUT,
        source: "bogus" as never,
      }),
    ).rejects.toThrow();
  });

  it("keeps the layout row but clears account_id when the account is deleted", async () => {
    await t.repos.pdfLayouts.upsert({
      fingerprint: "a",
      account_id: accountId,
      name: "A",
      layout: LAYOUT,
      source: "manual",
    });
    await t.db.execute("DELETE FROM accounts WHERE id = ?", [accountId]);
    expect((await t.repos.pdfLayouts.findByFingerprint("a"))?.account_id).toBeNull();
  });
});
