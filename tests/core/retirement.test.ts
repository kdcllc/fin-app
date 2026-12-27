import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  addHolding,
  afterTaxEstimate,
  allowedContributionKinds,
  checkTaxYear,
  contributionDeadline,
  contributionProgress,
  createBrokerageAccount,
  distributionSummary,
  listRetirementAccounts,
  planTypeOf,
  postTransaction,
  recordBuy,
  recordContribution,
  recordDistribution,
  recordRollover,
  removeContributionTag,
  removeDistributionTag,
  replaceInvestmentTransaction,
  saveRetirementSettings,
  tagContribution,
  tagDistribution,
  taxTreatmentTotals,
  untaggedActivity,
  updateContributionTag,
  updateDistributionTag,
  updateTransaction,
  type BrokerageAccountInput,
  type LedgerAccount,
  type LimitKind,
  type RetirementSettings,
  type Transaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented accounts, limits, birth years and amounts only (CLAUDE.md rule 6).
const SH = 1_000_000;

describe("retirement operations", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function plan(
    name: string,
    retirementType: BrokerageAccountInput["retirementType"],
    kind: BrokerageAccountInput["kind"] = "retirement",
  ) {
    return createBrokerageAccount(t.repos, { name, kind, retirementType });
  }

  async function plain(name: string, role: "root_asset" | "root_expense" = "root_asset") {
    const root = await t.repos.ledger.getSystemAccount(role);
    return t.repos.ledger.insertAccount({
      name,
      type: role === "root_asset" ? "ASSET" : "EXPENSE",
      parent_id: (root as LedgerAccount).id,
    });
  }

  async function settings(patch: Partial<RetirementSettings>) {
    await saveRetirementSettings(t.repos, {
      assumedTaxRateBp: null,
      birthYear: null,
      hsaCoverage: {},
      ...patch,
    });
  }

  function sum(txn: Transaction): number {
    return txn.splits.reduce((s, x) => s + x.amount_cents, 0);
  }

  async function incomeAccounts(): Promise<LedgerAccount[]> {
    const all = await t.repos.ledger.listAccounts();
    return all.filter((a) => a.type === "INCOME" && a.parent_id !== null);
  }

  describe("tax-year rules", () => {
    it("moves the deadline off weekends", () => {
      expect(contributionDeadline(2026)).toBe("2027-04-15");
      expect(contributionDeadline(2025)).toBe("2026-04-15");
      expect(contributionDeadline(2028)).toBe("2029-04-16"); // a Sunday
      expect(contributionDeadline(2033)).toBe("2034-04-17"); // a Saturday
    });

    it("accepts, warns or refuses by kind and date", () => {
      expect(checkTaxYear("personal", "2027-03-01", 2026)).toEqual([]);
      const late = checkTaxYear("personal", "2027-04-20", 2026);
      expect(late).toHaveLength(1);
      expect(late[0]).toBe(
        "This is after the usual deadline for 2026 (April 15, 2027). Keep it only if your deadline was extended.",
      );
      // exactly on the deadline: no warning
      expect(checkTaxYear("personal", "2027-04-15", 2026)).toEqual([]);
      expect(() => checkTaxYear("personal", "2027-03-01", 2025)).toThrow(ValidationError);
      expect(() => checkTaxYear("employee_deferral", "2027-01-05", 2026)).toThrow(ValidationError);
      expect(() => checkTaxYear("rollover_in", "2027-01-05", 2026)).toThrow(ValidationError);
      expect(checkTaxYear("employer", "2027-06-01", 2026)).toEqual([]);
    });

    it("knows the plan type and the allowed kinds", () => {
      expect(allowedContributionKinds("roth_ira")).toEqual(["personal", "rollover_in"]);
      expect(allowedContributionKinds("sep_ira")).toEqual(["employer", "personal", "rollover_in"]);
      expect(allowedContributionKinds("hsa")).toHaveLength(4);
      const base = {
        account_id: 1,
        tax_treatment: "tax_free" as const,
        institution: null,
        cost_basis_method: "fifo" as const,
      };
      expect(planTypeOf({ ...base, kind: "hsa", retirement_type: null })).toBe("hsa");
      expect(planTypeOf({ ...base, kind: "retirement", retirement_type: "roth_ira" })).toBe(
        "roth_ira",
      );
      expect(planTypeOf({ ...base, kind: "brokerage", retirement_type: null })).toBeNull();
    });
  });

  describe("recording", () => {
    it("records an IRA contribution, a deferral and an employer contribution", async () => {
      const ira = await plan("Sample IRA", "traditional_ira");
      const k = await plan("Sample 401k", "401k");
      const checking = await plain("Sample Checking");
      const r1 = await recordContribution(t.repos, {
        accountId: ira.account.id,
        kind: "personal",
        taxYear: 2031,
        date: "2031-02-10",
        amountCents: 120_000,
        fromAccountId: checking.id,
      });
      expect(r1.warnings).toEqual([]);
      expect(sum(r1.transaction)).toBe(0);
      expect(r1.transaction.memo).toBe("Contribution to Sample IRA");

      // a paycheck with a split into the plan's Cash, tagged afterwards
      const salary = (await plain("Sample Salary")).id;
      const pay = await postTransaction(t.repos.ledger, {
        date: "2031-03-15",
        splits: [
          { account_id: salary, amount_cents: -300_000 },
          { account_id: checking.id, amount_cents: 250_000 },
          { account_id: k.cash.id, amount_cents: 50_000 },
        ],
      });
      const tagged = await tagContribution(t.repos, {
        transactionId: pay.id,
        accountId: k.account.id,
        kind: "employee_deferral",
        taxYear: 2031,
      });
      expect(tagged.tag.kind).toBe("employee_deferral");

      const before = await incomeAccounts();
      expect(before.some((a) => a.name === "Employer Contributions")).toBe(false);
      const match = await recordContribution(t.repos, {
        accountId: k.account.id,
        kind: "employer",
        taxYear: 2031,
        date: "2031-03-31",
        amountCents: 25_000,
      });
      expect(sum(match.transaction)).toBe(0);
      expect(match.transaction.memo).toBe("Employer contribution to Sample 401k");
      const employer = (await incomeAccounts()).find((a) => a.name === "Employer Contributions");
      expect(employer).toBeDefined();
      expect(
        match.transaction.splits.find((s) => s.account_id === employer?.id)?.amount_cents,
      ).toBe(-25_000);

      const listed = await t.repos.retirementTags.listContributions({ taxYear: 2031 });
      expect(listed.map((c) => [c.kind, c.amount_cents])).toEqual([
        ["personal", 120_000],
        ["employee_deferral", 50_000],
        ["employer", 25_000],
      ]);
    });

    it("refuses kinds the plan does not take and bad inputs", async () => {
      const roth = await plan("Sample Roth", "roth_ira");
      const checking = await plain("Sample Checking");
      await expect(
        recordContribution(t.repos, {
          accountId: roth.account.id,
          kind: "employer",
          taxYear: 2031,
          date: "2031-02-10",
          amountCents: 10_000,
        }),
      ).rejects.toThrow(ValidationError);
      await expect(
        recordContribution(t.repos, {
          accountId: roth.account.id,
          kind: "rollover_in",
          taxYear: 2031,
          date: "2031-02-10",
          amountCents: 10_000,
          fromAccountId: checking.id,
        }),
      ).rejects.toThrow(/rollover/);
      await expect(
        recordContribution(t.repos, {
          accountId: roth.account.id,
          kind: "personal",
          taxYear: 2031,
          date: "2031-02-10",
          amountCents: 10_000,
        }),
      ).rejects.toThrow(/Choose the account/);
      await expect(
        recordContribution(t.repos, {
          accountId: roth.account.id,
          kind: "personal",
          taxYear: 2031,
          date: "2031-02-10",
          amountCents: 10_000,
          fromAccountId: roth.cash.id,
        }),
      ).rejects.toThrow(/inside/);
      await expect(
        recordContribution(t.repos, {
          accountId: roth.account.id,
          kind: "personal",
          taxYear: 2031,
          date: "2031-02-10",
          amountCents: 0,
          fromAccountId: checking.id,
        }),
      ).rejects.toThrow(ValidationError);
      expect(await t.repos.retirementTags.listContributions()).toEqual([]);
    });

    it("tag refusals and updates re-check the rules", async () => {
      const ira = await plan("Sample IRA", "traditional_ira");
      const checking = await plain("Sample Checking");
      const other = await plain("Sample Savings");
      const away = await postTransaction(t.repos.ledger, {
        date: "2031-02-01",
        splits: [
          { account_id: checking.id, amount_cents: -5_000 },
          { account_id: other.id, amount_cents: 5_000 },
        ],
      });
      await expect(
        tagContribution(t.repos, {
          transactionId: away.id,
          accountId: ira.account.id,
          kind: "personal",
          taxYear: 2031,
        }),
      ).rejects.toThrow("This transaction doesn't add money to Sample IRA.");

      const r = await recordContribution(t.repos, {
        accountId: ira.account.id,
        kind: "personal",
        taxYear: 2031,
        date: "2031-05-01",
        amountCents: 10_000,
        fromAccountId: checking.id,
      });
      await expect(updateContributionTag(t.repos, r.tag.id, { taxYear: 2029 })).rejects.toThrow(
        ValidationError,
      );
      const up = await updateContributionTag(t.repos, r.tag.id, { taxYear: 2030 });
      expect(up.tag.tax_year).toBe(2030);
      expect(up.warnings.some((w) => w.includes("after the usual deadline for 2030"))).toBe(true);
    });
  });

  describe("progress", () => {
    const L: [LimitKind, number][] = [
      ["elective_deferral", 2_000_000],
      ["elective_catch_up_50", 710_000],
      ["elective_catch_up_60_63", 1_110_000],
      ["deferral_457b", 2_000_000],
      ["ira", 610_000],
      ["ira_catch_up_50", 110_000],
      ["hsa_self", 410_000],
      ["hsa_family", 820_000],
      ["hsa_catch_up_55", 120_000],
      ["annual_additions", 6_000_000],
    ];

    async function setLimits() {
      for (const [kind, cents] of L) await t.repos.contributionLimits.set(2031, kind, cents);
    }

    async function contribute(
      accountId: number,
      kind: "employee_deferral" | "personal" | "employer",
      amountCents: number,
      fromAccountId: number,
      date = "2031-03-01",
    ) {
      return recordContribution(t.repos, {
        accountId,
        kind,
        taxYear: 2031,
        date,
        amountCents,
        fromAccountId,
      });
    }

    function group(p: Awaited<ReturnType<typeof contributionProgress>>, id: string) {
      const g = p.groups.find((x) => x.id === id);
      if (g === undefined) throw new Error(`no group ${id}`);
      return g;
    }

    it("shares one group across 401(k) and Roth 401(k), warns when over, and applies catch-up by age", async () => {
      await setLimits();
      const k = await plan("Sample 401k", "401k");
      const rk = await plan("Sample Roth 401k", "roth_401k");
      const checking = await plain("Sample Checking");
      await contribute(k.account.id, "employee_deferral", 1_500_000, checking.id);
      const over = await contribute(rk.account.id, "employee_deferral", 600_000, checking.id);
      // 2,100,000 against 2,000,000: recorded, with a warning
      expect(over.transaction.id).toBeGreaterThan(0);
      expect(over.warnings.some((w) => w.includes("over the 2031 limit by $1,000.00"))).toBe(true);
      expect(await t.repos.retirementTags.listContributions({ taxYear: 2031 })).toHaveLength(2);

      await settings({ birthYear: 1985 }); // age 46
      let g = group(await contributionProgress(t.repos, 2031), "deferrals_401k");
      expect(g.accountIds.sort()).toEqual([k.account.id, rk.account.id].sort());
      expect(g.contributedCents).toBe(2_100_000);
      expect([g.baseLimitCents, g.catchUpCents, g.limitCents]).toEqual([2_000_000, 0, 2_000_000]);
      expect(g.status).toBe("over");
      expect(g.remainingCents).toBe(0);
      expect(g.percentBp).toBe(10_500n);

      await settings({ birthYear: 1978 }); // age 53: + age-50 catch-up
      g = group(await contributionProgress(t.repos, 2031), "deferrals_401k");
      expect([g.catchUpCents, g.limitCents, g.status]).toEqual([710_000, 2_710_000, "under"]);
      expect(g.remainingCents).toBe(610_000);
      expect(g.percentBp).toBe(7749n); // 2,100,000 x 10,000 / 2,710,000 = 7749.08

      await settings({ birthYear: 1969 }); // age 62: the 60-63 row instead
      g = group(await contributionProgress(t.repos, 2031), "deferrals_401k");
      expect([g.catchUpCents, g.limitCents]).toEqual([1_110_000, 3_110_000]);
      expect(g.percentBp).toBe(6752n); // 6752.41

      await settings({}); // no birth year
      g = group(await contributionProgress(t.repos, 2031), "deferrals_401k");
      expect(g.catchUpCents).toBeNull();
      expect(g.catchUpIfEligibleCents).toBe(710_000);
      expect(g.limitCents).toBe(2_000_000);
      expect(g.message).toContain("if you are 50 or older");
      expect(g.message).toContain("Investments settings, Retirement section)."); // N20: no nested brackets
      expect(g.message).not.toContain("section))");
    });

    it("keeps 457(b), HSA, SEP and per-account additions in their own groups", async () => {
      await setLimits();
      const k = await plan("Sample 401k", "401k");
      const b457 = await plan("Sample 457b", "457b");
      const hsa = await plan("Sample HSA", null, "hsa");
      const sep = await plan("Sample SEP", "sep_ira");
      const checking = await plain("Sample Checking");
      await contribute(k.account.id, "employee_deferral", 1_500_000, checking.id);
      await contribute(k.account.id, "employer", 300_000, checking.id);
      await contribute(b457.account.id, "employee_deferral", 500_000, checking.id);
      await contribute(hsa.account.id, "personal", 300_000, checking.id);
      await contribute(sep.account.id, "employer", 900_000, checking.id);
      await contribute(sep.account.id, "personal", 200_000, checking.id);

      const p = await contributionProgress(t.repos, 2031);
      expect(p.groups.map((g) => g.id)).toEqual([
        "deferrals_401k",
        "deferrals_457b",
        "ira",
        "hsa",
        `additions:${k.account.id}`,
        `additions:${sep.account.id}`,
      ]);
      expect(group(p, "deferrals_401k").contributedCents).toBe(1_500_000);
      const g457 = group(p, "deferrals_457b");
      expect([g457.contributedCents, g457.limitCents, g457.percentBp]).toEqual([
        500_000,
        2_000_000,
        2_500n,
      ]);
      // SEP personal counts toward the IRA group, SEP employer only toward its additions group
      expect(group(p, "ira").contributedCents).toBe(200_000);
      const add = group(p, `additions:${k.account.id}`);
      expect([add.contributedCents, add.limitCents]).toEqual([1_800_000, 6_000_000]);
      expect(add.message).toContain("Estimate");
      expect(group(p, `additions:${sep.account.id}`).contributedCents).toBe(900_000);

      // HSA: coverage unset reads as self-only and says so; family uses the family row
      let h = group(p, "hsa");
      expect(h.limitCents).toBe(410_000);
      expect(h.message).toContain("Coverage not set for 2031; using self-only.");
      await settings({ hsaCoverage: { "2031": "family" }, birthYear: 1969 }); // age 62
      h = group(await contributionProgress(t.repos, 2031), "hsa");
      expect([h.baseLimitCents, h.catchUpCents, h.limitCents]).toEqual([820_000, 120_000, 940_000]);
      await settings({ hsaCoverage: { "2031": "self" }, birthYear: 1978 }); // age 53: below 55
      h = group(await contributionProgress(t.repos, 2031), "hsa");
      expect([h.catchUpCents, h.limitCents]).toEqual([0, 410_000]);
      expect(h.message).not.toContain("Coverage not set");
    });

    it("reports a missing base limit, a missing catch-up row and ignores rollovers", async () => {
      await setLimits();
      await t.repos.contributionLimits.remove(2031, "ira_catch_up_50");
      const a = await plan("Sample IRA A", "traditional_ira");
      const b = await plan("Sample IRA B", "traditional_ira");
      const simple = await plan("Sample SIMPLE", "simple_ira");
      const checking = await plain("Sample Checking");
      await contribute(a.account.id, "personal", 100_000, checking.id);
      await contribute(simple.account.id, "employee_deferral", 100_000, checking.id);
      await recordRollover(t.repos, {
        fromAccountId: a.account.id,
        toAccountId: b.account.id,
        date: "2031-05-01",
        cash: { amountCents: 50_000 },
      });
      await settings({ birthYear: 1978 });
      const p = await contributionProgress(t.repos, 2031);
      const ira = group(p, "ira");
      expect(ira.contributedCents).toBe(100_000); // rollover_in not counted
      expect([ira.catchUpCents, ira.limitCents]).toEqual([0, 610_000]);
      expect(ira.message).toContain("No IRA catch-up limit entered for 2031.");
      const simpleGroup = group(p, "deferrals_simple");
      expect(simpleGroup.status).toBe("no_limit");
      expect(simpleGroup.limitCents).toBeNull();
      expect(simpleGroup.percentBp).toBeNull();
      expect(simpleGroup.message).toBe(
        "No SIMPLE IRA deferrals limit entered for 2031. Add it in Investments settings (Retirement section).",
      );
    });

    it("leaves a tag edited to zero net out and lists it", async () => {
      await setLimits();
      const ira = await plan("Sample IRA", "traditional_ira");
      const checking = await plain("Sample Checking");
      const savings = await plain("Sample Savings");
      const r = await contribute(ira.account.id, "personal", 100_000, checking.id);
      await updateTransaction(t.repos.ledger, r.transaction.id, {
        date: "2031-03-01",
        splits: [
          { account_id: checking.id, amount_cents: -100_000 },
          { account_id: savings.id, amount_cents: 100_000 },
        ],
      });
      const p = await contributionProgress(t.repos, 2031);
      expect(group(p, "ira").contributedCents).toBe(0);
      expect(p.tagWarnings).toHaveLength(1);
      expect(p.tagWarnings[0]).toContain("2031-03-01");
      expect(p.tagWarnings[0]).toContain("Sample IRA");
    });

    it("reads the 2026 seeded limits", async () => {
      const ira = await plan("Sample IRA", "traditional_ira");
      const checking = await plain("Sample Checking");
      await recordContribution(t.repos, {
        accountId: ira.account.id,
        kind: "personal",
        taxYear: 2026,
        date: "2026-04-01",
        amountCents: 100_000,
        fromAccountId: checking.id,
      });
      const g = group(await contributionProgress(t.repos, 2026), "ira");
      expect(g.baseLimitCents).toBe(750_000);
      expect(g.status).toBe("under");
    });

    it("has no groups for a book without retirement accounts", async () => {
      const p = await contributionProgress(t.repos, 2031);
      expect(p.groups).toEqual([]);
      expect(p.tagWarnings).toEqual([]);
    });
  });

  describe("distributions and rollovers", () => {
    async function funded(
      name: string,
      type: BrokerageAccountInput["retirementType"],
      cents = 1_000_000,
    ) {
      const a = await plan(name, type);
      const checking = await plain(`${name} Source`);
      await recordContribution(t.repos, {
        accountId: a.account.id,
        kind: "personal",
        taxYear: 2031,
        date: "2031-01-10",
        amountCents: cents,
        fromAccountId: checking.id,
      });
      return a;
    }

    it("records a qualified withdrawal with withholding as three balanced splits", async () => {
      const k = await funded("Sample 401k", "401k");
      const bank = await plain("Sample Checking");
      const taxes = await plain("Sample Taxes Withheld", "root_expense");
      const r = await recordDistribution(t.repos, {
        accountId: k.account.id,
        kind: "qualified",
        date: "2031-06-01",
        grossCents: 100_000,
        toAccountId: bank.id,
        withholdingCents: 20_000,
        withholdingAccountId: taxes.id,
      });
      expect(r.transaction.splits).toHaveLength(3);
      expect(sum(r.transaction)).toBe(0);
      const by = (id: number) =>
        r.transaction.splits.find((s) => s.account_id === id)?.amount_cents;
      expect([by(k.cash.id), by(bank.id), by(taxes.id)]).toEqual([-100_000, 80_000, 20_000]);
      expect(r.tag).toMatchObject({ kind: "qualified", tax_year: 2031 });
      expect(r.warnings).toEqual([]);
      const summary = await distributionSummary(t.repos, 2031);
      expect(summary).toHaveLength(1);
      expect([summary[0].kind, summary[0].totalCents]).toEqual(["qualified", 100_000]);
    });

    it("tags an early withdrawal, warns on a negative Cash, refuses a rollover kind and bad withholding", async () => {
      const k = await funded("Sample 401k", "401k", 50_000);
      const bank = await plain("Sample Checking");
      const early = await recordDistribution(t.repos, {
        accountId: k.account.id,
        kind: "early",
        date: "2031-06-01",
        grossCents: 80_000,
        toAccountId: bank.id,
      });
      expect(early.tag.kind).toBe("early");
      expect(early.transaction.splits).toHaveLength(2);
      expect(early.warnings).toEqual([
        "Sample 401k Cash would be below zero after this withdrawal.",
      ]);
      await expect(
        recordDistribution(t.repos, {
          accountId: k.account.id,
          kind: "rollover",
          date: "2031-06-02",
          grossCents: 1_000,
          toAccountId: bank.id,
        }),
      ).rejects.toThrow(/rollover/);
      await expect(
        recordDistribution(t.repos, {
          accountId: k.account.id,
          kind: "qualified",
          date: "2031-06-02",
          grossCents: 1_000,
          toAccountId: bank.id,
          withholdingCents: 100,
        }),
      ).rejects.toThrow(/withheld amount/);
      await expect(
        recordDistribution(t.repos, {
          accountId: k.account.id,
          kind: "qualified",
          date: "2031-06-02",
          grossCents: 1_000,
          toAccountId: bank.id,
          withholdingCents: 1_001,
          withholdingAccountId: bank.id,
        }),
      ).rejects.toThrow(ValidationError);
    });

    it("tags a hand-entered withdrawal only when money leaves the account", async () => {
      const k = await funded("Sample 401k", "401k");
      const bank = await plain("Sample Checking");
      const out = await postTransaction(t.repos.ledger, {
        date: "2031-07-01",
        splits: [
          { account_id: k.cash.id, amount_cents: -30_000 },
          { account_id: bank.id, amount_cents: 30_000 },
        ],
      });
      const ok = await tagDistribution(t.repos, {
        transactionId: out.id,
        accountId: k.account.id,
        kind: "rmd",
      });
      expect(ok.tag).toMatchObject({ kind: "rmd", tax_year: 2031 });
      const into = await postTransaction(t.repos.ledger, {
        date: "2031-07-02",
        splits: [
          { account_id: k.cash.id, amount_cents: 1_000 },
          { account_id: bank.id, amount_cents: -1_000 },
        ],
      });
      await expect(
        tagDistribution(t.repos, {
          transactionId: into.id,
          accountId: k.account.id,
          kind: "early",
        }),
      ).rejects.toThrow(ValidationError);
    });

    it("rolls cash between tax-deferred accounts, tagging both and touching no income", async () => {
      const a = await funded("Sample IRA A", "traditional_ira");
      const b = await plan("Sample IRA B", "traditional_ira");
      const incomeBefore = (await incomeAccounts()).length;
      const r = await recordRollover(t.repos, {
        fromAccountId: a.account.id,
        toAccountId: b.account.id,
        date: "2031-05-01",
        cash: { amountCents: 400_000 },
      });
      expect(sum(r.transaction)).toBe(0);
      expect(r.transaction.splits.map((s) => s.account_id).sort()).toEqual(
        [a.cash.id, b.cash.id].sort(),
      );
      expect(r.distributionTag).toMatchObject({ kind: "rollover", account_id: a.account.id });
      expect(r.contributionTag).toMatchObject({ kind: "rollover_in", account_id: b.account.id });
      expect(r.contributionTag.tax_year).toBe(2031);
      expect((await incomeAccounts()).length).toBe(incomeBefore);
    });

    it("rolls units in kind with their lot dates and basis", async () => {
      const a = await funded("Sample IRA A", "traditional_ira");
      const b = await plan("Sample IRA B", "traditional_ira");
      const commodity = await t.repos.commodities.create({
        kind: "stock",
        name: "Example EXA",
        symbol: "EXA",
      });
      const holding = await addHolding(t.repos, a.account.id, commodity.id);
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2031-02-01",
        quantity: 4 * SH,
        costCents: 40_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2031-03-01",
        quantity: 6 * SH,
        costCents: 90_000,
      });
      const r = await recordRollover(t.repos, {
        fromAccountId: a.account.id,
        toAccountId: b.account.id,
        date: "2031-05-01",
        inKind: { holdingAccountId: holding.id, quantity: 10 * SH },
      });
      const dest = (await t.repos.ledger.listAccounts()).find(
        (x) => x.parent_id === b.account.id && x.commodity_id === commodity.id,
      );
      expect(dest).toBeDefined();
      const lots = await t.repos.lots.listByAccount(dest?.id as number);
      expect(lots.map((l) => [l.open_date, l.quantity, l.cost_cents])).toEqual([
        ["2031-02-01", 4 * SH, 40_000],
        ["2031-03-01", 6 * SH, 90_000],
      ]);
      expect(r.distributionTag.kind).toBe("rollover");
      expect(r.contributionTag.kind).toBe("rollover_in");
    });

    it("refuses conversions, HSA to IRA, same account and a missing or double mode", async () => {
      const trad = await funded("Sample Trad", "traditional_ira");
      const roth = await plan("Sample Roth", "roth_ira");
      const hsa = await plan("Sample HSA", null, "hsa");
      const roth2 = await plan("Sample Roth Two", "roth_ira");
      const base = { date: "2031-05-01", cash: { amountCents: 1_000 } };
      await expect(
        recordRollover(t.repos, {
          ...base,
          fromAccountId: trad.account.id,
          toAccountId: roth.account.id,
        }),
      ).rejects.toThrow(/same tax treatment/);
      await expect(
        recordRollover(t.repos, {
          ...base,
          fromAccountId: hsa.account.id,
          toAccountId: roth2.account.id,
        }),
      ).rejects.toThrow(/HSA/);
      await expect(
        recordRollover(t.repos, {
          ...base,
          fromAccountId: trad.account.id,
          toAccountId: trad.account.id,
        }),
      ).rejects.toThrow(ValidationError);
      await expect(
        recordRollover(t.repos, {
          date: "2031-05-01",
          fromAccountId: trad.account.id,
          toAccountId: roth.account.id,
        }),
      ).rejects.toThrow(/either/);
      expect(await t.repos.retirementTags.listDistributions()).toEqual([]);
    });
  });

  describe("edits keep tags", () => {
    it("an in-kind rollover replaced under a new id keeps both tags", async () => {
      const a = await plan("Sample IRA A", "traditional_ira");
      const b = await plan("Sample IRA B", "traditional_ira");
      const checking = await plain("Sample Checking");
      await recordContribution(t.repos, {
        accountId: a.account.id,
        kind: "personal",
        taxYear: 2031,
        date: "2031-01-10",
        amountCents: 100_000,
        fromAccountId: checking.id,
      });
      const commodity = await t.repos.commodities.create({
        kind: "stock",
        name: "Example EXA",
        symbol: "EXA",
      });
      const holding = await addHolding(t.repos, a.account.id, commodity.id);
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2031-02-01",
        quantity: 10 * SH,
        costCents: 50_000,
      });
      const r = await recordRollover(t.repos, {
        fromAccountId: a.account.id,
        toAccountId: b.account.id,
        date: "2031-05-01",
        inKind: { holdingAccountId: holding.id, quantity: 4 * SH },
      });
      // a later transaction keeps the replacement from reusing the deleted row id
      await recordContribution(t.repos, {
        accountId: a.account.id,
        kind: "personal",
        taxYear: 2031,
        date: "2031-06-01",
        amountCents: 1_000,
        fromAccountId: checking.id,
      });
      const replaced = await replaceInvestmentTransaction(
        t.repos,
        r.transaction.id,
        "transfer_in_kind",
        {
          date: "2031-05-02",
          fromHoldingAccountId: holding.id,
          toBrokerageId: b.account.id,
          quantity: 5 * SH,
        },
      );
      expect(replaced.id).not.toBe(r.transaction.id);
      const old = await t.repos.retirementTags.getForTransaction(r.transaction.id);
      expect([old.contributions.length, old.distributions.length]).toEqual([0, 0]);
      const now = await t.repos.retirementTags.getForTransaction(replaced.id);
      expect(now.distributions.map((d) => [d.account_id, d.kind, d.tax_year])).toEqual([
        [a.account.id, "rollover", 2031],
      ]);
      expect(now.contributions.map((d) => [d.account_id, d.kind, d.tax_year])).toEqual([
        [b.account.id, "rollover_in", 2031],
      ]);
    });

    it("a cash rollover edited in the ledger keeps its tags and the amounts follow", async () => {
      const a = await plan("Sample IRA A", "traditional_ira");
      const b = await plan("Sample IRA B", "traditional_ira");
      const r = await recordRollover(t.repos, {
        fromAccountId: a.account.id,
        toAccountId: b.account.id,
        date: "2031-05-01",
        cash: { amountCents: 40_000 },
      });
      await updateTransaction(t.repos.ledger, r.transaction.id, {
        date: "2031-05-01",
        splits: [
          { account_id: a.cash.id, amount_cents: -55_000 },
          { account_id: b.cash.id, amount_cents: 55_000 },
        ],
      });
      const out = await t.repos.retirementTags.listDistributions({ taxYear: 2031 });
      const into = await t.repos.retirementTags.listContributions({ taxYear: 2031 });
      expect(out.map((x) => x.amount_cents)).toEqual([55_000]);
      expect(into.map((x) => x.amount_cents)).toEqual([55_000]);
    });
  });

  describe("F15: tax year follows a date moved across years", () => {
    async function rolled(date: string) {
      const a = await plan("Sample IRA A", "traditional_ira");
      const b = await plan("Sample IRA B", "traditional_ira");
      const c = await plan("Sample IRA C", "traditional_ira");
      const d = await plan("Sample IRA D", "traditional_ira");
      const commodity = await t.repos.commodities.create({
        kind: "stock",
        name: "Example EXA",
        symbol: "EXA",
      });
      const holding = await addHolding(t.repos, a.account.id, commodity.id);
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2026-02-01",
        quantity: 10 * SH,
        costCents: 50_000,
      });
      const r = await recordRollover(t.repos, {
        fromAccountId: a.account.id,
        toAccountId: b.account.id,
        date,
        inKind: { holdingAccountId: holding.id, quantity: 4 * SH },
      });
      const move = (to: string) =>
        replaceInvestmentTransaction(t.repos, r.transaction.id, "transfer_in_kind", {
          date: to,
          fromHoldingAccountId: holding.id,
          toBrokerageId: b.account.id,
          quantity: 4 * SH,
        });
      return { a, b, c, d, r, move };
    }

    it("F15: a personal tag moved from 2026-12-20 to 2027-01-05 becomes 2027", async () => {
      const x = await rolled("2026-12-20");
      await t.repos.retirementTags.addContribution({
        transaction_id: x.r.transaction.id,
        account_id: x.c.account.id,
        kind: "personal",
        tax_year: 2026,
      });
      const moved = await x.move("2027-01-05");
      const now = await t.repos.retirementTags.getForTransaction(moved.id);
      expect(now.contributions.map((c) => [c.account_id, c.kind, c.tax_year]).sort()).toEqual(
        [
          [x.b.account.id, "rollover_in", 2027],
          [x.c.account.id, "personal", 2027],
        ].sort(),
      );
      expect(now.distributions.map((d) => d.tax_year)).toEqual([2027]);
    });

    it("F15: an employee_deferral and a distribution follow the new year too", async () => {
      const x = await rolled("2026-12-20");
      await t.repos.retirementTags.addContribution({
        transaction_id: x.r.transaction.id,
        account_id: x.c.account.id,
        kind: "employee_deferral",
        tax_year: 2026,
      });
      await t.repos.retirementTags.addDistribution({
        transaction_id: x.r.transaction.id,
        account_id: x.d.account.id,
        kind: "early",
        tax_year: 2026,
      });
      const moved = await x.move("2027-01-05");
      const now = await t.repos.retirementTags.getForTransaction(moved.id);
      expect(now.contributions.map((c) => [c.kind, c.tax_year]).sort()).toEqual([
        ["employee_deferral", 2027],
        ["rollover_in", 2027],
      ]);
      expect(now.distributions.map((d) => [d.kind, d.tax_year]).sort()).toEqual([
        ["early", 2027],
        ["rollover", 2027],
      ]);
    });

    it("F15: a same-year edit keeps a prior-year election", async () => {
      const x = await rolled("2027-03-01");
      await t.repos.retirementTags.addContribution({
        transaction_id: x.r.transaction.id,
        account_id: x.c.account.id,
        kind: "personal",
        tax_year: 2026,
      });
      const moved = await x.move("2027-04-01");
      const now = await t.repos.retirementTags.getForTransaction(moved.id);
      expect(now.contributions.find((c) => c.kind === "personal")?.tax_year).toBe(2026);
    });
  });

  describe("follow-ups", () => {
    const LIMITS: [LimitKind, number][] = [
      ["elective_deferral", 2_000_000],
      ["elective_catch_up_50", 710_000],
      ["elective_catch_up_60_63", 1_110_000],
      ["deferral_457b", 2_000_000],
      ["simple_deferral", 1_600_000],
      ["simple_catch_up_50", 350_000],
      ["simple_catch_up_60_63", 520_000],
      ["ira", 610_000],
      ["ira_catch_up_50", 110_000],
      ["annual_additions", 6_000_000],
    ];
    async function limits(skip: LimitKind[] = []) {
      for (const [k, c] of LIMITS) {
        if (!skip.includes(k)) await t.repos.contributionLimits.set(2031, k, c);
      }
    }
    const progressGroup = async (id: string) =>
      (await contributionProgress(t.repos, 2031)).groups.find((g) => g.id === id);

    it("F8: a SEP personal contribution does not repeat the SEP employer over-limit warning", async () => {
      await t.repos.contributionLimits.set(2031, "ira", 610_000);
      await t.repos.contributionLimits.set(2031, "ira_catch_up_50", 110_000);
      await t.repos.contributionLimits.set(2031, "annual_additions", 100_000);
      const sep = await plan("Sample SEP", "sep_ira");
      const checking = await plain("Sample Checking");
      const employer = await recordContribution(t.repos, {
        accountId: sep.account.id,
        kind: "employer",
        taxYear: 2031,
        date: "2031-03-01",
        amountCents: 150_000,
        fromAccountId: checking.id,
      });
      expect(employer.warnings.some((w) => w.includes("employer contributions"))).toBe(true);
      const personal = await recordContribution(t.repos, {
        accountId: sep.account.id,
        kind: "personal",
        taxYear: 2031,
        date: "2031-03-02",
        amountCents: 10_000,
        fromAccountId: checking.id,
      });
      expect(personal.warnings).toEqual([]);
      // tagging and re-tagging filter the same way
      const paid = await postTransaction(t.repos.ledger, {
        date: "2031-04-01",
        splits: [
          { account_id: checking.id, amount_cents: -5_000 },
          { account_id: sep.cash.id, amount_cents: 5_000 },
        ],
      });
      const tagged = await tagContribution(t.repos, {
        transactionId: paid.id,
        accountId: sep.account.id,
        kind: "personal",
        taxYear: 2031,
      });
      expect(tagged.warnings).toEqual([]);
      const moved = await updateContributionTag(t.repos, tagged.tag.id, { kind: "employer" });
      expect(moved.warnings.some((w) => w.includes("employer contributions"))).toBe(true);
    });

    it("F7: finds an investment account that is not a placeholder", async () => {
      await t.repos.contributionLimits.set(2031, "ira", 610_000);
      await t.repos.contributionLimits.set(2031, "ira_catch_up_50", 110_000);
      const root = (await t.repos.ledger.getSystemAccount("root_asset")) as LedgerAccount;
      const acct = await t.repos.ledger.insertAccount({
        name: "Sample Plain IRA",
        type: "ASSET",
        parent_id: root.id,
      });
      expect(acct.placeholder).toBe(false);
      await t.repos.investmentAccounts.set(acct.id, {
        kind: "retirement",
        retirement_type: "traditional_ira",
      });
      const g = await progressGroup("ira");
      expect(g?.accountIds).toEqual([acct.id]);
    });

    it("F9: tagDistribution refuses an unknown kind at runtime", async () => {
      const k = await plan("Sample 401k", "401k");
      const bank = await plain("Sample Checking");
      const out = await postTransaction(t.repos.ledger, {
        date: "2031-07-01",
        splits: [
          { account_id: k.cash.id, amount_cents: -30_000 },
          { account_id: bank.id, amount_cents: 30_000 },
        ],
      });
      await expect(
        tagDistribution(t.repos, {
          transactionId: out.id,
          accountId: k.account.id,
          kind: "bogus" as never,
        }),
      ).rejects.toThrow("Unknown withdrawal type: bogus");
      expect(await t.repos.retirementTags.listDistributions()).toEqual([]);
    });

    it("F9: tags a hand-entered rollover_in and counts it toward no limit", async () => {
      await limits();
      const ira = await plan("Sample IRA", "traditional_ira");
      const bank = await plain("Sample Checking");
      const into = await postTransaction(t.repos.ledger, {
        date: "2031-08-01",
        splits: [
          { account_id: bank.id, amount_cents: -70_000 },
          { account_id: ira.cash.id, amount_cents: 70_000 },
        ],
      });
      const r = await tagContribution(t.repos, {
        transactionId: into.id,
        accountId: ira.account.id,
        kind: "rollover_in",
        taxYear: 2031,
      });
      expect(r.tag).toMatchObject({ kind: "rollover_in", tax_year: 2031 });
      expect((await t.repos.retirementTags.listContributions())[0].amount_cents).toBe(70_000);
      expect((await progressGroup("ira"))?.contributedCents).toBe(0);
      await expect(
        tagContribution(t.repos, {
          transactionId: into.id,
          accountId: ira.account.id,
          kind: "rollover_in",
          taxYear: 2030,
        }),
      ).rejects.toThrow(ValidationError);
    });

    it("F9: updates and removes contribution and distribution tags", async () => {
      const k = await plan("Sample 401k", "401k");
      const bank = await plain("Sample Checking");
      const c = await recordContribution(t.repos, {
        accountId: k.account.id,
        kind: "personal",
        taxYear: 2031,
        date: "2031-02-01",
        amountCents: 10_000,
        fromAccountId: bank.id,
      });
      const d = await recordDistribution(t.repos, {
        accountId: k.account.id,
        kind: "early",
        date: "2031-09-01",
        grossCents: 4_000,
        toAccountId: bank.id,
      });
      const up = await updateDistributionTag(t.repos, d.tag.id, { kind: "qualified" });
      expect(up).toMatchObject({ kind: "qualified", tax_year: 2031 });
      expect((await t.repos.retirementTags.listDistributions())[0].amount_cents).toBe(4_000);
      await expect(updateDistributionTag(t.repos, 99_999, { kind: "rmd" })).rejects.toThrow(
        ValidationError,
      );
      expect(await removeDistributionTag(t.repos, d.tag.id)).toBe(true);
      expect(await removeDistributionTag(t.repos, d.tag.id)).toBe(false);
      expect(await removeContributionTag(t.repos, c.tag.id)).toBe(true);
      expect(await removeContributionTag(t.repos, c.tag.id)).toBe(false);
      expect(await t.repos.retirementTags.listContributions()).toEqual([]);
      expect(await t.repos.retirementTags.listDistributions()).toEqual([]);
    });

    it("F9: a 457(b) with a birth year gets the catch-up", async () => {
      await limits();
      const b = await plan("Sample 457b", "457b");
      const bank = await plain("Sample Checking");
      await recordContribution(t.repos, {
        accountId: b.account.id,
        kind: "employee_deferral",
        taxYear: 2031,
        date: "2031-03-01",
        amountCents: 100_000,
        fromAccountId: bank.id,
      });
      await settings({ birthYear: 1978 }); // age 53
      const g = await progressGroup("deferrals_457b");
      expect([g?.catchUpCents, g?.limitCents]).toEqual([710_000, 2_710_000]);
    });

    it("F9: SIMPLE IRA catch-up uses its own rows, with the 60-63 row at ages 60 to 63", async () => {
      await limits();
      const s = await plan("Sample SIMPLE", "simple_ira");
      const bank = await plain("Sample Checking");
      await recordContribution(t.repos, {
        accountId: s.account.id,
        kind: "employee_deferral",
        taxYear: 2031,
        date: "2031-03-01",
        amountCents: 100_000,
        fromAccountId: bank.id,
      });
      await settings({ birthYear: 1978 }); // 53
      let g = await progressGroup("deferrals_simple");
      expect([g?.catchUpCents, g?.limitCents]).toEqual([350_000, 1_950_000]);
      await settings({ birthYear: 1971 }); // 60
      g = await progressGroup("deferrals_simple");
      expect([g?.catchUpCents, g?.limitCents]).toEqual([520_000, 2_120_000]);
      await settings({ birthYear: 1968 }); // 63
      g = await progressGroup("deferrals_simple");
      expect(g?.catchUpCents).toBe(520_000);
      await settings({ birthYear: 1967 }); // 64: back to the age-50 row
      g = await progressGroup("deferrals_simple");
      expect(g?.catchUpCents).toBe(350_000);
    });

    it("F9: ages 60 to 63 fall back to the age-50 row when no 60-63 row exists", async () => {
      await limits(["elective_catch_up_60_63"]);
      const k = await plan("Sample 401k", "401k");
      const bank = await plain("Sample Checking");
      await recordContribution(t.repos, {
        accountId: k.account.id,
        kind: "employee_deferral",
        taxYear: 2031,
        date: "2031-03-01",
        amountCents: 100_000,
        fromAccountId: bank.id,
      });
      await settings({ birthYear: 1969 }); // 62
      const g = await progressGroup("deferrals_401k");
      expect([g?.catchUpCents, g?.limitCents]).toEqual([710_000, 2_710_000]);
    });

    it("F9: an in-kind rollover posts no income and no cash", async () => {
      const a = await plan("Sample IRA A", "traditional_ira");
      const b = await plan("Sample IRA B", "traditional_ira");
      const commodity = await t.repos.commodities.create({
        kind: "stock",
        name: "Example EXA",
        symbol: "EXA",
      });
      const holding = await addHolding(t.repos, a.account.id, commodity.id);
      await recordBuy(t.repos, {
        holdingAccountId: holding.id,
        date: "2031-02-01",
        quantity: 4 * SH,
        costCents: 40_000,
      });
      const incomeBefore = (await incomeAccounts()).length;
      const cashBefore = await t.repos.ledger.sumSplitsByAccount("2031-12-31");
      const r = await recordRollover(t.repos, {
        fromAccountId: a.account.id,
        toAccountId: b.account.id,
        date: "2031-05-01",
        inKind: { holdingAccountId: holding.id, quantity: 4 * SH },
      });
      expect((await incomeAccounts()).length).toBe(incomeBefore);
      const cashAfter = await t.repos.ledger.sumSplitsByAccount("2031-12-31");
      for (const cash of [a.cash.id, b.cash.id]) {
        expect(cashAfter.find((x) => x.account_id === cash)?.balance_cents ?? 0).toBe(
          cashBefore.find((x) => x.account_id === cash)?.balance_cents ?? 0,
        );
      }
      const income = r.transaction.splits.filter((s) => s.amount_cents !== 0 && s.quantity == null);
      expect(income).toEqual([]);
    });
  });

  describe("untagged activity", () => {
    it("lists untagged money in or out until the deadline and drops it once tagged", async () => {
      const ira = await plan("Sample IRA", "traditional_ira");
      const checking = await plain("Sample Checking");
      const txn = await postTransaction(t.repos.ledger, {
        date: "2031-02-01",
        splits: [
          { account_id: checking.id, amount_cents: -9_000 },
          { account_id: ira.cash.id, amount_cents: 9_000 },
        ],
      });
      const late = await postTransaction(t.repos.ledger, {
        date: "2032-05-01",
        splits: [
          { account_id: checking.id, amount_cents: -1_000 },
          { account_id: ira.cash.id, amount_cents: 1_000 },
        ],
      });
      let rows = await untaggedActivity(t.repos, ira.account.id, 2031);
      expect(rows.map((r) => [r.transaction_id, r.net_cents])).toEqual([[txn.id, 9_000]]);
      expect(late.id).not.toBe(txn.id);
      await tagContribution(t.repos, {
        transactionId: txn.id,
        accountId: ira.account.id,
        kind: "personal",
        taxYear: 2031,
      });
      rows = await untaggedActivity(t.repos, ira.account.id, 2031);
      expect(rows).toEqual([]);
    });
  });

  describe("totals and estimate", () => {
    it("totals every investment account by tax treatment with hand-computed values", async () => {
      const bank = await plain("Sample Checking");
      const brokerage = await createBrokerageAccount(t.repos, {
        name: "Sample Brokerage",
        kind: "brokerage",
      });
      await postTransaction(t.repos.ledger, {
        date: "2031-01-02",
        splits: [
          { account_id: bank.id, amount_cents: -100_000 },
          { account_id: brokerage.cash.id, amount_cents: 100_000 },
        ],
      });
      const priced = await t.repos.commodities.create({
        kind: "stock",
        name: "Example EXA",
        symbol: "EXA",
      });
      const unpriced = await t.repos.commodities.create({
        kind: "stock",
        name: "Example EXB",
        symbol: "EXB",
      });
      const h1 = await addHolding(t.repos, brokerage.account.id, priced.id);
      const h2 = await addHolding(t.repos, brokerage.account.id, unpriced.id);
      await recordBuy(t.repos, {
        holdingAccountId: h1.id,
        date: "2031-01-05",
        quantity: 10 * SH,
        costCents: 50_000,
      });
      await recordBuy(t.repos, {
        holdingAccountId: h2.id,
        date: "2031-01-06",
        quantity: 5 * SH,
        costCents: 20_000,
      });
      // 10 shares at $62.50 = 62,500 cents; the other holding has no price
      await t.repos.prices.upsert({
        commodity_id: priced.id,
        date: "2031-02-01",
        price: 62_500_000,
        source: "manual",
      });
      const k = await plan("Sample 401k", "401k");
      const roth = await plan("Sample Roth", "roth_ira");
      const hsa = await plan("Sample HSA", null, "hsa");
      for (const [acct, cents] of [
        [k, 1_000_000],
        [roth, 250_000],
        [hsa, 40_000],
      ] as const) {
        await postTransaction(t.repos.ledger, {
          date: "2031-01-03",
          splits: [
            { account_id: bank.id, amount_cents: -cents },
            { account_id: acct.cash.id, amount_cents: cents },
          ],
        });
      }
      const totals = await taxTreatmentTotals(t.repos, "2031-03-01");
      // taxable: 100,000 - 50,000 - 20,000 cash + 62,500 priced holding
      expect(totals.taxable).toBe(92_500);
      expect(totals.tax_deferred).toBe(1_000_000);
      expect(totals.tax_free).toBe(290_000);
      expect(totals.unpricedHoldings).toEqual({ taxable: 1, tax_deferred: 0, tax_free: 0 });
      expect(totals.accountCount).toEqual({ taxable: 1, tax_deferred: 1, tax_free: 2 });

      const retirement = await listRetirementAccounts(t.repos, "2031-03-01");
      expect(
        retirement.map((r) => [r.account.name, r.valueCents, r.holdingsValueCents]).sort(),
      ).toEqual([
        ["Sample 401k", 1_000_000, 0],
        ["Sample HSA", 40_000, 0],
        ["Sample Roth", 250_000, 0],
      ]);

      const est = afterTaxEstimate(totals, 2_250);
      expect(est.taxDeferredAfter).toBe(775_000); // 1,000,000 x 7,750 / 10,000
      expect(est.total).toBe(92_500 + 775_000 + 290_000);
      expect(est.isEstimate).toBe(true);
    });

    it("rounds the after-tax estimate half away from zero and refuses bad rates", () => {
      const totals = { taxable: 0, tax_deferred: 123_456_789, tax_free: 0 };
      // 123,456,789 x 7,750 / 10,000 = 95,679,011.475
      expect(afterTaxEstimate(totals, 2_250).taxDeferredAfter).toBe(95_679_011);
      // exactly half: 1 x 5,000 / 10,000 = 0.5 rounds to 1
      expect(afterTaxEstimate({ ...totals, tax_deferred: 1 }, 5_000).taxDeferredAfter).toBe(1);
      expect(afterTaxEstimate(totals, 0).taxDeferredAfter).toBe(123_456_789);
      expect(afterTaxEstimate(totals, 10_000).taxDeferredAfter).toBe(0);
      expect(() => afterTaxEstimate(totals, 10_001)).toThrow(ValidationError);
      expect(() => afterTaxEstimate(totals, -1)).toThrow(ValidationError);
    });
  });
});
