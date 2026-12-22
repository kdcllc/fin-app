import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONTRIBUTION_KINDS,
  DEFAULT_RETIREMENT_SETTINGS,
  DISTRIBUTION_KINDS,
  LIMIT_KINDS,
  ValidationError,
  formatBp,
  formatBpAsPercent,
  loadRetirementSettings,
  parseTaxRateBp,
  saveRetirementSettings,
  updateTransaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented names and amounts only.
describe("retirement repositories", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function account(
    name: string,
    type: "ASSET" | "INCOME" | "EXPENSE",
    parent?: number,
  ): Promise<number> {
    const role =
      type === "ASSET" ? "root_asset" : type === "INCOME" ? "root_income" : "root_expense";
    const root = parent ?? (await t.repos.ledger.getSystemAccount(role))!.id;
    const r = await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      type,
      root,
    ]);
    return r.lastInsertId;
  }

  async function txn(date: string, splits: [number, number][], memo = "Sample"): Promise<number> {
    const r = await t.db.execute("INSERT INTO transactions (date, memo) VALUES (?, ?)", [
      date,
      memo,
    ]);
    for (const [acct, cents] of splits) {
      await t.db.execute(
        "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?)",
        [r.lastInsertId, acct, cents],
      );
    }
    return r.lastInsertId;
  }

  async function world() {
    const k401 = await account("Sample 401k", "ASSET");
    await t.repos.investmentAccounts.set(k401, { kind: "retirement", retirement_type: "401k" });
    const hsa = await account("Sample HSA", "ASSET");
    await t.repos.investmentAccounts.set(hsa, { kind: "hsa" });
    const checking = await account("Sample Checking", "ASSET");
    const income = await account("Sample Pay", "INCOME");
    return { k401, hsa, checking, income };
  }

  describe("contribution limits", () => {
    it("lists, gets and reports years from the seeds", async () => {
      const all = await t.repos.contributionLimits.list();
      expect(all).toHaveLength(13 + 13 + 12);
      expect(await t.repos.contributionLimits.years()).toEqual([2025, 2026, 2027]);
      const y = await t.repos.contributionLimits.list(2027);
      expect(y).toHaveLength(12);
      expect(y[0].limit_kind).toBe("elective_deferral");
      const ira = await t.repos.contributionLimits.get(2027, "ira");
      expect(ira).toMatchObject({ amount_cents: 750000, edited: false });
      expect(ira!.source_url).not.toBeNull();
      expect(await t.repos.contributionLimits.get(2027, "hsa_catch_up_55")).toBeNull();
    });

    it("F5: set keeps the exact URL and marks edited; a new year has no URL", async () => {
      const urlBefore = (await t.repos.contributionLimits.get(2027, "ira"))?.source_url;
      const edited = await t.repos.contributionLimits.set(2027, "ira", 800000);
      expect(edited).toMatchObject({ amount_cents: 800000, edited: true });
      expect(edited.source_url).toBe(urlBefore);
      expect(urlBefore).toMatch(/^https:\/\/www\.irs\.gov\//);
      const fresh = await t.repos.contributionLimits.set(2031, "ira", 900000);
      expect(fresh).toMatchObject({ source_url: null, edited: true, amount_cents: 900000 });
    });

    it("removes a row", async () => {
      expect(await t.repos.contributionLimits.remove(2027, "ira")).toBe(true);
      expect(await t.repos.contributionLimits.remove(2027, "ira")).toBe(false);
      expect(await t.repos.contributionLimits.get(2027, "ira")).toBeNull();
    });

    it("copies a year once and refuses empty sources", async () => {
      expect(await t.repos.contributionLimits.copyYear(2027, 2031)).toBe(12);
      const copied = await t.repos.contributionLimits.list(2031);
      expect(copied.every((c) => c.edited && c.source_url === null)).toBe(true);
      await expect(t.repos.contributionLimits.copyYear(2027, 2031)).rejects.toThrow(
        ValidationError,
      );
      await expect(t.repos.contributionLimits.copyYear(2040, 2041)).rejects.toThrow(
        ValidationError,
      );
    });

    it("validates input before SQL", async () => {
      const c = t.repos.contributionLimits;
      await expect(c.set(1999, "ira", 1)).rejects.toThrow(ValidationError);
      await expect(c.set(2101, "ira", 1)).rejects.toThrow(ValidationError);
      await expect(c.set(2027.5, "ira", 1)).rejects.toThrow(ValidationError);
      await expect(c.set(2027, "nope" as never, 1)).rejects.toThrow(ValidationError);
      await expect(c.set(2027, "ira", -1)).rejects.toThrow(ValidationError);
      await expect(c.set(2027, "ira", 1.5)).rejects.toThrow(ValidationError);
    });
  });

  describe("tags", () => {
    it("derives the amount from the account's splits", async () => {
      const w = await world();
      const id = await txn("2026-03-01", [
        [w.income, -500000],
        [w.checking, 380000],
        [w.k401, 120000],
      ]);
      const tag = await t.repos.retirementTags.addContribution({
        transaction_id: id,
        account_id: w.k401,
        kind: "employee_deferral",
        tax_year: 2026,
      });
      expect(tag).toMatchObject({ kind: "employee_deferral", tax_year: 2026 });
      const list = await t.repos.retirementTags.listContributions({ accountId: w.k401 });
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ amount_cents: 120000, date: "2026-03-01", memo: "Sample" });
      expect(await t.repos.retirementTags.netIntoAccount(id, w.k401)).toBe(120000);
      expect(await t.repos.retirementTags.listContributions({ taxYear: 2025 })).toEqual([]);
    });

    it("includes splits on sub-accounts", async () => {
      const w = await world();
      const fund = await account("Sample Fund", "ASSET", w.k401);
      const id = await txn("2026-03-02", [
        [w.checking, -150000],
        [w.k401, 100000],
        [fund, 50000],
      ]);
      await t.repos.retirementTags.addContribution({
        transaction_id: id,
        account_id: w.k401,
        kind: "personal",
        tax_year: 2026,
      });
      const [row] = await t.repos.retirementTags.listContributions();
      expect(row.amount_cents).toBe(150000);
    });

    it("reports a distribution amount as positive money out", async () => {
      const w = await world();
      const id = await txn("2026-04-01", [
        [w.hsa, -25000],
        [w.checking, 25000],
      ]);
      await t.repos.retirementTags.addDistribution({
        transaction_id: id,
        account_id: w.hsa,
        kind: "qualified",
        tax_year: 2026,
      });
      const [row] = await t.repos.retirementTags.listDistributions({ accountId: w.hsa });
      expect(row.amount_cents).toBe(25000);
    });

    it("refuses a second tag for the same transaction and account across tables", async () => {
      const w = await world();
      const id = await txn("2026-04-01", [
        [w.hsa, 1000],
        [w.checking, -1000],
      ]);
      await t.repos.retirementTags.addContribution({
        transaction_id: id,
        account_id: w.hsa,
        kind: "personal",
        tax_year: 2026,
      });
      await expect(
        t.repos.retirementTags.addDistribution({
          transaction_id: id,
          account_id: w.hsa,
          kind: "early",
          tax_year: 2026,
        }),
      ).rejects.toThrow("This transaction is already marked for this account.");
      await expect(
        t.repos.retirementTags.addContribution({
          transaction_id: id,
          account_id: w.hsa,
          kind: "bogus" as never,
          tax_year: 2026,
        }),
      ).rejects.toThrow(ValidationError);
    });

    it("updates and removes tags", async () => {
      const w = await world();
      const id = await txn("2026-04-01", [
        [w.k401, 1000],
        [w.checking, -1000],
      ]);
      const tag = await t.repos.retirementTags.addContribution({
        transaction_id: id,
        account_id: w.k401,
        kind: "personal",
        tax_year: 2026,
      });
      const up = await t.repos.retirementTags.updateContribution(tag.id, {
        kind: "employer",
        tax_year: 2025,
      });
      expect(up).toMatchObject({ kind: "employer", tax_year: 2025 });
      expect(
        await t.repos.retirementTags.updateContribution(9999, { kind: "personal" }),
      ).toBeNull();
      expect(await t.repos.retirementTags.removeContribution(tag.id)).toBe(true);
      expect(await t.repos.retirementTags.removeContribution(tag.id)).toBe(false);
      expect(await t.repos.retirementTags.removeDistribution(1)).toBe(false);
      expect(await t.repos.retirementTags.updateDistribution(1, { kind: "rmd" })).toBeNull();
    });

    it("keeps the tag when the ledger edit keeps the id, and drops it on delete", async () => {
      const w = await world();
      const id = await txn("2026-05-01", [
        [w.k401, 1000],
        [w.checking, -1000],
      ]);
      await t.repos.retirementTags.addContribution({
        transaction_id: id,
        account_id: w.k401,
        kind: "personal",
        tax_year: 2026,
      });
      await t.repos.ledger.replaceTransaction(id, {
        date: "2026-05-01",
        splits: [
          { account_id: w.k401, amount_cents: 2500 },
          { account_id: w.checking, amount_cents: -2500 },
        ],
      });
      const [row] = await t.repos.retirementTags.listContributions();
      expect(row).toMatchObject({ transaction_id: id, amount_cents: 2500 });
      await t.repos.ledger.deleteTransaction(id);
      expect(await t.repos.retirementTags.listContributions()).toEqual([]);
    });

    it("F5: a ledger edit through updateTransaction keeps the tag and the amount follows", async () => {
      const w = await world();
      const id = await txn("2026-05-01", [
        [w.k401, 1000],
        [w.checking, -1000],
      ]);
      await t.repos.retirementTags.addContribution({
        transaction_id: id,
        account_id: w.k401,
        kind: "personal",
        tax_year: 2026,
      });
      await updateTransaction(t.repos.ledger, id, {
        date: "2026-05-01",
        splits: [
          { account_id: w.k401, amount_cents: 4200 },
          { account_id: w.checking, amount_cents: -4200 },
        ],
      });
      const [row] = await t.repos.retirementTags.listContributions();
      expect(row).toMatchObject({ transaction_id: id, amount_cents: 4200 });
    });

    it("F5: a paycheck split on the 401(k) account itself counts toward the tag", async () => {
      const w = await world();
      const id = await txn("2026-05-15", [
        [w.income, -300_000],
        [w.checking, 250_000],
        [w.k401, 50_000],
      ]);
      await t.repos.retirementTags.addContribution({
        transaction_id: id,
        account_id: w.k401,
        kind: "employee_deferral",
        tax_year: 2026,
      });
      const [row] = await t.repos.retirementTags.listContributions({ taxYear: 2026 });
      expect(row.amount_cents).toBe(50_000);
      expect(await t.repos.retirementTags.netIntoAccount(id, w.k401)).toBe(50_000);
    });

    it("F5: a tag for a missing transaction fails on the foreign key and leaves nothing", async () => {
      const w = await world();
      await expect(
        t.repos.retirementTags.addContribution({
          transaction_id: 999_999,
          account_id: w.k401,
          kind: "personal",
          tax_year: 2026,
        }),
      ).rejects.toThrow();
      await expect(
        t.repos.retirementTags.addDistribution({
          transaction_id: 999_999,
          account_id: w.k401,
          kind: "early",
          tax_year: 2026,
        }),
      ).rejects.toThrow();
      expect(await t.repos.retirementTags.listContributions()).toEqual([]);
      expect(await t.repos.retirementTags.listDistributions()).toEqual([]);
    });

    it("reattaches tags to another transaction, skipping existing ones", async () => {
      const w = await world();
      const a = await txn("2026-05-01", [
        [w.k401, 1000],
        [w.checking, -1000],
      ]);
      const b = await txn("2026-05-02", [
        [w.k401, 1000],
        [w.hsa, 500],
        [w.checking, -1500],
      ]);
      await t.repos.retirementTags.addContribution({
        transaction_id: a,
        account_id: w.k401,
        kind: "personal",
        tax_year: 2026,
      });
      await t.repos.retirementTags.addDistribution({
        transaction_id: a,
        account_id: w.hsa,
        kind: "early",
        tax_year: 2026,
      });
      await t.repos.retirementTags.addContribution({
        transaction_id: b,
        account_id: w.hsa,
        kind: "personal",
        tax_year: 2026,
      });
      await t.repos.retirementTags.reattach(b, await t.repos.retirementTags.getForTransaction(a));
      const got = await t.repos.retirementTags.getForTransaction(b);
      expect(got.contributions.map((c) => c.account_id).sort()).toEqual([w.k401, w.hsa].sort());
      expect(got.distributions).toEqual([]);
    });

    it("lists untagged activity within the range and exclusions", async () => {
      const w = await world();
      const other = await account("Sample Brokerage", "ASSET");
      const tagged = await txn("2026-06-01", [
        [w.k401, 1000],
        [w.checking, -1000],
      ]);
      const open = await txn("2026-06-02", [
        [w.k401, -3000],
        [w.checking, 3000],
      ]);
      await txn("2026-06-03", [
        [w.k401, 700],
        [other, -700],
      ]);
      await txn("2025-12-31", [
        [w.k401, 100],
        [w.checking, -100],
      ]);
      await t.repos.retirementTags.addContribution({
        transaction_id: tagged,
        account_id: w.k401,
        kind: "personal",
        tax_year: 2026,
      });
      const rows = await t.repos.retirementTags.listUntagged(w.k401, {
        from: "2026-01-01",
        to: "2026-12-31",
        excludeAccountIds: [other],
      });
      expect(rows).toEqual([
        { transaction_id: open, date: "2026-06-02", memo: "Sample", net_cents: -3000 },
      ]);
      const noExclude = await t.repos.retirementTags.listUntagged(w.k401, {
        from: "2026-06-03",
        to: "2026-06-03",
        excludeAccountIds: [],
      });
      expect(noExclude).toHaveLength(1);
    });
  });

  describe("settings", () => {
    it("round trips and leaves other keys alone", async () => {
      await t.repos.bookSettings.set("other", { a: 1 });
      expect(await loadRetirementSettings(t.repos)).toEqual(DEFAULT_RETIREMENT_SETTINGS);
      const v = {
        assumedTaxRateBp: 2250,
        birthYear: 1980,
        hsaCoverage: { "2026": "family" as const },
      };
      await saveRetirementSettings(t.repos, v);
      expect(await loadRetirementSettings(t.repos)).toEqual(v);
      expect(await t.repos.bookSettings.get("other")).toEqual({ a: 1 });
    });

    it("reads malformed or wrong-version values as defaults", async () => {
      await t.db.execute("INSERT INTO book_settings (key, value) VALUES ('retirement', '{bad')");
      expect(await loadRetirementSettings(t.repos)).toEqual(DEFAULT_RETIREMENT_SETTINGS);
      await t.repos.bookSettings.set("retirement", { version: 2, birthYear: 1980 });
      expect(await loadRetirementSettings(t.repos)).toEqual(DEFAULT_RETIREMENT_SETTINGS);
    });

    it("defaults a bad field and keeps the valid ones", async () => {
      await t.repos.bookSettings.set("retirement", {
        version: 1,
        assumedTaxRateBp: 20000,
        birthYear: 1975,
        hsaCoverage: { "2026": "self", "26": "self", "2027": "solo" },
      });
      expect(await loadRetirementSettings(t.repos)).toEqual({
        assumedTaxRateBp: null,
        birthYear: 1975,
        hsaCoverage: { "2026": "self" },
      });
    });

    it("refuses invalid fields on save", async () => {
      const base = { ...DEFAULT_RETIREMENT_SETTINGS };
      await expect(
        saveRetirementSettings(t.repos, { ...base, assumedTaxRateBp: 10001 }),
      ).rejects.toThrow(ValidationError);
      await expect(
        saveRetirementSettings(t.repos, { ...base, assumedTaxRateBp: 1.5 }),
      ).rejects.toThrow(ValidationError);
      await expect(saveRetirementSettings(t.repos, { ...base, birthYear: 1899 })).rejects.toThrow(
        ValidationError,
      );
      await expect(
        saveRetirementSettings(t.repos, { ...base, hsaCoverage: { "26": "self" } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        saveRetirementSettings(t.repos, { ...base, hsaCoverage: { "2026": "x" as never } }),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe("parseTaxRateBp / formatBp", () => {
    it("parses exact percents", () => {
      expect(parseTaxRateBp("22")).toBe(2200);
      expect(parseTaxRateBp("22.5")).toBe(2250);
      expect(parseTaxRateBp("22.25%")).toBe(2225);
      expect(parseTaxRateBp(" 7 ")).toBe(700);
      expect(parseTaxRateBp("100")).toBe(10000);
      expect(parseTaxRateBp("0")).toBe(0);
    });
    it("refuses bad text", () => {
      for (const bad of ["22.125", "-1", "+5", "1e2", "", "100.01", "abc"]) {
        expect(() => parseTaxRateBp(bad), bad).toThrow(ValidationError);
      }
    });
    it("formats basis points", () => {
      expect(formatBp(2250)).toBe("22.5%");
      expect(formatBp(2200)).toBe("22%");
    });
    it("F1: formatBp gives the same text as formatBpAsPercent for every valid rate", () => {
      for (let bp = 0; bp <= 10_000; bp += 1) expect(formatBp(bp)).toBe(formatBpAsPercent(bp));
    });
    it("F6: formatBp refuses negative and fractional rates", () => {
      for (const bad of [-1, -2250, 22.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => formatBp(bad), String(bad)).toThrow(ValidationError);
      }
    });
    it("F6: saveRetirementSettings refuses a non-object hsaCoverage with ValidationError", async () => {
      const base = { assumedTaxRateBp: null, birthYear: null };
      for (const bad of [null, "x", 5, ["self"]]) {
        await expect(
          saveRetirementSettings(t.repos, { ...base, hsaCoverage: bad as never }),
        ).rejects.toThrow(ValidationError);
      }
    });
  });

  describe("kind lists", () => {
    const sql = readFileSync(
      resolve(__dirname, "../../src-tauri/migrations/0037_retirement.sql"),
      "utf8",
    );
    function inList(re: RegExp): string[] {
      const m = re.exec(sql);
      expect(m).not.toBeNull();
      return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    }
    it("equal the migration CHECK lists", () => {
      expect([...LIMIT_KINDS]).toEqual(inList(/limit_kind IN \(([^)]*)\)/));
      expect([...CONTRIBUTION_KINDS]).toEqual(
        inList(/CREATE TABLE retirement_contributions[\s\S]*?kind IN \(([^)]*)\)/),
      );
      expect([...DISTRIBUTION_KINDS]).toEqual(
        inList(/CREATE TABLE retirement_distributions[\s\S]*?kind IN \(([^)]*)\)/),
      );
    });
  });
});
