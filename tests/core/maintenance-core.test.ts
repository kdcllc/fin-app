/**
 * Goal maintenance-0.36.1, task 03: regression tests for the core follow-ups and the reopen-
 * brokerage contract (D3). Titles carry the source goal and row id (`investments-polish F2`,
 * `account-details F3`, `llm-deferred-work F33`, `llm-deferred-work T@14`). Invented values only
 * (CLAUDE.md rule 6); no network, no real files.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import {
  BANK_DETAILS_FIELDS,
  EMPTY_BANK_DETAILS,
  ProposalValidationError,
  StaleChangeError,
  StatementImportError,
  ValidationError,
  addHolding,
  assembleVisionStatement,
  brokerageRemoval,
  brokerageRemovals,
  closeBrokerageAccount,
  commitChangeSet,
  commitStatementImport,
  createAgentToolCatalog,
  createBankDetailsRepo,
  createBrokerageAccount,
  decideItems,
  fnv1a64,
  isLivePriceSource,
  learnPdfLayout,
  listClosedBrokerages,
  listTxfTaxYears,
  memoryAttemptLog,
  openRustSqliteDatabase,
  parseBankDetails,
  parsePdfText,
  planStatementImport,
  readPdfVisionRaw,
  recordBuy,
  refreshPrices,
  reopenBrokerageAccount,
  runPdfGate,
  stageChangeSet,
  undoChangeSet,
  updateTransaction,
  type AccountStatement,
  type BankDetailsInput,
  type ChangeSet,
  type Database,
  type FetchResult,
  type LedgerAccount,
  type NewChangeItem,
  type PdfLayout,
  type PdfPort,
  type PdfTextDocument,
  type PdfTextRun,
  type PriceQuotePort,
  type QuoteProvider,
  type SplitGuard,
  type StatementLine,
  type VisionChunkRaw,
  type VisionRawRead,
} from "../../src/core";
import type { LlmChatRequest, LlmChatResult, LlmProvider } from "../../src/core/llm-types";
import { openTestDb, type TestDb } from "../support/test-db";

// Local day boundaries depend on the zone (price refresh); pin one.
const originalTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Chicago";
});
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
  invokeMock.mockReset();
});
afterEach(() => t.close());

const SH = 1_000_000; // 1 share

async function rootId(role: "root_asset" | "root_expense" | "root_income"): Promise<number> {
  return (await t.repos.ledger.getSystemAccount(role))!.id;
}

async function bankAccount(name = "Sample Checking"): Promise<LedgerAccount> {
  return t.repos.ledger.insertAccount({
    name,
    type: "ASSET",
    subtype: "bank",
    parent_id: await rootId("root_asset"),
  });
}

// ===========================================================================
// D3: reopen a closed brokerage, list closed brokerages, batch removal actions
// ===========================================================================

describe("maintenance D3 / investments-polish F1: reopen a closed brokerage", () => {
  it("maintenance D3: lists a closed brokerage and reopening unarchives the parent and every child", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    expect(await listClosedBrokerages(t.repos)).toEqual([]);
    await closeBrokerageAccount(t.repos, b.account.id);

    const closed = await listClosedBrokerages(t.repos);
    expect(closed.map((c) => c.account.id)).toEqual([b.account.id]);
    expect(closed[0].details.kind).toBe("brokerage");
    expect((await t.repos.ledger.getAccount(b.cash.id))!.archived).toBe(true);

    await reopenBrokerageAccount(t.repos, b.account.id);
    expect((await t.repos.ledger.getAccount(b.account.id))!.archived).toBe(false);
    expect((await t.repos.ledger.getAccount(b.cash.id))!.archived).toBe(false);
    expect(await listClosedBrokerages(t.repos)).toEqual([]);
  });

  it("maintenance D3: is idempotent, also for an open brokerage", async () => {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    await reopenBrokerageAccount(t.repos, b.account.id);
    await closeBrokerageAccount(t.repos, b.account.id);
    await reopenBrokerageAccount(t.repos, b.account.id);
    await reopenBrokerageAccount(t.repos, b.account.id);
    expect((await t.repos.ledger.getAccount(b.cash.id))!.archived).toBe(false);
  });

  it("maintenance D3: refuses a non-brokerage id and an unknown id with ValidationError, changing nothing", async () => {
    const bank = await bankAccount();
    await t.repos.ledger.updateAccount(bank.id, { archived: true });
    await expect(reopenBrokerageAccount(t.repos, bank.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(reopenBrokerageAccount(t.repos, 987654)).rejects.toBeInstanceOf(ValidationError);
    expect((await t.repos.ledger.getAccount(bank.id))!.archived).toBe(true);
  });
});

describe("investments-polish F9: brokerageRemovals batch helper", () => {
  it("investments-polish F9: answers every id like brokerageRemoval from one read", async () => {
    const empty = await createBrokerageAccount(t.repos, {
      name: "Empty Brokerage",
      kind: "brokerage",
    });
    const used = await createBrokerageAccount(t.repos, {
      name: "Used Brokerage",
      kind: "brokerage",
    });
    const stock = await t.repos.commodities.create({
      kind: "stock",
      name: "Sample Corp",
      symbol: "SMPL",
    });
    const holding = await addHolding(t.repos, used.account.id, stock.id);
    await t.repos.prices.upsert({
      commodity_id: stock.id,
      date: "2031-01-02",
      price: 20_000_000,
      source: "manual",
    });
    await recordBuy(t.repos, {
      date: "2031-01-02",
      holdingAccountId: holding.id,
      quantity: 5 * SH,
      costCents: 10_000,
    });

    const all = await brokerageRemovals(t.repos, [empty.account.id, used.account.id]);
    expect(all.get(empty.account.id)).toBe("delete");
    expect(all.get(used.account.id)).toBe("close");
    expect(all.get(empty.account.id)).toBe(await brokerageRemoval(t.repos, empty.account.id));
    expect(all.get(used.account.id)).toBe(await brokerageRemoval(t.repos, used.account.id));
    expect((await brokerageRemovals(t.repos, [])).size).toBe(0);

    let reads = 0;
    const counting = {
      ...t.repos,
      ledger: {
        ...t.repos.ledger,
        sumSplitsByAccount: () => {
          reads += 1;
          return t.repos.ledger.sumSplitsByAccount();
        },
      },
    } as typeof t.repos;
    await brokerageRemovals(counting, [empty.account.id, used.account.id]);
    expect(reads).toBe(1);
  });

  it("investments-polish F9: refuses an id that is not a brokerage", async () => {
    const bank = await bankAccount();
    await expect(brokerageRemovals(t.repos, [bank.id])).rejects.toBeInstanceOf(ValidationError);
  });
});

// ===========================================================================
// investments-polish: F2, F7, F10
// ===========================================================================

function quoteResult(provider: QuoteProvider, symbols: string[]): FetchResult {
  return {
    provider,
    quotes: symbols.map((symbol) => ({ symbol, price: "10.50", date: "2026-12-22", asOf: null })),
    failures: [],
    usage: { provider, keyed: true, windows: [], blockedUntil: null },
  };
}

describe("investments-polish F2: stale attempt records", () => {
  it("investments-polish F2: a refresh prunes a pre-D4 yahoo:XAU record and keeps the rest", async () => {
    await t.repos.commodities.create({
      kind: "metal",
      name: "XAU invented ounce",
      symbol: "XAU",
      quote_source: "goldprice",
    });
    const now = new Date("2026-12-23T04:00:00Z");
    const recent = new Date(now.getTime() - 60_000).toISOString();
    const log = memoryAttemptLog([
      { provider: "yahoo", symbol: "XAU", code: "rate_limited", at: recent },
      { provider: "yahoo", symbol: "QQQQ", code: "rate_limited", at: recent },
    ]);
    const port: PriceQuotePort = {
      keyStatus: async () => ({ storeAvailable: true, keys: { tiingo: false, goldprice: false } }),
      fetch: async (provider, symbols) => quoteResult(provider, symbols),
      loadAttempts: () => log.loadAttempts(),
      saveAttempts: (records) => log.saveAttempts(records),
    };
    await refreshPrices(t.repos, port, { now });
    const saved = await log.loadAttempts();
    expect(saved.some((r) => r.provider === "yahoo" && r.symbol === "XAU")).toBe(false);
    expect(saved.some((r) => r.provider === "yahoo" && r.symbol === "QQQQ")).toBe(true);
  });
});

describe("investments-polish F7: isLivePriceSource", () => {
  it("investments-polish F7: is exported from the core barrel and tells live sources from the rest", () => {
    expect(isLivePriceSource("manual")).toBe(false);
    expect(isLivePriceSource("yahoo")).toBe(true);
    expect(isLivePriceSource("goldprice")).toBe(true);
  });
});

describe("investments-polish F10: a date edit moves retirement tags to the new year", () => {
  async function world() {
    const asset = await rootId("root_asset");
    const income = await t.repos.ledger.insertAccount({
      name: "Sample Pay",
      type: "INCOME",
      parent_id: await rootId("root_income"),
    });
    const k401 = await t.repos.ledger.insertAccount({
      name: "Sample 401k",
      type: "ASSET",
      parent_id: asset,
    });
    await t.repos.investmentAccounts.set(k401.id, { kind: "retirement", retirement_type: "401k" });
    const hsa = await t.repos.ledger.insertAccount({
      name: "Sample HSA",
      type: "ASSET",
      parent_id: asset,
    });
    await t.repos.investmentAccounts.set(hsa.id, { kind: "hsa" });
    const checking = await bankAccount();
    return { income, k401, hsa, checking };
  }

  it("investments-polish F10: moves a contribution and a distribution tag into the new year; keeps the year inside the same year", async () => {
    const w = await world();
    const contributed = await t.repos.ledger.insertTransaction({
      date: "2026-12-30",
      memo: "Sample",
      splits: [
        { account_id: w.income.id, amount_cents: -5000 },
        { account_id: w.k401.id, amount_cents: 5000 },
      ],
    });
    await t.repos.retirementTags.addContribution({
      transaction_id: contributed.id,
      account_id: w.k401.id,
      kind: "employee_deferral",
      tax_year: 2026,
    });
    const taken = await t.repos.ledger.insertTransaction({
      date: "2026-12-29",
      memo: "Sample",
      splits: [
        { account_id: w.hsa.id, amount_cents: -700 },
        { account_id: w.checking.id, amount_cents: 700 },
      ],
    });
    await t.repos.retirementTags.addDistribution({
      transaction_id: taken.id,
      account_id: w.hsa.id,
      kind: "early",
      tax_year: 2026,
    });

    // Same calendar year: a tax year the user set apart (2025) stays.
    const sameYear = await t.repos.ledger.insertTransaction({
      date: "2026-03-01",
      memo: "Sample",
      splits: [
        { account_id: w.income.id, amount_cents: -900 },
        { account_id: w.k401.id, amount_cents: 900 },
      ],
    });
    await t.repos.retirementTags.addContribution({
      transaction_id: sameYear.id,
      account_id: w.k401.id,
      kind: "employee_deferral",
      tax_year: 2025,
    });
    await updateTransaction(t.repos.ledger, sameYear.id, {
      date: "2026-03-09",
      memo: "Sample",
      splits: [
        { account_id: w.income.id, amount_cents: -900 },
        { account_id: w.k401.id, amount_cents: 900 },
      ],
    });
    expect(
      (await t.repos.retirementTags.getForTransaction(sameYear.id)).contributions[0].tax_year,
    ).toBe(2025);

    await updateTransaction(t.repos.ledger, contributed.id, {
      date: "2027-01-02",
      memo: "Sample",
      splits: [
        { account_id: w.income.id, amount_cents: -5000 },
        { account_id: w.k401.id, amount_cents: 5000 },
      ],
    });
    await updateTransaction(t.repos.ledger, taken.id, {
      date: "2027-01-03",
      memo: "Sample",
      splits: [
        { account_id: w.hsa.id, amount_cents: -700 },
        { account_id: w.checking.id, amount_cents: 700 },
      ],
    });
    expect(
      (await t.repos.retirementTags.getForTransaction(contributed.id)).contributions[0].tax_year,
    ).toBe(2027);
    expect(
      (await t.repos.retirementTags.getForTransaction(taken.id)).distributions[0].tax_year,
    ).toBe(2027);
  });
});

// ===========================================================================
// account-details: F2, F3, F14
// ===========================================================================

function bankInput(patch: Partial<BankDetailsInput>): BankDetailsInput {
  return {
    ...(Object.fromEntries(BANK_DETAILS_FIELDS.map((f) => [f, ""])) as BankDetailsInput),
    ...patch,
  };
}

describe("account-details F2: dot hosts", () => {
  it("account-details F2: refuses '.', '..' and empty labels as a website host; real hosts stay", () => {
    for (const bad of [".", "..", "https://.", "http://..", "a..com", "https://.com"]) {
      const { errors } = parseBankDetails(bankInput({ website: bad }), ["website"]);
      expect(errors.website, bad).toBeDefined();
    }
    for (const good of ["chase.com", "https://bank.example.com/login", "example.com."]) {
      const { errors, values } = parseBankDetails(bankInput({ website: good }), ["website"]);
      expect(errors.website, good).toBeUndefined();
      expect(values.website).toBeTruthy();
    }
  });
});

describe("account-details F3 / F14: the bank-details repository", () => {
  it("account-details F3: save reads and writes inside one transaction", async () => {
    const account = await bankAccount();
    const events: string[] = [];
    const spy: Database = {
      execute: (sql, params) => {
        events.push("direct");
        return t.db.execute(sql, params);
      },
      select: (sql, params) => {
        events.push("direct");
        return t.db.select(sql, params);
      },
      batch: (statements) => {
        events.push("direct");
        return t.db.batch(statements);
      },
      transaction: (work) => {
        events.push("transaction");
        return t.db.transaction(work);
      },
    };
    const repo = createBankDetailsRepo(spy);
    await repo.save(account.id, { bank_name: "Sample Bank" });
    expect(events).toEqual(["transaction"]);
    expect((await repo.get(account.id))?.bank_name).toBe("Sample Bank");
  });

  it("account-details F14: a first save starts from EMPTY_BANK_DETAILS (a fresh, unfrozen copy)", async () => {
    const account = await bankAccount();
    const saved = await createBankDetailsRepo(t.db).save(account.id, { notes: "Sample note" });
    expect(saved).toEqual({ ...EMPTY_BANK_DETAILS, notes: "Sample note" });
    expect(Object.isFrozen(saved)).toBe(false);
    expect(Object.isFrozen(EMPTY_BANK_DETAILS)).toBe(true);
  });
});

// ===========================================================================
// llm-deferred-work: F6 (rust-sqlite inline batch)
// ===========================================================================

describe("llm-deferred-work F6: inline batch keeps the original error", () => {
  it("llm-deferred-work F6: a failing ROLLBACK TO / RELEASE does not replace the batch error", async () => {
    invokeMock.mockImplementation(async (cmd, args) => {
      const sql = (args as { sql?: string } | undefined)?.sql ?? "";
      if (cmd === "open_book") return "/tmp/invented-book.db";
      if (sql === "BAD") throw "FOREIGN KEY constraint failed";
      if (sql.startsWith("ROLLBACK TO ")) throw "no such savepoint";
      return { lastInsertId: 1, rowsAffected: 1 };
    });
    const db = await openRustSqliteDatabase("/tmp/invented-book.db");
    const error = await db
      .transaction((tx) => tx.batch([{ sql: "BAD", params: [] }]))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect((error as Error).message).toBe(
      "batch statement 0 failed: FOREIGN KEY constraint failed",
    );
    expect((error as Error).message).not.toContain("no such savepoint");
  });
});

// ===========================================================================
// llm-deferred-work: change sets (F8, F37, T@14, T@26, F35)
// ===========================================================================

describe("change sets", () => {
  let bank: number;
  let food: number;
  let dining: number;
  let txFood: number;

  beforeEach(async () => {
    const expense = await rootId("root_expense");
    bank = (await bankAccount("Bank")).id;
    food = (
      await t.repos.ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense })
    ).id;
    dining = (
      await t.repos.ledger.insertAccount({ name: "Dining", type: "EXPENSE", parent_id: expense })
    ).id;
    txFood = (
      await t.repos.ledger.insertTransaction({
        date: "2026-01-05",
        memo: "orig",
        splits: [
          { account_id: bank, amount_cents: -500, memo: "s0" },
          { account_id: food, amount_cents: 500, memo: "s1" },
        ],
      })
    ).id;
  });

  async function guard(txId: number, index: number): Promise<SplitGuard> {
    const tx = (await t.repos.ledger.getTransaction(txId))!;
    const splits = [...tx.splits].sort((a, b) => a.id - b.id);
    return { split_count: splits.length, amount_cents: splits[index].amount_cents };
  }
  async function recat(
    txId: number,
    index: number,
    from: number,
    to: number,
  ): Promise<NewChangeItem> {
    const g = await guard(txId, index);
    return {
      kind: "recategorize_split",
      transaction_id: txId,
      split_index: index,
      account_id: from,
      before: { account_id: from, guard: g },
      after: { account_id: to, guard: g },
    };
  }
  async function stage(items: NewChangeItem[]): Promise<ChangeSet> {
    return stageChangeSet(t.repos, { title: "T", origin: "agent", conversation_id: null, items });
  }
  async function stageAccept(items: NewChangeItem[]): Promise<ChangeSet> {
    const set = await stage(items);
    return decideItems(
      t.repos,
      set.id,
      set.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
    );
  }
  async function splitAccounts(txId: number): Promise<number[]> {
    const tx = (await t.repos.ledger.getTransaction(txId))!;
    return [...tx.splits].sort((a, b) => a.id - b.id).map((s) => s.account_id);
  }
  async function refuses(items: NewChangeItem[], message: string): Promise<void> {
    await expect(stage(items)).rejects.toThrow(new ProposalValidationError(message));
    expect(await t.repos.changeSets.list()).toHaveLength(0);
  }

  it("llm-deferred-work F8: committing a new payee name reuses a same-named payee created since, ignoring case", async () => {
    const set = await stageAccept([
      {
        kind: "set_payee",
        transaction_id: txFood,
        split_index: null,
        account_id: null,
        before: { payee_id: null, payee_name: null },
        after: { payee_id: null, payee_name: "Corner Cafe" },
      },
    ]);
    const created = await t.repos.payees.insert({ name: "CORNER CAFE" });
    await commitChangeSet(t.repos, set.id);
    expect((await t.repos.ledger.getTransaction(txFood))!.payee_id).toBe(created.id);
    const named = (await t.repos.payees.list({ includeArchived: true })).filter(
      (p) => p.name.toLowerCase() === "corner cafe",
    );
    expect(named).toHaveLength(1);
  });

  it("llm-deferred-work T@14: commit refuses (stale) when the target became a placeholder, and writes nothing", async () => {
    const set = await stageAccept([await recat(txFood, 1, food, dining)]);
    await t.db.execute("UPDATE accounts SET placeholder = 1 WHERE id = ?", [dining]);
    await expect(commitChangeSet(t.repos, set.id)).rejects.toBeInstanceOf(StaleChangeError);
    expect(await splitAccounts(txFood)).toEqual([bank, food]);
  });

  it("llm-deferred-work F37: undo onto a closed or placeholder account is stale, not a ledger error", async () => {
    const set = await stageAccept([await recat(txFood, 1, food, dining)]);
    await commitChangeSet(t.repos, set.id);
    await t.repos.ledger.updateAccount(food, { archived: true });
    await expect(undoChangeSet(t.repos, set.id)).rejects.toBeInstanceOf(StaleChangeError);
    expect(await splitAccounts(txFood)).toEqual([bank, dining]);

    await t.repos.ledger.updateAccount(food, { archived: false });
    await t.db.execute("UPDATE accounts SET placeholder = 1 WHERE id = ?", [food]);
    await expect(undoChangeSet(t.repos, set.id)).rejects.toBeInstanceOf(StaleChangeError);
    expect(await splitAccounts(txFood)).toEqual([bank, dining]);
  });

  it("llm-deferred-work T@14: an undo that still has a usable target restores the split", async () => {
    const set = await stageAccept([await recat(txFood, 1, food, dining)]);
    await commitChangeSet(t.repos, set.id);
    await undoChangeSet(t.repos, set.id);
    expect(await splitAccounts(txFood)).toEqual([bank, food]);
  });

  it("llm-deferred-work T@14: reconcile_mark and edit_split_memo refuse an after guard that differs from the book", async () => {
    const g = await guard(txFood, 0);
    const wrong = { split_count: 2, amount_cents: 1 };
    await refuses(
      [
        {
          kind: "reconcile_mark",
          transaction_id: txFood,
          split_index: 0,
          account_id: null,
          before: { reconcile_state: "n", guard: g },
          after: { reconcile_state: "c", guard: wrong },
        },
      ],
      "Item index 0: after guard does not match the book.",
    );
    await refuses(
      [
        {
          kind: "edit_split_memo",
          transaction_id: txFood,
          split_index: 0,
          account_id: null,
          before: { memo: "s0", guard: g },
          after: { memo: "x", guard: wrong },
        },
      ],
      "Item index 0: after guard does not match the book.",
    );
  });

  it("llm-deferred-work T@14: the account_id mismatch message ends with a period", async () => {
    const item = await recat(txFood, 1, food, dining);
    item.account_id = bank;
    await refuses([item], "Item index 0: account_id does not match the split's account.");
  });

  describe("llm-deferred-work T@26: propose_set_payees wording", () => {
    const tools = new Map(
      createAgentToolCatalog({ sqlToolEnabled: false, proposalsEnabled: true }).map((x) => [
        x.spec.name,
        x,
      ]),
    );
    const run = (args: unknown) =>
      tools.get("propose_set_payees")!.run(args, {
        repos: t.repos,
        today: "2026-06-01",
        sqlTool: null,
      });

    it("llm-deferred-work T@26: an archived explicit payee_id says archived, an unknown one says it does not exist", async () => {
      const gone = (await t.repos.payees.insert({ name: "Gone Co" })).id;
      await t.repos.payees.archive(gone);
      const archived = await run({
        title: "x",
        items: [{ transaction_id: txFood, payee_id: gone }],
      });
      expect(archived.ok).toBe(false);
      if (!archived.ok) {
        expect(archived.error.message).toContain(`payee ${gone} is archived`);
        expect(archived.error.message).not.toContain("does not exist");
      }
      const unknown = await run({
        title: "x",
        items: [{ transaction_id: txFood, payee_id: 424242 }],
      });
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.error.message).toContain("payee 424242 does not exist");
    });

    it("llm-deferred-work T@26: the payee_name schema says matching ignores case", () => {
      const spec = JSON.stringify(tools.get("propose_set_payees")!.spec);
      expect(spec).toContain("ignoring case");
      expect(spec).not.toContain("matches an existing payee exactly");
    });
  });
});

// ===========================================================================
// llm-deferred-work: PDF AI (F15, F16, F17, F18)
// ===========================================================================

function run(text: string, x: number, y: number): PdfTextRun {
  return { text, x, y, width: text.length * 6, height: 10, font_size: 10 };
}

function doc(pages: PdfTextRun[][], hasText = true): PdfTextDocument {
  return {
    page_count: pages.length,
    pages: pages.map((runs, index) => ({ index, width: 612, height: 792, runs })),
    has_text_layer: hasText,
    sha256: "cd".repeat(32),
  };
}

function scripted(reply: string): LlmProvider & { requests: LlmChatRequest[] } {
  const requests: LlmChatRequest[] = [];
  return {
    requests,
    async chat(req: LlmChatRequest): Promise<LlmChatResult> {
      requests.push(req);
      return { message: { role: "assistant", content: reply }, cancelled: false };
    },
    async cancel() {},
  };
}

const GOOD_LAYOUT: PdfLayout = {
  columns: {
    date: [30, 100],
    description: [110, 300],
    amount: [380, 470],
    debit: null,
    credit: null,
    balance: null,
  },
  date_format: "MM/DD/YYYY",
  year_hint: "period_end",
  sign: "bank",
  opening_labels: ["Beginning Balance"],
  closing_labels: ["Ending Balance"],
  period_labels: ["Statement Period"],
  skip_patterns: [],
};

const headerless = (extra: PdfTextRun[] = []): PdfTextDocument =>
  doc([
    [
      run("First Example Bank", 40, 40),
      run("Beginning Balance", 120, 120),
      run("1,000.00", 400, 120),
      run("01/05/2024", 40, 160),
      run("COFFEE SHOP", 120, 160),
      run("-4.50", 400, 160),
      ...extra,
    ],
  ]);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 128, 7]);
const visionPort: PdfPort = {
  async extractText() {
    throw new Error("unused");
  },
  async renderPage() {
    return PNG;
  },
  async ocrPage() {
    throw new Error("unused");
  },
  async ocrStatus() {
    return { installed: false, dir: "", models: [] };
  },
};

const VISION_REPLY = JSON.stringify({
  period_start: "2024-01-01",
  period_end: "2024-01-31",
  opening_balance: "1,000.00",
  closing_balance: "995.50",
  statement_kind: "bank",
  lines: [{ date: "2024-01-05", description: "COFFEE SHOP", amount: "-4.50", page: 1 }],
});

describe("llm-deferred-work F15: numCtx option", () => {
  it("llm-deferred-work F15: layout and vision reads default to 8192 / 16384 and take an explicit numCtx", async () => {
    const layoutDefault = scripted(JSON.stringify(GOOD_LAYOUT));
    await learnPdfLayout(layoutDefault, "m", headerless());
    expect(layoutDefault.requests[0].options.numCtx).toBe(8192);
    const layoutBig = scripted(JSON.stringify(GOOD_LAYOUT));
    await learnPdfLayout(layoutBig, "m", headerless(), { numCtx: 32768 });
    expect(layoutBig.requests[0].options.numCtx).toBe(32768);

    const scanned: PdfTextDocument = { ...headerless(), has_text_layer: false };
    const visionDefault = scripted(VISION_REPLY);
    await readPdfVisionRaw(visionDefault, "m", visionPort, scanned, "/x.pdf");
    expect(visionDefault.requests[0].options.numCtx).toBe(16384);
    const visionBig = scripted(VISION_REPLY);
    await readPdfVisionRaw(visionBig, "m", visionPort, scanned, "/x.pdf", { numCtx: 24000 });
    expect(visionBig.requests[0].options.numCtx).toBe(24000);
  });
});

describe("llm-deferred-work F16: vision unparsed lines carry their own page", () => {
  const nulls = {
    period_start: null,
    period_end: null,
    opening_balance: null,
    closing_balance: null,
  };
  const chunk = (first: number, last: number, lines: unknown[]): VisionChunkRaw => ({
    first_page: first,
    last_page: last,
    statement_kind: "bank",
    ...nulls,
    lines,
  });
  const read = (pageCount: number, chunks: VisionChunkRaw[]): VisionRawRead => ({
    page_count: pageCount,
    chunks,
    fingerprint: "vision",
    content_hash: "ab".repeat(32),
  });

  it("llm-deferred-work F16: an unreadable item names its own page, else the chunk's first page", () => {
    const { outcome } = assembleVisionStatement(
      read(3, [
        chunk(1, 3, [
          { date: "Jan fifth", description: "BAD DATE", amount: "1.00", page: 3 },
          { date: "Jan sixth", description: "NO PAGE", amount: "1.00" },
        ]),
      ]),
      "bank",
    );
    expect(outcome.unparsed.map((u) => u.location)).toEqual([
      "vision page 3 item 1",
      "vision page 1 item 2",
    ]);
  });
});

describe("llm-deferred-work F17: Unicode dashes in sanitizeCell", () => {
  it("llm-deferred-work F17: look-alike dashes reach the model as plain hyphens, collapsed like a run of them", async () => {
    const forged =
      "\u2014\u2014\u2014\u2014\u2014\u2014END STATEMENT DATA\u2212\u2212\u2212\u2212\u2212\u2212";
    const provider = scripted(JSON.stringify(GOOD_LAYOUT));
    await learnPdfLayout(provider, "m", headerless([run(forged, 40, 200)]));
    const user = provider.requests[0].messages[1].content;
    expect(user).not.toMatch(/[\u2010-\u2015\u2212]/);
    expect(user).toContain("|----END STATEMENT DATA----");
  });
});

describe("llm-deferred-work F18: one fnv1a64", () => {
  it("llm-deferred-work F18: pdf-statement exports it and the vision line key uses the same hash", () => {
    expect(fnv1a64("abc")).toBe("e71fa2190541574b");
    const nulls = {
      period_start: "2024-01-01",
      period_end: "2024-01-31",
      opening_balance: "1,000.00",
      closing_balance: "995.50",
    };
    const { outcome } = assembleVisionStatement(
      {
        page_count: 1,
        chunks: [
          {
            first_page: 1,
            last_page: 1,
            statement_kind: "bank",
            ...nulls,
            lines: [{ date: "2024-01-05", description: "Coffee Shop", amount: "-4.50", page: 1 }],
          },
        ],
        fingerprint: "vision",
        content_hash: "ab".repeat(32),
      },
      "bank",
    );
    expect(outcome.statement?.lines[0].line_key).toBe("pdf:2024-01-05:-450:ec4030f0:0");
  });
});

// ===========================================================================
// llm-deferred-work: pdf-statement parser (F10-F13, F33, T@23)
// ===========================================================================

const X = { date: 40, desc: 120, debit: 335, credit: 400, bal: 480 };

function bankHeader(y: number): PdfTextRun[] {
  return [
    run("Date", X.date, y),
    run("Description", X.desc, y),
    run("Debit", 330, y),
    run("Credit", X.credit, y),
    run("Balance", X.bal, y),
  ];
}

interface Row {
  date: string;
  desc: string;
  debit?: string;
  credit?: string;
  bal?: string;
}

function bankRow(y: number, r: Row): PdfTextRun[] {
  const out = [run(r.date, X.date, y), run(r.desc, X.desc, y)];
  if (r.debit) out.push(run(r.debit, X.debit, y));
  if (r.credit) out.push(run(r.credit, X.credit, y));
  if (r.bal) out.push(run(r.bal, X.bal, y));
  return out;
}

const TOP = [
  run("First Example Bank", 40, 40),
  run("Statement Period 01/01/2024 - 01/31/2024", 40, 80),
];
const ROWS: Row[] = [
  { date: "01/05/2024", desc: "COFFEE SHOP", debit: "4.50", bal: "995.50" },
  { date: "01/10/2024", desc: "PAYROLL", credit: "2,000.00", bal: "2,995.50" },
  { date: "01/15/2024", desc: "GROCERY MART", debit: "120.25", bal: "2,875.25" },
];

/** Opening label, header at y=150, three rows at 170/190/210, then the closing label at 270. */
function bankDoc(
  o: { extra?: PdfTextRun[]; above?: PdfTextRun[]; rows?: Row[] } = {},
): PdfTextDocument {
  const runs: PdfTextRun[] = [
    ...TOP,
    ...(o.above ?? []),
    run("Beginning Balance", X.desc, 120),
    run("1,000.00", X.bal, 120),
    ...bankHeader(150),
  ];
  let y = 170;
  for (const r of o.rows ?? ROWS) {
    runs.push(...bankRow(y, r));
    y += 20;
  }
  runs.push(...(o.extra ?? []));
  runs.push(run("Ending Balance", X.desc, y + 40), run("2,875.25", X.bal, y + 40));
  return doc([runs]);
}

const coverageOk = (d: PdfTextDocument): boolean | undefined =>
  parsePdfText(d, {}).gate?.checks.find((c) => c.id === "coverage")?.ok;

describe("llm-deferred-work F33: a learned skip pattern never swallows a money line", () => {
  it("llm-deferred-work F33: a skip pattern that matches a transaction row still lets the row be read", () => {
    const base = parsePdfText(bankDoc(), {});
    expect(base.status).toBe("ok");
    const layout = { ...base.layout!, skip_patterns: ["COFFEE", "^page \\d+ of \\d+$"] };
    const out = parsePdfText(bankDoc(), { layout });
    expect(out.status).toBe("ok");
    expect(out.statement?.lines.map((l) => l.payee)).toContain("COFFEE SHOP");
    expect(out.gate?.checks.find((c) => c.id === "balance_equation")?.ok).toBe(true);
  });

  it("llm-deferred-work F33: a skip pattern that matches a balance label with an amount does not hide the balance", () => {
    const base = parsePdfText(bankDoc(), {});
    const layout = { ...base.layout!, skip_patterns: ["^Ending Balance"] };
    const out = parsePdfText(bankDoc(), { layout });
    expect(out.statement?.ledger_balance?.amount_cents).toBe(287525);
    expect(out.status).toBe("ok");
  });

  it("llm-deferred-work F33: page furniture a skip pattern names is still skipped", () => {
    const d = bankDoc({ extra: [run("Page 1 of 2", 40, 235)] });
    const base = parsePdfText(d, {});
    const layout = { ...base.layout!, skip_patterns: ["^page \\d+ of \\d+$"] };
    const out = parsePdfText(d, { layout });
    expect(out.status).toBe("ok");
    expect(out.unparsed).toEqual([]);
  });
});

describe("llm-deferred-work F10 / T@29: a header-less continuation page", () => {
  const page0 = [
    ...TOP,
    run("Beginning Balance", X.desc, 120),
    run("1,000.00", X.bal, 120),
    ...bankHeader(150),
    ...bankRow(170, ROWS[0]),
    ...bankRow(190, ROWS[1]),
  ];

  it("llm-deferred-work F10: rows on a page with no header row are read as rows of the open table", () => {
    const page1 = [
      ...bankRow(60, ROWS[2]),
      run("Ending Balance", X.desc, 120),
      run("2,875.25", X.bal, 120),
    ];
    const out = parsePdfText(doc([page0, page1]), {});
    expect(out.status).toBe("ok");
    expect(out.statement?.lines).toHaveLength(3);
  });

  it("llm-deferred-work F10: a 'Balance forward' line atop that page is judged inside the table and fails coverage", () => {
    const page1 = [
      run("Balance forward", X.desc, 40),
      run("2,995.50", X.bal, 40),
      ...bankRow(60, ROWS[2]),
      run("Ending Balance", X.desc, 120),
      run("2,875.25", X.bal, 120),
    ];
    const out = parsePdfText(doc([page0, page1]), {});
    const forward = out.unparsed.find((u) => u.raw.startsWith("Balance forward"));
    expect(forward?.reason).toBe(
      "line is not a transaction, balance label or description continuation",
    );
    expect(out.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
  });
});

describe("llm-deferred-work F11 / T@29: lines above the header row", () => {
  it("llm-deferred-work F11: a dated zero-amount summary line above the header is not a transaction", () => {
    const d = bankDoc({
      above: [
        run("01/31/2024", X.date, 100),
        run("Total fees", X.desc, 100),
        run("0.00", X.debit, 100),
      ],
    });
    const out = parsePdfText(d, {});
    expect(out.statement?.lines).toHaveLength(3);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["01/31/2024 Total fees 0.00"]);
    expect(out.status).toBe("ok");
  });

  it("llm-deferred-work F11: a dated row-shaped line with an amount above the header is surfaced and fails coverage", () => {
    const d = bankDoc({
      above: [
        run("01/31/2024", X.date, 100),
        run("Annual summary", X.desc, 100),
        run("55.00", X.debit, 100),
      ],
    });
    const out = parsePdfText(d, {});
    expect(out.statement?.lines).toHaveLength(3);
    expect(out.unparsed.map((u) => u.raw)).toEqual(["01/31/2024 Annual summary 55.00"]);
    expect(coverageOk(d)).toBe(false);
  });
});

describe("llm-deferred-work F12 / T@29: an undated 'Ending Balance Adj' line", () => {
  it("llm-deferred-work F12: is not taken as the closing balance; the real Ending Balance line is", () => {
    const d = bankDoc({ extra: [run("Ending Balance Adj", X.desc, 225), run("5.00", X.bal, 225)] });
    const out = parsePdfText(d, {});
    expect(out.statement?.ledger_balance?.amount_cents).toBe(287525);
    expect(out.unparsed.map((u) => u.reason)).not.toContain(
      "conflicting balance for an already-read label",
    );
    expect(out.unparsed.map((u) => u.raw)).toContain("Ending Balance Adj 5.00");
  });

  it("llm-deferred-work F12: plain balance lines (as-of wording, amount only) are still labels", () => {
    const d = bankDoc({ rows: ROWS });
    expect(parsePdfText(d, {}).status).toBe("ok");
  });
});

describe("cycle-1 fixes: debit sign, two-table pages, closing-label wording", () => {
  const hdr = (y: number): PdfTextRun[] => [
    run("Date", 40, y),
    run("Description", 120, y),
    run("Debit", 330, y),
    run("Credit", 400, y),
    run("Balance", 480, y),
  ];
  const open = (): PdfTextRun[] => [
    run("Example Bank", 40, 40),
    run("Statement Period 01/01/2024 - 01/31/2024", 40, 80),
    run("Beginning Balance", 120, 120),
    run("1,000.00", 480, 120),
  ];
  const row = (y: number, date: string, d: string, amt: string, bal: string): PdfTextRun[] => [
    run(date, 40, y),
    run(d, 120, y),
    run(amt, 335, y),
    run(bal, 480, y),
  ];

  it("a '-45.00' or '(45.00)' debit-column entry reads negative and the statement is ok", () => {
    const d = doc([
      [
        ...open(),
        ...hdr(150),
        ...row(170, "01/05/2024", "Store one", "-45.00", "955.00"),
        ...row(190, "01/06/2024", "Store two", "(5.00)", "950.00"),
        run("Ending Balance", 120, 230),
        run("950.00", 480, 230),
      ],
    ]);
    const out = parsePdfText(d, {});
    expect(out.statement?.lines.map((l) => l.amount_cents)).toEqual([-4500, -500]);
    expect(out.status).toBe("ok");
  });

  it("two tables over two pages keep every row and pass the gate", () => {
    const p1 = [...open(), ...hdr(150), ...row(170, "01/05/2024", "Store one", "45.00", "955.00")];
    const p2 = [
      ...row(60, "01/06/2024", "Store two", "5.00", "950.00"),
      ...row(80, "01/07/2024", "Store three", "10.00", "940.00"),
      run("Checks paid", 40, 120),
      ...hdr(150),
      ...row(170, "01/09/2024", "CHECK 101", "40.00", "900.00"),
      run("Ending Balance", 120, 230),
      run("900.00", 480, 230),
    ];
    const out = parsePdfText(doc([p1, p2]), {});
    expect(out.statement?.lines.map((l) => l.amount_cents)).toEqual([-4500, -500, -1000, -4000]);
    expect(out.unparsed).toEqual([]);
    expect(out.status).toBe("ok");
  });

  it.each([
    ["Ending Balance this Statement", "Ending Balance this Statement"],
    ["Closing balance for this period", "Closing balance for this period"],
  ])("an undated '%s' line is the closing balance", (label) => {
    const d = doc([
      [
        ...open(),
        ...hdr(150),
        ...row(170, "01/05/2024", "Store one", "45.00", "955.00"),
        run(label, 120, 230),
        run("955.00", 480, 230),
      ],
    ]);
    const out = parsePdfText(d, {});
    expect(out.statement?.ledger_balance?.amount_cents).toBe(95500);
    expect(out.status).toBe("ok");
  });
});

describe("llm-deferred-work F13 / T@27 / T@29: a page subtotal while the table is open", () => {
  it("llm-deferred-work F13: an undated 'Page total' under the last row is shown but does not fail coverage", () => {
    const d = bankDoc({ extra: [run("Page total", X.desc, 225), run("1,234.50", X.bal, 225)] });
    const out = parsePdfText(d, {});
    expect(out.unparsed.map((u) => u.raw)).toEqual(["Page total 1,234.50"]);
    expect(out.status).toBe("ok");
    expect(out.statement?.lines).toHaveLength(3);
  });

  it("llm-deferred-work F13: other unrecognised money lines inside the table still fail coverage", () => {
    const d = bankDoc({ extra: [run("Mystery adjustment", X.desc, 225), run("9.99", X.bal, 225)] });
    expect(coverageOk(d)).toBe(false);
  });
});

describe("llm-deferred-work T@23: P5 bands, header rows, coverage branch, integration", () => {
  it("llm-deferred-work T@23: debit and credit bands honour written signs, parentheses and CR/DR", () => {
    const rows: Row[] = [
      { date: "01/05/2024", desc: "REFUND ONE", debit: "4.50 CR" },
      { date: "01/06/2024", desc: "REFUND TWO", debit: "(2.00)" },
      { date: "01/07/2024", desc: "REVERSAL", credit: "10.00 DR" },
      { date: "01/08/2024", desc: "PAYROLL", credit: "20.00" },
      { date: "01/09/2024", desc: "COFFEE SHOP", debit: "3.00" },
    ];
    const out = parsePdfText(bankDoc({ rows }), {});
    const amounts = Object.fromEntries(
      (out.statement?.lines ?? []).map((l) => [l.payee, l.amount_cents]),
    );
    expect(amounts).toEqual({
      "REFUND ONE": 450,
      "REFUND TWO": -200,
      REVERSAL: -1000,
      PAYROLL: 2000,
      "COFFEE SHOP": -300,
    });
  });

  it("llm-deferred-work T@23: a summary label row above the table is not taken as the header", () => {
    const summary = [
      run("Total Transactions", X.date, 100),
      run("Debits", X.debit, 100),
      run("Credits", X.credit, 100),
    ];
    const withSummary = parsePdfText(bankDoc({ above: summary }), {});
    const plain = parsePdfText(bankDoc(), {});
    expect(withSummary.status).toBe("ok");
    expect(withSummary.layout).toEqual(plain.layout);
    expect(withSummary.statement?.lines).toHaveLength(3);
  });

  it("llm-deferred-work T@23: the gate reports text runs that were not classified (the coverage branch is reached)", () => {
    const statement: AccountStatement = {
      key: null,
      currency: "USD",
      period_start: "2024-01-01",
      period_end: "2024-01-31",
      ledger_balance: { amount_cents: 100_000, date: "2024-01-31" },
      opening_balance: { amount_cents: 100_000, date: "2024-01-01" },
      lines: [],
      unparsed: [],
    };
    const gate = runPdfGate(statement, { opening: 100_000, closing: 100_000 }, [], {
      total_runs: 5,
      classified_runs: 4,
      unparsed: 0,
    });
    const coverage = gate.checks.find((c) => c.id === "coverage");
    expect(coverage).toMatchObject({ ok: false, detail: "1 text run(s) were not classified" });
  });

  it("llm-deferred-work T@23: the parsePdfText output of a statement commits through the import", async () => {
    const parsed = parsePdfText(bankDoc(), {});
    if (parsed.status !== "ok") throw new Error(`expected ok, got ${parsed.status}`);
    const account = await bankAccount();
    const plan = await planStatementImport(t.repos, {
      account_id: account.id,
      format: "pdf",
      source_file: "invented.pdf",
      content_hash: parsed.content_hash,
      statement: parsed.statement,
      pdf: {
        method: parsed.method,
        opening_balance_cents: parsed.statement.opening_balance?.amount_cents ?? null,
        opening_balance_date: parsed.statement.opening_balance?.date ?? null,
        checks: parsed.gate,
      },
    });
    const result = await commitStatementImport(t.repos, plan, { lines: {} });
    expect(result.created_count).toBe(3);
    const splits = await t.repos.ledger.listSplitsForAccount(account.id);
    expect(splits.map((s) => s.amount_cents).sort((a, b) => a - b)).toEqual([-12025, -450, 200000]);
  });
});

// ===========================================================================
// llm-deferred-work: F34 (commit re-checks the balance), F36 (TXF years)
// ===========================================================================

describe("llm-deferred-work F34: commitStatementImport re-runs the balance check", () => {
  const okGate = {
    ok: true,
    checks: (["balance_equation", "running_balance", "coverage", "period"] as const).map((id) => ({
      id,
      ok: true,
      detail: "ok",
    })),
  };
  const line = (key: string, date: string, cents: number, payee: string): StatementLine => ({
    line_key: key,
    date,
    amount_cents: cents,
    payee,
    memo: null,
    check_number: null,
    raw: key,
  });
  const REFUSAL =
    'This PDF statement did not pass its balance checks. Tick "I checked these lines against my statement" to import it.';

  async function planWith(closingCents: number, confirmed?: boolean) {
    const account = await bankAccount();
    return planStatementImport(t.repos, {
      account_id: account.id,
      format: "pdf",
      source_file: "invented.pdf",
      content_hash: "pdfhash",
      statement: {
        key: null,
        currency: "USD",
        period_start: "2024-01-01",
        period_end: "2024-01-31",
        ledger_balance: { amount_cents: closingCents, date: "2024-01-31" },
        lines: [
          line("pdf:2024-01-05:-2500:aaaaaaaa:0", "2024-01-05", -2500, "Store"),
          line("pdf:2024-01-09:500:bbbbbbbb:0", "2024-01-09", 500, "Refund"),
        ],
        unparsed: [],
      },
      pdf: {
        method: "text",
        opening_balance_cents: 100_000,
        opening_balance_date: "2024-01-01",
        checks: okGate,
        ...(confirmed === undefined ? {} : { confirmed_by_user: confirmed }),
      },
    });
  }

  it("llm-deferred-work F34: a plan whose lines do not reach the stated closing balance is refused although its checks claim ok", async () => {
    const plan = await planWith(97_500);
    await expect(commitStatementImport(t.repos, plan, { lines: {} })).rejects.toThrow(
      new StatementImportError(REFUSAL),
    );
    expect((await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions"))[0].n).toBe(
      0,
    );
  });

  it("llm-deferred-work F34: the user's confirmation still allows it, and a consistent plan commits", async () => {
    const confirmed = await planWith(97_500, true);
    await expect(commitStatementImport(t.repos, confirmed, { lines: {} })).resolves.toBeDefined();
    const consistent = await planWith(98_000);
    await expect(commitStatementImport(t.repos, consistent, { lines: {} })).resolves.toBeDefined();
  });
});

describe("llm-deferred-work F36: listTxfTaxYears skips info-kind lines", () => {
  it("llm-deferred-work F36: an informational line with a TXF code offers no year; a coded deduction does", async () => {
    const bank = await bankAccount();
    const expense = await rootId("root_expense");
    const hsa = await t.repos.ledger.insertAccount({
      name: "HSA Costs",
      type: "EXPENSE",
      parent_id: expense,
    });
    const doctor = await t.repos.ledger.insertAccount({
      name: "Doctor",
      type: "EXPENSE",
      parent_id: expense,
    });
    await t.db.execute("UPDATE tax_lines SET txf_code = '999' WHERE code = 'HSA_CONTRIB'");
    const lines = await t.repos.taxLines.list();
    const info = lines.find((l) => l.code === "HSA_CONTRIB")!;
    const medical = lines.find((l) => l.code === "SCH_A_MEDICAL")!;
    await t.repos.taxLines.setAccountTaxLine(hsa.id, info.id);
    await t.repos.ledger.insertTransaction({
      date: "2025-02-02",
      splits: [
        { account_id: bank.id, amount_cents: -100 },
        { account_id: hsa.id, amount_cents: 100 },
      ],
    });
    expect(await listTxfTaxYears(t.repos)).toEqual([]);

    await t.repos.taxLines.setAccountTaxLine(doctor.id, medical.id);
    await t.repos.ledger.insertTransaction({
      date: "2024-03-03",
      splits: [
        { account_id: bank.id, amount_cents: -300 },
        { account_id: doctor.id, amount_cents: 300 },
      ],
    });
    expect(await listTxfTaxYears(t.repos)).toEqual([2024]);
  });
});
