/**
 * Retirement accounts end to end on a real in-memory book: a version 36 book with invented
 * rows is upgraded, then contributions, a rollover, withdrawals and the views are checked
 * against hand-computed numbers. Every name, date, amount and 2031 limit is invented.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  addHolding,
  afterTaxEstimate,
  contributionDeadline,
  contributionProgress,
  createBrokerageAccount,
  deleteTransaction,
  distributionSummary,
  postTransaction,
  recordBuy,
  recordContribution,
  recordDistribution,
  recordRollover,
  recordSell,
  replaceInvestmentTransaction,
  saveRetirementSettings,
  tagContribution,
  taxTreatmentTotals,
  type LedgerAccount,
  type ProgressGroup,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SH = 1_000_000; // 1 share
const PRICE = 1_000_000; // 1 dollar per share

let t: TestDb;
afterEach(() => t.close());

const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;

async function incomeAt(path: string[]): Promise<LedgerAccount> {
  const accounts = await t.repos.ledger.listAccounts();
  let parent = accounts.find((a) => a.system_role === "root_income");
  for (const name of path)
    parent = accounts.find((a) => a.parent_id === parent?.id && a.name === name);
  if (parent === undefined) throw new Error(`no account at ${path.join(" > ")}`);
  return parent;
}

/** Raw (debit-positive) split sum of an account. */
async function raw(accountId: number): Promise<number> {
  const rows = await t.db.select<{ s: number }>(
    "SELECT COALESCE(SUM(amount_cents), 0) AS s FROM splits WHERE account_id = ?",
    [accountId],
  );
  return rows[0].s;
}

async function lotsOf(accountId: number) {
  return (await t.repos.lots.listByAccount(accountId)).map((l) => ({
    open_date: l.open_date,
    quantity: l.quantity,
    cost_cents: l.cost_cents,
  }));
}

const group = (groups: ProgressGroup[], id: string): ProgressGroup => {
  const g = groups.find((x) => x.id === id);
  if (g === undefined) throw new Error(`no progress group ${id}`);
  return g;
};

describe("retirement flow", () => {
  it("upgrades a version 36 book, then contributes, rolls over, withdraws and totals with exact numbers", async () => {
    // A version 36 book: invented checking, salary and withholding accounts, one deposit.
    t = openTestDb({ upToVersion: 36 });
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
         (401, 'Sample Bank Checking', 'ASSET', 'bank', ${root("root_asset")}),
         (402, 'Sample Salary', 'INCOME', NULL, ${root("root_income")}),
         (403, 'Sample Withholding', 'EXPENSE', NULL, ${root("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, source) VALUES (1, '2030-12-05', 'manual')",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 401, 500000), (1, 402, -500000)",
    );
    t.applyRemainingMigrations();
    expect(await raw(401)).toBe(500_000);
    expect(await t.repos.contributionLimits.list(2031)).toEqual([]);

    // Settings: born 1972 (age 59 in 2031), HSA family coverage for 2031; invented 2031 limits.
    await saveRetirementSettings(t.repos, {
      assumedTaxRateBp: null,
      birthYear: 1972,
      hsaCoverage: { "2031": "family" },
    });
    const limits: [Parameters<typeof t.repos.contributionLimits.set>[1], number][] = [
      ["elective_deferral", 2_400_000],
      ["elective_catch_up_50", 800_000],
      ["ira", 700_000],
      ["ira_catch_up_50", 100_000],
      ["hsa_family", 900_000],
      ["hsa_catch_up_55", 100_000],
      ["annual_additions", 7_000_000],
    ];
    for (const [kind, cents] of limits) await t.repos.contributionLimits.set(2031, kind, cents);

    // 1. A 401(k), a Roth IRA, a traditional IRA (tax-deferred) and an HSA.
    const k401 = await createBrokerageAccount(t.repos, {
      name: "Sample 401k",
      kind: "retirement",
      retirementType: "401k",
    });
    const roth = await createBrokerageAccount(t.repos, {
      name: "Sample Roth IRA",
      kind: "retirement",
      retirementType: "roth_ira",
    });
    const trad = await createBrokerageAccount(t.repos, {
      name: "Sample Traditional IRA",
      kind: "retirement",
      retirementType: "traditional_ira",
    });
    const hsa = await createBrokerageAccount(t.repos, { name: "Sample HSA", kind: "hsa" });
    expect(k401.details.tax_treatment).toBe("tax_deferred");
    expect(roth.details.tax_treatment).toBe("tax_free");
    expect(trad.details.tax_treatment).toBe("tax_deferred");
    expect(hsa.details.tax_treatment).toBe("tax_free");

    // 2. A 1,000.00 paycheck deferral from a split paycheck, then tagged; employer 500.00.
    const paycheck = await postTransaction(t.repos.ledger, {
      date: "2031-03-15",
      memo: "Sample paycheck",
      splits: [
        { account_id: 402, amount_cents: -300_000 },
        { account_id: 401, amount_cents: 200_000 },
        { account_id: k401.cash.id, amount_cents: 100_000 },
      ],
    });
    const deferral = await tagContribution(t.repos, {
      transactionId: paycheck.id,
      accountId: k401.account.id,
      kind: "employee_deferral",
      taxYear: 2031,
    });
    expect(deferral.warnings).toEqual([]);
    const employer = await recordContribution(t.repos, {
      accountId: k401.account.id,
      kind: "employer",
      taxYear: 2031,
      date: "2031-03-15",
      amountCents: 50_000,
    });
    expect(employer.warnings).toEqual([]);
    const employerIncome = await incomeAt(["Investments", "Employer Contributions"]);
    expect(await raw(employerIncome.id)).toBe(-50_000);

    // 3. Roth IRA, tax year 2031: 5,000.00 on 2032-02-10 (fine); 4,000.00 on 2032-04-20,
    // after the 2032-04-15 deadline, so it warns but is still saved.
    expect(contributionDeadline(2031)).toBe("2032-04-15");
    const early = await recordContribution(t.repos, {
      accountId: roth.account.id,
      kind: "personal",
      taxYear: 2031,
      date: "2032-02-10",
      amountCents: 500_000,
      fromAccountId: 401,
    });
    expect(early.warnings).toEqual([]);
    const late = await recordContribution(t.repos, {
      accountId: roth.account.id,
      kind: "personal",
      taxYear: 2031,
      date: "2032-04-20",
      amountCents: 400_000,
      fromAccountId: 401,
    });
    expect(late.warnings).toHaveLength(2);
    expect(late.warnings[0]).toContain("after the usual deadline for 2031 (April 15, 2032)");
    // IRA limit 7,000.00 + 1,000.00 = 8,000.00; contributed 9,000.00 -> over by 1,000.00.
    expect(late.warnings[1]).toContain("over the 2031 limit by $1,000.00");
    expect(await raw(roth.cash.id)).toBe(900_000);

    // 4. HSA personal contribution of 3,000.00 (family coverage set for 2031).
    const hsaIn = await recordContribution(t.repos, {
      accountId: hsa.account.id,
      kind: "personal",
      taxYear: 2031,
      date: "2031-06-01",
      amountCents: 300_000,
      fromAccountId: 401,
    });
    expect(hsaIn.warnings).toEqual([]);

    // 5. Progress for 2031.
    const progress = await contributionProgress(t.repos, 2031);
    const deferrals = group(progress.groups, "deferrals_401k");
    // Limit 24,000.00 + 8,000.00 catch-up = 32,000.00; 1,000.00 contributed; 313 bp (312.5 up).
    expect(deferrals).toMatchObject({
      contributedCents: 100_000,
      baseLimitCents: 2_400_000,
      catchUpCents: 800_000,
      limitCents: 3_200_000,
      remainingCents: 3_100_000,
      percentBp: 313n,
      status: "under",
    });
    // Total additions: 1,000.00 + 500.00 against 70,000.00 + 8,000.00; 192 bp (192.3).
    expect(group(progress.groups, `additions:${k401.account.id}`)).toMatchObject({
      contributedCents: 150_000,
      limitCents: 7_800_000,
      remainingCents: 7_650_000,
      percentBp: 192n,
      status: "under",
    });
    expect(group(progress.groups, "ira")).toMatchObject({
      contributedCents: 900_000,
      limitCents: 800_000,
      remainingCents: 0,
      percentBp: 11_250n,
      status: "over",
    });
    // HSA family 9,000.00 + 1,000.00 catch-up (age 59 >= 55) = 10,000.00; 3,000.00 in.
    expect(group(progress.groups, "hsa")).toMatchObject({
      contributedCents: 300_000,
      limitCents: 1_000_000,
      remainingCents: 700_000,
      percentBp: 3_000n,
      status: "under",
    });

    // 6. Buy 10 ABCD for 1,000.00 in the 401(k); sell 4 for 520.00: cost 400.00, gain 120.00.
    const abcd = await t.repos.commodities.create({
      kind: "stock",
      name: "Sample Corp",
      symbol: "ABCD",
    });
    const held = await addHolding(t.repos, k401.account.id, abcd.id);
    await recordBuy(t.repos, {
      holdingAccountId: held.id,
      date: "2031-04-01",
      quantity: 10 * SH,
      costCents: 100_000,
    });
    await recordSell(t.repos, {
      holdingAccountId: held.id,
      date: "2031-07-01",
      quantity: 4 * SH,
      proceedsCents: 52_000,
    });
    const gains = await incomeAt(["Investments", "Retirement Gains"]);
    expect(await raw(gains.id)).toBe(-12_000);
    // Cash: 1,500.00 in - 1,000.00 + 520.00.
    expect(await raw(k401.cash.id)).toBe(102_000);

    // 7. Roll the remaining 6 ABCD over to the traditional IRA in kind.
    const before = await contributionProgress(t.repos, 2031);
    const rolled = await recordRollover(t.repos, {
      fromAccountId: k401.account.id,
      toAccountId: trad.account.id,
      date: "2031-09-01",
      inKind: { holdingAccountId: held.id, quantity: 6 * SH },
    });
    const tradHolding = (await t.repos.ledger.listAccounts()).find(
      (a) => a.parent_id === trad.account.id && a.commodity_id === abcd.id,
    );
    if (tradHolding === undefined) throw new Error("no ABCD holding in the traditional IRA");
    // Lots keep their open date and basis: 6 sh at 600.00.
    expect(await lotsOf(tradHolding.id)).toEqual([
      { open_date: "2031-04-01", quantity: 6 * SH, cost_cents: 60_000 },
    ]);
    expect(await raw(gains.id)).toBe(-12_000);
    expect(await raw(employerIncome.id)).toBe(-50_000);
    expect(rolled.distributionTag).toMatchObject({ kind: "rollover", account_id: k401.account.id });
    expect(rolled.contributionTag).toMatchObject({
      kind: "rollover_in",
      account_id: trad.account.id,
    });
    expect(await contributionProgress(t.repos, 2031)).toEqual(before);

    // Editing the rollover keeps both tags on the new id.
    const replaced = await replaceInvestmentTransaction(
      t.repos,
      rolled.transaction.id,
      "transfer_in_kind",
      {
        date: "2031-09-02",
        fromHoldingAccountId: held.id,
        toBrokerageId: trad.account.id,
        quantity: 6 * SH,
      },
    );
    expect(replaced.date).toBe("2031-09-02");
    const newTags = await t.repos.retirementTags.getForTransaction(replaced.id);
    expect(newTags.contributions).toHaveLength(1);
    expect(newTags.contributions[0]).toMatchObject({
      kind: "rollover_in",
      account_id: trad.account.id,
    });
    expect(newTags.distributions).toHaveLength(1);
    expect(newTags.distributions[0]).toMatchObject({
      kind: "rollover",
      account_id: k401.account.id,
    });
    expect(await contributionProgress(t.repos, 2031)).toEqual(before);

    // 8. Sell 2 ABCD in the IRA for 220.00 (cost 200.00, gain 20.00 -> cash 220.00), then
    // withdraw 150.00 qualified with 30.00 withheld, and 50.00 early.
    await recordSell(t.repos, {
      holdingAccountId: tradHolding.id,
      date: "2031-10-01",
      quantity: 2 * SH,
      proceedsCents: 22_000,
    });
    expect(await raw(gains.id)).toBe(-14_000);
    const qualified = await recordDistribution(t.repos, {
      accountId: trad.account.id,
      kind: "qualified",
      date: "2031-11-01",
      grossCents: 15_000,
      toAccountId: 401,
      withholdingCents: 3_000,
      withholdingAccountId: 403,
    });
    expect(qualified.warnings).toEqual([]);
    expect(await raw(403)).toBe(3_000);
    await recordDistribution(t.repos, {
      accountId: trad.account.id,
      kind: "early",
      date: "2031-12-01",
      grossCents: 5_000,
      toAccountId: 401,
    });
    const summary = await distributionSummary(t.repos, 2031);
    const totals = Object.fromEntries(
      summary.map((r) => [`${r.accountName}:${r.kind}`, r.totalCents]),
    );
    expect(totals).toEqual({
      "Sample 401k:rollover": 60_000,
      "Sample Traditional IRA:qualified": 15_000,
      "Sample Traditional IRA:early": 5_000,
    });

    // 9. Totals by tax treatment on 2032-12-31 (after the Roth contributions dated 2032). ABCD: manual prices, the latest 110.37.
    await t.repos.prices.upsert({
      commodity_id: abcd.id,
      date: "2031-06-01",
      price: 105 * PRICE,
      source: "manual",
    });
    await t.repos.prices.upsert({
      commodity_id: abcd.id,
      date: "2031-12-15",
      price: 110_370_000,
      source: "manual",
    });
    // IRA: 4 sh x 110.37 = 441.48 + cash (220.00 - 150.00 - 50.00 = 20.00) = 461.48.
    // 401(k): cash 1,020.00, no units. Tax-deferred 1,481.48 = 148,148 cents.
    // Tax-free: Roth 9,000.00 + HSA 3,000.00 = 1,200,000 cents. Taxable: none.
    const totalsByTreatment = await taxTreatmentTotals(t.repos, "2032-12-31");
    expect(totalsByTreatment).toMatchObject({
      taxable: 0,
      tax_deferred: 148_148,
      tax_free: 1_200_000,
    });
    // At 24%: 148,148 x 7,600 / 10,000 = 112,592.48 -> 112,592; total 1,312,592.
    const estimate = afterTaxEstimate(totalsByTreatment, 2_400);
    expect(BigInt(estimate.taxDeferredAfter)).toBe(112_592n);
    expect(BigInt(estimate.total)).toBe(1_312_592n);
    expect(estimate.isEstimate).toBe(true);

    // 10. Deleting the paycheck removes its tag and the 401(k) deferral progress.
    expect(await deleteTransaction(t.repos.ledger, paycheck.id)).toBe(true);
    expect(await t.repos.retirementTags.getForTransaction(paycheck.id)).toEqual({
      date: "",
      contributions: [],
      distributions: [],
    });
    const after = await contributionProgress(t.repos, 2031);
    expect(group(after.groups, "deferrals_401k")).toMatchObject({
      contributedCents: 0,
      remainingCents: 3_200_000,
      percentBp: 0n,
    });
    expect(group(after.groups, `additions:${k401.account.id}`)).toMatchObject({
      contributedCents: 50_000,
      remainingCents: 7_750_000,
    });
  });
});
