import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  annotateImportRowsWithDedup,
  commitReviewedImport,
  type ImportCommitProgress,
  type ImportReviewRow,
  aliasUpsertStatement,
  updateTransaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

/** `categories` are the non-system EXPENSE accounts (usable as a `FROM` clause). */
const CATEGORY_ACCOUNTS = "accounts WHERE type = 'EXPENSE' AND system_role IS NULL";

const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/excel");

type XlsxImportFixture = {
  source_file: string;
  candidates: Array<{
    date: string;
    amount_cents: number;
    source_sheet: string;
    source_row: number;
    source_col: number;
    occurrence_index: number;
  }>;
};

function loadXlsxImportFixture(fileName: string): { hash: string; fixture: XlsxImportFixture } {
  const bytes = readFileSync(resolve(FIXTURES_DIR, fileName));
  const fixture = JSON.parse(bytes.toString("utf8")) as XlsxImportFixture;
  const hash = createHash("sha256").update(bytes).digest("hex");
  return { hash, fixture };
}

describe("import review commit", () => {
  let t: TestDb;

  beforeEach(() => {
    t = openTestDb();
  });

  afterEach(() => {
    t.close();
  });

  async function tableCount(name: string): Promise<number> {
    const rows = await t.db.select<{ count: number }>(`SELECT COUNT(*) AS count FROM ${name}`);
    return rows[0].count;
  }

  function makeRow(partial: Partial<ImportReviewRow> = {}): ImportReviewRow {
    return {
      id: "r1",
      payee_name: "Power Co",
      account_name: "Checking",
      account_kind: "checking",
      category_name: "utilities",
      date: "2026-01-08",
      amount_cents: 4858,
      source_sheet: "2026",
      source_row: 2,
      source_col: 2,
      occurrence_index: 1,
      memo: null,
      dedup: { kind: "new" },
      ...partial,
    };
  }

  function fixtureRows(fixture: XlsxImportFixture): ImportReviewRow[] {
    return fixture.candidates.map((candidate, index) => ({
      id: `fixture-${index}`,
      payee_name: "Power Co",
      account_name: "Checking",
      account_kind: "checking" as const,
      category_name: "utilities",
      date: candidate.date,
      amount_cents: candidate.amount_cents,
      source_sheet: candidate.source_sheet,
      source_row: candidate.source_row,
      source_col: candidate.source_col,
      occurrence_index: candidate.occurrence_index,
      memo: null,
      dedup: { kind: "new" as const },
    }));
  }

  it("requires explicit keep/skip decisions for potential duplicates", async () => {
    await expect(
      commitReviewedImport(t.repos, {
        source_file: "fixture.xlsx",
        content_hash: "hash-1",
        rows: [
          makeRow({
            dedup: {
              kind: "potential_duplicate",
              decision: null,
              match_count: 1,
            },
          }),
        ],
      }),
    ).rejects.toThrow(/requires keep\/skip duplicate decision/i);
  });

  it("does not write to DB during dedup annotation review", async () => {
    const payee = await t.repos.payees.insert({ name: "Power Co" });
    const account = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });

    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: account.id,
      category_id: null,
      date: "2026-01-08",
      amount_cents: 4858,
      source: "xlsx",
      source_sheet: "2026",
      source_row: 2,
      source_col: 8,
      occurrence_index: 1,
    });

    const before = {
      payees: await tableCount("payees"),
      accounts: await tableCount("accounts"),
      categories: await tableCount(CATEGORY_ACCOUNTS),
      payments: await tableCount("transactions"),
      importLog: await tableCount("import_log"),
    };

    const rows = await annotateImportRowsWithDedup(t.repos, [makeRow()]);
    expect(rows[0].dedup.kind).toBe("potential_duplicate");

    expect(await tableCount("payees")).toBe(before.payees);
    expect(await tableCount("accounts")).toBe(before.accounts);
    expect(await tableCount(CATEGORY_ACCOUNTS)).toBe(before.categories);
    expect(await tableCount("transactions")).toBe(before.payments);
    expect(await tableCount("import_log")).toBe(before.importLog);
  });

  it("annotates exact duplicates when business key and source coordinates both match", async () => {
    const payee = await t.repos.payees.insert({ name: "Power Co" });
    const account = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });

    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: account.id,
      category_id: null,
      date: "2026-01-08",
      amount_cents: 4858,
      source: "xlsx",
      source_sheet: "2026",
      source_row: 2,
      source_col: 2,
      occurrence_index: 1,
    });

    const rows = await annotateImportRowsWithDedup(t.repos, [makeRow()]);
    expect(rows[0].dedup).toEqual({ kind: "exact_duplicate" });
  });

  it("issues a bounded number of dedup annotation queries independent of row count", async () => {
    await t.repos.payees.insert({ name: "Power Co" });
    await t.repos.accounts.insert({ name: "Checking", kind: "checking" });

    async function selectCountFor(rows: ImportReviewRow[]): Promise<number> {
      const before = t.calls.length;
      await annotateImportRowsWithDedup(t.repos, rows);
      return t.calls.slice(before).filter((call) => call.kind === "select").length;
    }

    const singleRowSelects = await selectCountFor([makeRow()]);

    const manyRows = Array.from({ length: 60 }, (_, index) =>
      makeRow({
        id: `bulk-${index}`,
        date: `2026-03-${String((index % 28) + 1).padStart(2, "0")}`,
        amount_cents: 1000 + index,
        source_col: 2 + index,
      }),
    );
    const manyRowSelects = await selectCountFor(manyRows);

    expect(manyRowSelects).toBe(singleRowSelects);
    expect(manyRowSelects).toBeLessThanOrEqual(6);
  });

  it("issues exactly one batch call per commit with no execute calls escaping it", async () => {
    const before = t.calls.length;

    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-one-batch",
      rows: [
        makeRow({ id: "r1" }),
        makeRow({ id: "r2", date: "2026-02-09", amount_cents: 4899, source_col: 3 }),
      ],
    });

    const during = t.calls.slice(before);
    expect(during.filter((call) => call.kind === "batch")).toHaveLength(1);
    expect(during.filter((call) => call.kind === "execute")).toHaveLength(0);

    expect(await tableCount("transactions")).toBe(2);
    expect(await tableCount("splits")).toBe(4);
    expect(await tableCount("import_log")).toBe(1);
  });

  it("rolls back payees/accounts/categories/payments/import_log on injected failure", async () => {
    // `accounts` starts with the seeded roots/system accounts: compare to the baseline.
    const baseline = {
      payees: await tableCount("payees"),
      accounts: await tableCount("accounts"),
      transactions: await tableCount("transactions"),
      splits: await tableCount("splits"),
      importLog: await tableCount("import_log"),
    };

    await expect(
      commitReviewedImport(t.repos, {
        source_file: "fixture.xlsx",
        content_hash: "hash-2",
        rows: [
          makeRow({ id: "r1", payee_name: "New Payee 1", account_name: "New Account 1" }),
          makeRow({
            id: "r2",
            payee_name: "New Payee 2",
            account_name: "New Account 2",
            source_row: 3,
          }),
        ],
        fail_after_insert_count: 1,
      }),
    ).rejects.toThrow(/injected failure/i);

    expect(await tableCount("payees")).toBe(baseline.payees);
    expect(await tableCount("accounts")).toBe(baseline.accounts);
    expect(await tableCount(CATEGORY_ACCOUNTS)).toBe(0);
    expect(await tableCount("transactions")).toBe(baseline.transactions);
    expect(await tableCount("splits")).toBe(baseline.splits);
    expect(await tableCount("import_log")).toBe(baseline.importLog);
  });

  it("blocks commit when a row transitions from new to potential duplicate at commit time", async () => {
    const payee = await t.repos.payees.insert({ name: "Power Co" });
    const account = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });

    const [annotatedRow] = await annotateImportRowsWithDedup(t.repos, [makeRow()]);
    expect(annotatedRow.dedup.kind).toBe("new");

    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: account.id,
      category_id: null,
      date: "2026-01-08",
      amount_cents: 4858,
      source: "xlsx",
      source_sheet: "2026",
      source_row: 2,
      source_col: 9,
      occurrence_index: 1,
    });

    await expect(
      commitReviewedImport(t.repos, {
        source_file: "fixture.xlsx",
        content_hash: "hash-stale-transition",
        rows: [annotatedRow],
      }),
    ).rejects.toThrow(/requires keep\/skip duplicate decision/i);

    expect(await tableCount("transactions")).toBe(1);
    expect(await tableCount("import_log")).toBe(0);
  });

  it("re-imports identical fixture content with zero new payments and zero new entity rows", async () => {
    const base = loadXlsxImportFixture("base.json");

    const first = await commitReviewedImport(t.repos, {
      source_file: base.fixture.source_file,
      content_hash: base.hash,
      rows: await annotateImportRowsWithDedup(t.repos, fixtureRows(base.fixture)),
    });
    expect(first.inserted_count).toBe(2);
    expect(
      first.inserted_count + first.skipped_exact_duplicates + first.skipped_potential_duplicates,
    ).toBe(base.fixture.candidates.length);

    const entityCountsAfterFirst = {
      payees: await tableCount("payees"),
      accounts: await tableCount("accounts"),
      categories: await tableCount(CATEGORY_ACCOUNTS),
    };

    const second = await commitReviewedImport(t.repos, {
      source_file: base.fixture.source_file,
      content_hash: base.hash,
      rows: await annotateImportRowsWithDedup(t.repos, fixtureRows(base.fixture)),
    });
    expect(second.inserted_count).toBe(0);
    expect(second.skipped_exact_duplicates).toBe(2);
    expect(
      second.inserted_count + second.skipped_exact_duplicates + second.skipped_potential_duplicates,
    ).toBe(base.fixture.candidates.length);

    // Entity idempotency at the table level: no new payees/accounts/categories.
    expect(await tableCount("payees")).toBe(entityCountsAfterFirst.payees);
    expect(await tableCount("accounts")).toBe(entityCountsAfterFirst.accounts);
    expect(await tableCount(CATEGORY_ACCOUNTS)).toBe(entityCountsAfterFirst.categories);

    expect(await tableCount("transactions")).toBe(2);
    expect(await tableCount("import_log")).toBe(2);
  });

  it("proposes and inserts exactly one payment for the one-new-cell fixture variant", async () => {
    const base = loadXlsxImportFixture("base.json");
    await commitReviewedImport(t.repos, {
      source_file: base.fixture.source_file,
      content_hash: base.hash,
      rows: await annotateImportRowsWithDedup(t.repos, fixtureRows(base.fixture)),
    });

    const extended = loadXlsxImportFixture("one-cell-extended.json");
    const annotated = await annotateImportRowsWithDedup(t.repos, fixtureRows(extended.fixture));
    expect(annotated.filter((row) => row.dedup.kind === "new")).toHaveLength(1);

    const result = await commitReviewedImport(t.repos, {
      source_file: extended.fixture.source_file,
      content_hash: extended.hash,
      rows: annotated,
    });
    expect(result.inserted_count).toBe(1);
    expect(result.skipped_exact_duplicates).toBe(2);
    expect(await tableCount("transactions")).toBe(3);
  });

  it("reconciles inserted + skipped counts with the input row count", async () => {
    const payee = await t.repos.payees.insert({ name: "Power Co" });
    const account = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });

    // Seeds: an exact-coordinate match for row B, business-key-only matches for rows C and D.
    for (const seed of [
      { date: "2026-04-01", amount_cents: 1111, source_col: 2 },
      { date: "2026-04-02", amount_cents: 2222, source_col: 8 },
      { date: "2026-04-03", amount_cents: 3333, source_col: 9 },
    ]) {
      await t.repos.payments.insert({
        payee_id: payee.id,
        account_id: account.id,
        category_id: null,
        date: seed.date,
        amount_cents: seed.amount_cents,
        source: "xlsx",
        source_sheet: "2026",
        source_row: 5,
        source_col: seed.source_col,
        occurrence_index: 1,
      });
    }

    const rows: ImportReviewRow[] = [
      makeRow({ id: "a-new", date: "2026-04-10", amount_cents: 9999, source_row: 9 }),
      makeRow({ id: "b-exact", date: "2026-04-01", amount_cents: 1111, source_row: 5 }),
      makeRow({
        id: "c-potential-skip",
        date: "2026-04-02",
        amount_cents: 2222,
        source_row: 5,
        source_col: 3,
        dedup: { kind: "potential_duplicate", decision: "skip", match_count: 1 },
      }),
      makeRow({
        id: "d-potential-keep",
        date: "2026-04-03",
        amount_cents: 3333,
        source_row: 5,
        source_col: 4,
        dedup: { kind: "potential_duplicate", decision: "keep", match_count: 1 },
      }),
    ];

    const result = await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-reconciliation",
      rows,
    });

    expect(result.inserted_count).toBe(2);
    expect(result.skipped_exact_duplicates).toBe(1);
    expect(result.skipped_potential_duplicates).toBe(1);
    expect(
      result.inserted_count + result.skipped_exact_duplicates + result.skipped_potential_duplicates,
    ).toBe(rows.length);

    expect(await tableCount("transactions")).toBe(3 + result.inserted_count);
    const log = await t.repos.importLog.list();
    expect(log).toHaveLength(1);
    expect(log[0].id).toBe(result.import_log_id);
    expect(log[0].row_count).toBe(rows.length);
  });

  it("creates each new entity once and resolves payment ids for it inside the batch", async () => {
    const rows: ImportReviewRow[] = [
      makeRow({
        id: "w1",
        payee_name: "Water & Sewer Co",
        account_name: "Visa Card",
        account_kind: "credit",
        category_name: "Utilities: Water",
        date: "2026-05-01",
        amount_cents: 1500,
        source_row: 3,
      }),
      makeRow({
        id: "w2",
        // Same entities, differently cased/padded — must NOT create duplicates.
        payee_name: "  water & sewer co ",
        account_name: "visa card",
        account_kind: "credit",
        category_name: "utilities: water",
        date: "2026-05-02",
        amount_cents: 1600,
        source_row: 3,
        source_col: 3,
      }),
    ];

    const result = await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-new-entities",
      rows,
    });
    expect(result.inserted_count).toBe(2);

    const payees = await t.repos.payees.list();
    const accounts = await t.repos.accounts.list();
    const categories = await t.repos.categories.list();
    expect(payees.map((row) => row.name)).toEqual(["Water & Sewer Co"]);
    expect(accounts.map((row) => row.name)).toEqual(["Visa Card"]);
    expect(accounts[0].kind).toBe("credit");
    expect(categories.map((row) => row.name)).toEqual(["Utilities: Water"]);

    const payments = await t.repos.payments.list({ from: "2026-05-01", to: "2026-05-31" });
    expect(payments).toHaveLength(2);
    for (const payment of payments) {
      expect(payment.payee_id).toBe(payees[0].id);
      expect(payment.account_id).toBe(accounts[0].id);
      expect(payment.category_id).toBe(categories[0].id);
    }
  });

  it("reuses an archived category instead of creating a duplicate row", async () => {
    const archived = await t.repos.categories.insert({ name: "utilities" });
    await t.repos.categories.archive(archived.id);

    const result = await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-archived-category",
      rows: [makeRow()],
    });
    expect(result.inserted_count).toBe(1);

    expect(await tableCount(CATEGORY_ACCOUNTS)).toBe(1);
    const [payment] = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    expect(payment.category_id).toBe(archived.id);
  });

  it("writes a balanced expense/funding split pair for every imported transaction", async () => {
    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-balanced",
      rows: [
        makeRow({ id: "b1" }),
        makeRow({ id: "b2", date: "2026-02-09", amount_cents: 4899, source_col: 3 }),
      ],
    });

    const sums = await t.db.select<{ transaction_id: number; total: number; n: number }>(
      `SELECT transaction_id, SUM(amount_cents) AS total, COUNT(*) AS n
       FROM splits GROUP BY transaction_id ORDER BY transaction_id`,
    );
    expect(sums).toHaveLength(2);
    expect(sums.every((row) => row.total === 0 && row.n === 2)).toBe(true);

    const payments = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    expect(payments).toHaveLength(2);
    for (const payment of payments) {
      const splits = await t.db.select<{ account_id: number; amount_cents: number }>(
        "SELECT account_id, amount_cents FROM splits WHERE transaction_id = ? ORDER BY id",
        [payment.id],
      );
      expect(splits).toEqual([
        { account_id: payment.category_id, amount_cents: payment.amount_cents },
        { account_id: payment.account_id, amount_cents: -payment.amount_cents },
      ]);
    }
  });

  it("never resolves a category name to a funding account or vice versa", async () => {
    const funding = await t.repos.accounts.insert({ name: "Shared", kind: "checking" });
    const category = await t.repos.categories.insert({ name: "Shared" });

    // Category named like an existing funding account.
    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-same-name-1",
      rows: [makeRow({ id: "s1", account_name: "Checking", category_name: "Shared" })],
    });
    // Funding account named like an existing category.
    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-same-name-2",
      rows: [
        makeRow({
          id: "s2",
          account_name: "Shared",
          category_name: null,
          date: "2026-02-02",
          source_row: 3,
        }),
      ],
    });

    const payments = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    const first = payments.find((payment) => payment.date === "2026-01-08")!;
    const second = payments.find((payment) => payment.date === "2026-02-02")!;
    expect(first.category_id).toBe(category.id);
    expect(first.account_id).not.toBe(funding.id);
    expect(second.account_id).toBe(funding.id);
    expect(second.category_id).toBeNull();
    // No duplicate "Shared" account of either type was created.
    expect(await tableCount("accounts WHERE name = 'Shared'")).toBe(2);
  });

  it("keeps a new category and a new funding account with the same name apart inside one batch", async () => {
    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-twin",
      rows: [
        makeRow({ id: "t1", account_name: "Twin", category_name: "Twin" }),
        // Category created BEFORE the same-named funding account (and the
        // reverse) so an unrestricted lowest-id lookup would pick the wrong one.
        makeRow({ id: "t2", account_name: "Other", category_name: "Twin2", source_row: 3 }),
        makeRow({ id: "t3", account_name: "Twin2", category_name: null, source_row: 4 }),
      ],
    });

    const payments = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    const accounts = await t.repos.accounts.list();
    const categories = await t.repos.categories.list();
    const accountId = (name: string) => accounts.find((row) => row.name === name)!.id;
    const categoryId = (name: string) => categories.find((row) => row.name === name)!.id;
    expect(accounts.map((row) => row.name).sort()).toEqual(["Other", "Twin", "Twin2"]);
    expect(categories.map((row) => row.name).sort()).toEqual(["Twin", "Twin2"]);
    expect(payments.map((p) => [p.account_id, p.category_id])).toEqual([
      [accountId("Twin"), categoryId("Twin")],
      [accountId("Other"), categoryId("Twin2")],
      [accountId("Twin2"), null],
    ]);
  });

  it("creates pending funding accounts with the right type, subtype and parent", async () => {
    const kinds = [
      ["checking", "ASSET", "bank", "root_asset"],
      ["cash", "ASSET", "cash", "root_asset"],
      ["credit", "LIABILITY", "credit_card", "root_liability"],
      ["savings", "ASSET", "savings", "root_asset"],
      ["loan", "LIABILITY", "loan", "root_liability"],
    ] as const;

    const rows = kinds.map(([kind], index) =>
      makeRow({
        id: `k${index}`,
        account_name: `Acct ${kind}`,
        account_kind: kind,
        category_name: null,
        source_row: 10 + index,
      }),
    );
    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-kinds",
      rows,
    });

    for (const [kind, type, subtype, rootRole] of kinds) {
      const [row] = await t.db.select<{
        type: string;
        subtype: string | null;
        placeholder: number;
        parent_role: string | null;
      }>(
        `SELECT a.type AS type, a.subtype AS subtype, a.placeholder AS placeholder, p.system_role AS parent_role
         FROM accounts a JOIN accounts p ON p.id = a.parent_id
         WHERE a.name = ?`,
        [`Acct ${kind}`],
      );
      expect(row).toEqual({ type, subtype, placeholder: 0, parent_role: rootRole });
    }
  });

  it("creates a pending category as an EXPENSE account under the expense root", async () => {
    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-new-category",
      rows: [makeRow()],
    });
    const [row] = await t.db.select<{ type: string; parent_role: string | null }>(
      `SELECT a.type AS type, p.system_role AS parent_role
       FROM accounts a JOIN accounts p ON p.id = a.parent_id WHERE a.name = 'utilities'`,
    );
    expect(row).toEqual({ type: "EXPENSE", parent_role: "root_expense" });
  });

  it("commits a $0.00 cell as a zero-amount transaction with two zero splits", async () => {
    const result = await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-zero",
      rows: [makeRow({ amount_cents: 0 })],
    });
    expect(result.inserted_count).toBe(1);

    const rows = await t.db.select<{ amount_cents: number; kind: string }>(
      `SELECT s.amount_cents AS amount_cents, typeof(s.amount_cents) AS kind
       FROM splits s JOIN transactions t ON t.id = s.transaction_id WHERE t.source = 'xlsx'`,
    );
    expect(rows).toEqual([
      { amount_cents: 0, kind: "integer" },
      { amount_cents: 0, kind: "integer" },
    ]);
    const [txn] = await t.db.select<{ import_amount_cents: number }>(
      "SELECT import_amount_cents FROM transactions",
    );
    expect(txn.import_amount_cents).toBe(0);
  });

  it("treats a cell whose transaction was edited into several splits as an exact duplicate", async () => {
    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-b23-1",
      rows: [makeRow()],
    });
    // Edit the imported transaction into three splits through the ledger: it
    // is no longer payment-shaped but keeps its xlsx identity snapshot.
    const [txn] = await t.db.select<{ id: number; payee_id: number; account_id: number }>(
      "SELECT id, payee_id, import_account_id AS account_id FROM transactions",
    );
    const [{ account_id: expenseId }] = await t.db.select<{ account_id: number }>(
      `SELECT s.account_id AS account_id FROM splits s
       JOIN accounts a ON a.id = s.account_id AND a.type = 'EXPENSE'
       WHERE s.transaction_id = ?`,
      [txn.id],
    );
    await updateTransaction(t.repos.ledger, txn.id, {
      date: "2026-01-08",
      payee_id: txn.payee_id,
      splits: [
        { account_id: expenseId, amount_cents: 3000 },
        { account_id: expenseId, amount_cents: 1858 },
        { account_id: txn.account_id, amount_cents: -4858 },
      ],
    });

    const before = {
      transactions: await tableCount("transactions"),
      splits: await tableCount("splits"),
      payees: await tableCount("payees"),
      accounts: await tableCount("accounts"),
      importLog: await tableCount("import_log"),
    };
    const annotated = await annotateImportRowsWithDedup(t.repos, [makeRow({ id: "again" })]);
    expect(annotated[0].dedup).toEqual({ kind: "exact_duplicate" });

    const result = await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-b23-2",
      rows: annotated,
    });
    expect(result.inserted_count).toBe(0);
    expect(result.skipped_exact_duplicates).toBe(1);
    expect(await tableCount("transactions")).toBe(before.transactions);
    expect(await tableCount("splits")).toBe(before.splits);
    expect(await tableCount("payees")).toBe(before.payees);
    expect(await tableCount("accounts")).toBe(before.accounts);
    expect(await tableCount("import_log")).toBe(before.importLog + 1);
  });

  it("fails loudly with the original error as cause when two rows in one commit share a cell identity", async () => {
    const before = {
      transactions: await tableCount("transactions"),
      splits: await tableCount("splits"),
      payees: await tableCount("payees"),
      accounts: await tableCount("accounts"),
      importLog: await tableCount("import_log"),
    };
    let caught: unknown;
    try {
      await commitReviewedImport(t.repos, {
        source_file: "fixture.xlsx",
        content_hash: "hash-b23-dup",
        rows: [makeRow({ id: "one" }), makeRow({ id: "two" })],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error & { cause?: unknown };
    expect(error.message).toMatch(/xlsx cell identity collides with an existing transaction/);
    expect(error.message).toMatch(/No rows were imported/);
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toMatch(/UNIQUE constraint failed: transactions\./);
    expect(await tableCount("transactions")).toBe(before.transactions);
    expect(await tableCount("splits")).toBe(before.splits);
    expect(await tableCount("payees")).toBe(before.payees);
    expect(await tableCount("accounts")).toBe(before.accounts);
    expect(await tableCount("import_log")).toBe(before.importLog);
  });

  it("reports per-stage progress: reading, annotating, building, committing, done", async () => {
    const progress: ImportCommitProgress[] = [];

    await commitReviewedImport(t.repos, {
      source_file: "fixture.xlsx",
      content_hash: "hash-progress",
      rows: [makeRow()],
      on_progress: (update) => progress.push(update),
    });

    expect(progress.map((update) => update.stage)).toEqual([
      "reading",
      "annotating",
      "building",
      "committing",
      "done",
    ]);
    expect(progress.every((update) => update.total_rows === 1)).toBe(true);
  });
});

describe("import review: category ids, aliases and alias-aware duplicates", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  function row(partial: Partial<ImportReviewRow> = {}): ImportReviewRow {
    return {
      id: "r1",
      payee_name: "Power Co",
      account_name: "Checking",
      account_kind: "checking",
      category_name: null,
      date: "2026-03-08",
      amount_cents: 1234,
      source_sheet: "S",
      source_row: 2,
      source_col: 2,
      occurrence_index: 1,
      memo: null,
      dedup: { kind: "new" },
      ...partial,
    };
  }
  async function rootId(role: "root_income" | "root_expense") {
    const a = await t.repos.ledger.getSystemAccount(role);
    if (a === null) throw new Error(role);
    return a.id;
  }
  async function count(table: string): Promise<number> {
    return (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
  }
  const commit = (rows: ImportReviewRow[]) =>
    commitReviewedImport(t.repos, { source_file: "f.xlsx", content_hash: "h", rows });

  it("posts to an INCOME category_id with the payment sign convention", async () => {
    const income = await t.repos.ledger.insertAccount({
      name: "Refunds",
      type: "INCOME",
      parent_id: await rootId("root_income"),
    });
    await commit([row({ category_id: income.id, category_name: "ignored name" })]);
    const splits = await t.db.select<{ account_id: number; amount_cents: number }>(
      "SELECT account_id, amount_cents FROM splits ORDER BY id",
    );
    // Convention for a payment: the category split is +amount, the funding account split is -amount.
    expect(splits[0]).toEqual({ account_id: income.id, amount_cents: 1234 });
    expect(splits[1].amount_cents).toBe(-1234);
    expect(splits[1].account_id).not.toBe(income.id);
    expect(await count("accounts WHERE name = 'ignored name'")).toBe(0);
  });

  it("refuses an archived, placeholder or missing category_id and writes nothing", async () => {
    const archived = await t.repos.ledger.insertAccount({
      name: "Old",
      type: "INCOME",
      parent_id: await rootId("root_income"),
    });
    await t.repos.ledger.archiveAccount(archived.id);
    const before = [await count("transactions"), await count("payees"), await count("import_log")];
    for (const id of [archived.id, await rootId("root_income"), 999_999]) {
      await expect(commit([row({ category_id: id })])).rejects.toThrow(/category_id/);
    }
    expect([await count("transactions"), await count("payees"), await count("import_log")]).toEqual(
      before,
    );
  });

  it("checks every category_id with a fixed number of queries, whatever the row count", async () => {
    const cat = await t.repos.ledger.insertAccount({
      name: "Refunds",
      type: "INCOME",
      parent_id: await rootId("root_income"),
    });
    const selectsFor = async (n: number): Promise<number> => {
      const rows = Array.from({ length: n }, (_, i) =>
        row({
          id: `b${n}-${i}`,
          date: `2026-0${n === 1 ? 4 : 5}-${String(i + 1).padStart(2, "0")}`,
          source_row: 100 + i + (n === 1 ? 0 : 50),
          category_id: cat.id,
        }),
      );
      const before = t.calls.length;
      await commit(rows);
      return t.calls
        .slice(before)
        .filter((c) => c.kind === "select" && /FROM accounts WHERE id = \?/.test(c.sql)).length;
    };
    const one = await selectsFor(1);
    const many = await selectsFor(12);
    expect(one).toBe(0);
    expect(many).toBe(0);
  });

  it("flags a re-read row whose cell moved as a potential duplicate, never as new", async () => {
    await commit([row({ id: "first", source_row: 2, source_col: 2 })]);
    const [moved] = await annotateImportRowsWithDedup(t.repos, [
      row({ id: "moved", source_row: 40, source_col: 5 }),
    ]);
    expect(moved.dedup).toEqual({ kind: "potential_duplicate", decision: null, match_count: 1 });
  });

  it("cannot recognise an edited re-read row: the stored data has no row content to compare", async () => {
    await commit([row({ id: "first", source_row: 2, source_col: 2 })]);
    const [edited] = await annotateImportRowsWithDedup(t.repos, [
      row({ id: "edited", amount_cents: 9999, source_row: 2, source_col: 2 }),
    ]);
    // Documented limit of IMP-B37: without a schema change the edited cell reads as new.
    expect(edited.dedup.kind).toBe("new");
  });

  it("refuses the row's own account as its category", async () => {
    await commit([row({ id: "seed" })]);
    const own = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE name = 'Checking'",
    );
    await expect(
      commit([row({ id: "r2", source_row: 9, amount_cents: 7, category_id: own[0].id })]),
    ).rejects.toThrow(/category_id/);
  });

  it("recognises rows imported under payee A after an alias A to B is learned", async () => {
    const oldRows = [
      row({ id: "a", source_row: 2 }),
      row({ id: "b", source_row: 3, amount_cents: 99 }),
    ];
    await commit(oldRows);
    const b = await t.repos.payees.insert({ name: "Power Company" });
    await t.repos.batch([aliasUpsertStatement("power co", { payee_id: b.id })]);
    const reread = [
      ...oldRows.map((r) => ({
        ...r,
        payee_name: "Power Company",
        source_payee_label: "Power Co",
      })),
      row({
        id: "c",
        source_row: 4,
        amount_cents: 555,
        payee_name: "Power Company",
        source_payee_label: "Power Co",
      }),
    ];
    const annotated = await annotateImportRowsWithDedup(t.repos, reread);
    expect(annotated.map((r) => r.dedup.kind)).toEqual([
      "exact_duplicate",
      "exact_duplicate",
      "new",
    ]);
    const result = await commit(annotated);
    expect(result.inserted_count).toBe(1);
    expect(result.skipped_exact_duplicates).toBe(2);
    expect(await count("transactions")).toBe(3);
  });

  it("without the label the same rows are not recognised", async () => {
    await commit([row()]);
    await t.repos.payees.insert({ name: "Power Company" });
    const [r] = await annotateImportRowsWithDedup(t.repos, [row({ payee_name: "Power Company" })]);
    expect(r.dedup).toEqual({ kind: "potential_duplicate", decision: null, match_count: 1 });
  });

  it("remembers a workbook label only when the user set the payee", async () => {
    await commit([
      row({ id: "x", source_payee_label: "Gas Co 1", payee_name: "Gas Company" }),
      row({
        id: "y",
        source_row: 3,
        source_payee_label: "Water Co 9",
        payee_name: "Water Company",
        payee_set_by_user: true,
      }),
    ]);
    const found = await t.repos.payeeAliases.findByKeys(["gas co", "water co"]);
    expect(found.map((a) => [a.alias_key, a.payee_name])).toEqual([["water co", "Water Company"]]);
  });

  it("writes no alias for conflicting rows of one import", async () => {
    await commit([
      row({
        id: "x",
        source_payee_label: "Fuel Stop 1",
        payee_name: "One",
        payee_set_by_user: true,
      }),
      row({
        id: "y",
        source_row: 3,
        source_payee_label: "Fuel Stop 2",
        payee_name: "Two",
        payee_set_by_user: true,
      }),
    ]);
    expect(await count("payee_aliases")).toBe(0);
  });

  it("points the transaction and the alias at the same payee, even beside an archived namesake", async () => {
    const old = await t.repos.payees.insert({ name: "Twin Co" });
    await t.repos.payees.archive(old.id);
    await commit([
      row({
        id: "n",
        source_payee_label: "Fresh Co 1",
        payee_name: "Fresh Co",
        payee_set_by_user: true,
      }),
      row({
        id: "m",
        source_row: 3,
        source_payee_label: "Twin Co 7",
        payee_name: "Twin Co",
        payee_set_by_user: true,
      }),
    ]);
    const tx = await t.db.select<{ payee_id: number }>(
      "SELECT payee_id FROM transactions ORDER BY id",
    );
    const aliases = await t.db.select<{ alias_key: string; payee_id: number }>(
      "SELECT alias_key, payee_id FROM payee_aliases ORDER BY alias_key",
    );
    expect(aliases.find((a) => a.alias_key === "fresh co")?.payee_id).toBe(tx[0].payee_id);
    expect(aliases.find((a) => a.alias_key === "twin co")?.payee_id).toBe(tx[1].payee_id);
  });

  it("prefers a live payee over an archived namesake and keeps the alias on it", async () => {
    const archived = await t.db.execute("INSERT INTO payees (name, archived) VALUES ('ACME', 1)");
    const live = await t.repos.payees.insert({ name: "Acme" });
    await commit([
      row({ source_payee_label: "Acme Store 4", payee_name: "Acme", payee_set_by_user: true }),
    ]);
    const tx = await t.db.select<{ payee_id: number }>("SELECT payee_id FROM transactions");
    const al = await t.db.select<{ payee_id: number }>("SELECT payee_id FROM payee_aliases");
    expect(tx[0].payee_id).toBe(live.id);
    expect(al[0].payee_id).toBe(live.id);
    expect(live.id).not.toBe(archived.lastInsertId);
  });

  it("recognises rows posted under an archived payee once a live one has the same name", async () => {
    await commit([row({ payee_name: "Acme" })]);
    const [old] = await t.db.select<{ id: number }>("SELECT id FROM payees WHERE name = 'Acme'");
    await t.repos.payees.archive(old.id);
    const live = await t.repos.payees.insert({ name: "Acme" });
    const label = row({ payee_name: "Other Co", source_payee_label: "Acme" });
    const reread = await annotateImportRowsWithDedup(t.repos, [row({ payee_name: "Acme" }), label]);
    expect(reread.map((r) => r.dedup.kind)).toEqual(["exact_duplicate", "exact_duplicate"]);
    // Also when the review annotation is stale.
    const result = await commit([row({ payee_name: "Acme" })]);
    expect([result.inserted_count, result.skipped_exact_duplicates]).toEqual([0, 1]);
    // A new row still posts under the live payee.
    await commit([row({ payee_name: "Acme", source_row: 8, amount_cents: 77 })]);
    const tx = await t.db.select<{ payee_id: number }>(
      "SELECT payee_id FROM transactions ORDER BY id",
    );
    expect(tx.map((r) => r.payee_id)).toEqual([old.id, live.id]);
  });

  it("posts to the live payee whose name is exactly the row's, beside a case twin", async () => {
    const upper = await t.repos.payees.insert({ name: "ACME" });
    const mixed = await t.repos.payees.insert({ name: "Acme" });
    await commit([
      row({ id: "u", payee_name: "ACME", source_payee_label: "Zork 1", payee_set_by_user: true }),
      row({
        id: "m",
        source_row: 3,
        amount_cents: 88,
        payee_name: "Acme",
        source_payee_label: "Quux Shop 1",
        payee_set_by_user: true,
      }),
    ]);
    const tx = await t.db.select<{ payee_id: number }>(
      "SELECT payee_id FROM transactions ORDER BY id",
    );
    expect(tx.map((r) => r.payee_id)).toEqual([upper.id, mixed.id]);
    const al = await t.db.select<{ payee_id: number }>(
      "SELECT payee_id FROM payee_aliases ORDER BY alias_key DESC",
    );
    expect(al.map((r) => r.payee_id)).toEqual([upper.id, mixed.id]);
    expect(await count("payees")).toBe(2);
  });

  it("rolls back the alias with the rest when the batch fails", async () => {
    await expect(
      commitReviewedImport(t.repos, {
        source_file: "f.xlsx",
        content_hash: "h",
        rows: [
          row({
            source_payee_label: "Gas Co 1",
            payee_name: "Gas Company",
            payee_set_by_user: true,
          }),
        ],
        fail_after_insert_count: 1,
      }),
    ).rejects.toThrow();
    expect(await count("payee_aliases")).toBe(0);
    expect(await count("transactions")).toBe(0);
    expect(await count("payees")).toBe(0);
  });
});

describe("import review: duplicates found by the source cell", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  function row(partial: Partial<ImportReviewRow> = {}): ImportReviewRow {
    return {
      id: "r1",
      payee_name: "Alpha Shop",
      account_name: "Checking",
      account_kind: "checking",
      category_name: null,
      date: "2026-04-03",
      amount_cents: 2750,
      source_sheet: "S",
      source_row: 2,
      source_col: 2,
      occurrence_index: 1,
      memo: null,
      dedup: { kind: "new" },
      ...partial,
    };
  }
  async function count(table: string): Promise<number> {
    return (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
  }
  const commit = (rows: ImportReviewRow[]) =>
    commitReviewedImport(t.repos, { source_file: "f.xlsx", content_hash: "h", rows });
  const kinds = (rows: ImportReviewRow[]) => rows.map((r) => r.dedup.kind);

  it("flags old rows split over two hand-picked payees, and nothing posts twice after skip", async () => {
    const old = [
      row({ id: "a", source_row: 2, payee_name: "Alpha Shop" }),
      row({ id: "b", source_row: 3, amount_cents: 910, payee_name: "Beta Shop" }),
      row({ id: "c", source_row: 4, amount_cents: 15, payee_name: "Alpha Shop" }),
    ];
    await commit(old);
    expect(await count("transactions")).toBe(3);

    const reread = [
      ...old.map((r) => ({ ...r, payee_name: "Gamma Shop", source_payee_label: "Corner Shop" })),
      row({ id: "d", source_row: 9, amount_cents: 333, payee_name: "Gamma Shop" }),
    ];
    const annotated = await annotateImportRowsWithDedup(t.repos, reread);
    expect(kinds(annotated)).toEqual([
      "potential_duplicate",
      "potential_duplicate",
      "potential_duplicate",
      "new",
    ]);
    expect(annotated[0].dedup).toMatchObject({ match_count: 1 });

    const decided = annotated.map((r) =>
      r.dedup.kind === "potential_duplicate"
        ? { ...r, dedup: { ...r.dedup, decision: "skip" as const } }
        : r,
    );
    const result = await commit(decided);
    expect(result.inserted_count).toBe(1);
    expect(result.skipped_potential_duplicates).toBe(3);
    expect(await count("transactions")).toBe(4);
  });

  it("flags old rows after the alias was moved to another payee", async () => {
    const old = [row({ id: "a", payee_name: "Fuel A", source_payee_label: "Fuel Stop" })];
    await commit(old);
    const fuelB = await t.repos.payees.insert({ name: "Fuel B" });
    await t.repos.batch([aliasUpsertStatement("fuel stop", { payee_id: fuelB.id })]);

    const annotated = await annotateImportRowsWithDedup(t.repos, [
      row({ id: "a", payee_name: "Fuel B", source_payee_label: "Fuel Stop" }),
      row({ id: "n", source_row: 8, amount_cents: 41, payee_name: "Fuel B" }),
    ]);
    expect(kinds(annotated)).toEqual(["potential_duplicate", "new"]);
  });

  it("never calls a different payee on an old cell an exact duplicate, and keep posts it", async () => {
    await commit([row({ payee_name: "Alpha Shop" })]);
    const [flagged] = await annotateImportRowsWithDedup(t.repos, [row({ payee_name: "Zed Shop" })]);
    expect(flagged.dedup).toEqual({ kind: "potential_duplicate", decision: null, match_count: 1 });

    const kept = { ...flagged, dedup: { ...flagged.dedup, decision: "keep" as const } };
    const result = await commit([kept as ImportReviewRow]);
    expect(result.inserted_count).toBe(1);
    expect(await count("transactions")).toBe(2);
    const payees = await t.db.select<{ name: string }>(
      "SELECT p.name AS name FROM transactions t JOIN payees p ON p.id = t.payee_id ORDER BY t.id",
    );
    expect(payees.map((p) => p.name)).toEqual(["Alpha Shop", "Zed Shop"]);
  });

  it("refuses an undecided row marked new on an old cell under another payee, and keep posts it", async () => {
    await commit([row({ payee_name: "Alpha Shop" })]);
    const stale = row({ payee_name: "Zed Shop", dedup: { kind: "new" } });
    const before = [await count("transactions"), await count("payees"), await count("import_log")];
    await expect(commit([stale])).rejects.toThrow(/requires keep\/skip duplicate decision/);
    expect([await count("transactions"), await count("payees"), await count("import_log")]).toEqual(
      before,
    );

    const kept = {
      ...stale,
      dedup: { kind: "potential_duplicate" as const, decision: "keep" as const, match_count: 1 },
    };
    const result = await commit([kept]);
    expect(result.inserted_count).toBe(1);
    expect(await count("transactions")).toBe(2);
  });

  it("lets a payee match win and counts each transaction once", async () => {
    await commit([row()]);
    const [same] = await annotateImportRowsWithDedup(t.repos, [row()]);
    expect(same.dedup).toEqual({ kind: "exact_duplicate" });
    // Same payee and date and amount on another cell: potential with one match, not two.
    const [moved] = await annotateImportRowsWithDedup(t.repos, [row({ source_row: 7 })]);
    expect(moved.dedup).toEqual({ kind: "potential_duplicate", decision: null, match_count: 1 });
  });

  it("skips the cell query when every row already has a payee answer", async () => {
    await commit([row()]);
    const spy = vi.spyOn(t.repos.ledger, "listXlsxIdentitiesByCell");
    await annotateImportRowsWithDedup(t.repos, [row(), row({ source_row: 7 })]);
    expect(spy).not.toHaveBeenCalled();
    await annotateImportRowsWithDedup(t.repos, [row({ payee_name: "Zed Shop" })]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
