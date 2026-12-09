import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StatementImportError,
  createStatementsRepo,
  type CsvMapping,
  type LedgerAccount,
  type StatementCommitInput,
  type StatementsRepo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repo: StatementsRepo;
let checking: LedgerAccount;
let savings: LedgerAccount;
let groceries: LedgerAccount;
let salary: LedgerAccount;

const MAPPING: CsvMapping = {
  delimiter: ",",
  has_header: true,
  date_column: 0,
  date_format: "YYYY-MM-DD",
  description_column: 1,
  memo_column: null,
  amount: { kind: "signed", column: 2 },
  invert_sign: false,
};

async function root(role: "root_asset" | "root_income" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function addTxn(
  date: string,
  payeeId: number | null,
  splits: { account: number; amount: number; state?: string }[],
): Promise<number> {
  const r = await t.db.execute("INSERT INTO transactions (date, payee_id) VALUES (?, ?)", [
    date,
    payeeId,
  ]);
  for (const s of splits) {
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents, reconcile_state) VALUES (?, ?, ?, ?)",
      [r.lastInsertId, s.account, s.amount, s.state ?? "n"],
    );
  }
  return r.lastInsertId;
}

async function addPayee(name: string, extra = ""): Promise<number> {
  const r = await t.db.execute(
    `INSERT INTO payees (name${extra ? ", " + extra : ""}) VALUES (?${extra ? ", 1" : ""})`,
    [name],
  );
  return r.lastInsertId;
}

async function splitState(txnId: number, accountId: number): Promise<string> {
  const rows = await t.db.select<{ reconcile_state: string }>(
    "SELECT reconcile_state FROM splits WHERE transaction_id = ? AND account_id = ?",
    [txnId, accountId],
  );
  return rows[0].reconcile_state;
}

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of [
    "statement_imports",
    "statement_import_lines",
    "statement_accounts",
    "csv_profiles",
    "transactions",
    "splits",
    "payees",
  ]) {
    const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
    out[table] = rows[0].n;
  }
  return out;
}

function baseInput(overrides: Partial<StatementCommitInput> = {}): StatementCommitInput {
  return {
    account_id: checking.id,
    format: "ofx",
    source_file: "march.ofx",
    content_hash: "h1",
    period_start: "2024-03-01",
    period_end: "2024-03-31",
    ledger_balance: { amount_cents: 12345, date: "2024-03-31" },
    statement_key: "ofx:111:222",
    csv_profile: null,
    payees_to_create: [],
    created: [],
    linked: [],
    ignored: [],
    skipped_count: 0,
    unparsed_count: 0,
    ...overrides,
  };
}

beforeEach(async () => {
  t = openTestDb();
  repo = t.repos.statements;
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking S",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await root("root_asset")).id,
  });
  savings = await ledger.insertAccount({
    name: "Savings S",
    type: "ASSET",
    subtype: "savings",
    parent_id: (await root("root_asset")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries S",
    type: "EXPENSE",
    parent_id: (await root("root_expense")).id,
  });
  salary = await ledger.insertAccount({
    name: "Salary S",
    type: "INCOME",
    parent_id: (await root("root_income")).id,
  });
});

afterEach(() => t.close());

describe("lookups", () => {
  it("findStatementAccount returns the mapped account or null", async () => {
    expect(await repo.findStatementAccount("ofx:1:2")).toBeNull();
    await t.db.execute("INSERT INTO statement_accounts (statement_key, account_id) VALUES (?, ?)", [
      "ofx:1:2",
      savings.id,
    ]);
    expect(await repo.findStatementAccount("ofx:1:2")).toBe(savings.id);
  });

  it("findCsvProfile picks the newest updated_at, ties to the highest account id", async () => {
    const insert = (account: number, sig: string, at: string, delim: string) =>
      t.db.execute(
        "INSERT INTO csv_profiles (account_id, header_signature, mapping_json, updated_at) VALUES (?, ?, ?, ?)",
        [account, sig, JSON.stringify({ ...MAPPING, delimiter: delim }), at],
      );
    await insert(checking.id, "date|desc", "2024-01-01 00:00:00", ";");
    await insert(savings.id, "date|desc", "2024-02-01 00:00:00", "\t");
    expect((await repo.findCsvProfile("date|desc"))?.account_id).toBe(savings.id);
    await insert(groceries.id, "date|desc", "2024-02-01 00:00:00", ",");
    const tie = await repo.findCsvProfile("date|desc");
    expect(tie?.account_id).toBe(groceries.id);
    expect(tie?.mapping.delimiter).toBe(",");
    expect(await repo.findCsvProfile("nope")).toBeNull();
  });

  it("getCsvProfile returns signature and parsed mapping or null", async () => {
    expect(await repo.getCsvProfile(checking.id)).toBeNull();
    await t.db.execute(
      "INSERT INTO csv_profiles (account_id, header_signature, mapping_json) VALUES (?, ?, ?)",
      [checking.id, "a|b", JSON.stringify(MAPPING)],
    );
    expect(await repo.getCsvProfile(checking.id)).toEqual({
      header_signature: "a|b",
      mapping: MAPPING,
    });
  });

  it("listLineRecords filters by account and keys, chunks, and skips the query for empty input", async () => {
    await repo.commitImport(
      baseInput({
        created: [
          {
            line_key: "k1",
            date: "2024-03-02",
            amount_cents: -100,
            payee: null,
            memo: null,
            counterpart_account_id: groceries.id,
          },
        ],
        ignored: [{ line_key: "k2" }, { line_key: "k3" }],
      }),
    );
    const before = t.calls.length;
    expect(await repo.listLineRecords(checking.id, [])).toEqual([]);
    expect(t.calls.length).toBe(before);
    const rows = await repo.listLineRecords(checking.id, ["k1", "k3", "zzz"]);
    expect(rows.map((r) => [r.line_key, r.action])).toEqual([
      ["k1", "created"],
      ["k3", "ignored"],
    ]);
    expect(rows[1].transaction_id).toBeNull();
    expect(await repo.listLineRecords(savings.id, ["k1"])).toEqual([]);
    const selectsBefore = t.calls.filter((c) => c.kind === "select").length;
    const keys = Array.from({ length: 1001 }, (_, i) => `x${i}`);
    expect(await repo.listLineRecords(checking.id, keys)).toEqual([]);
    expect(t.calls.filter((c) => c.kind === "select").length - selectsBefore).toBe(3);
  });

  it("listMatchCandidates applies window, split count, state and already-imported rules", async () => {
    const payee = await addPayee("Corner Shop");
    const ok = await addTxn("2024-03-10", payee, [
      { account: checking.id, amount: -500 },
      { account: groceries.id, amount: 500 },
    ]);
    const cleared = await addTxn("2024-03-11", null, [
      { account: checking.id, amount: -600, state: "c" },
      { account: groceries.id, amount: 600 },
    ]);
    await addTxn("2024-03-12", null, [
      { account: checking.id, amount: -700, state: "y" },
      { account: groceries.id, amount: 700 },
    ]);
    await addTxn("2024-02-28", null, [
      { account: checking.id, amount: -800 },
      { account: groceries.id, amount: 800 },
    ]);
    await addTxn("2024-03-13", null, [
      { account: checking.id, amount: -450 },
      { account: checking.id, amount: -450 },
      { account: groceries.id, amount: 900 },
    ]);
    await addTxn("2024-03-14", null, [
      { account: savings.id, amount: -100 },
      { account: groceries.id, amount: 100 },
    ]);
    const linkedAlready = await addTxn("2024-03-15", null, [
      { account: checking.id, amount: -900 },
      { account: groceries.id, amount: 900 },
    ]);
    await repo.commitImport(
      baseInput({ linked: [{ line_key: "L", transaction_id: linkedAlready }] }),
    );
    const rows = await repo.listMatchCandidates(checking.id, "2024-03-01", "2024-03-31");
    expect(rows).toEqual([
      {
        transaction_id: ok,
        date: "2024-03-10",
        amount_cents: -500,
        payee_name: "Corner Shop",
        memo: null,
        reconcile_state: "n",
      },
      {
        transaction_id: cleared,
        date: "2024-03-11",
        amount_cents: -600,
        payee_name: null,
        memo: null,
        reconcile_state: "c",
      },
    ]);
  });

  it("findPayeesByName is case-insensitive, skips archived, returns the lowest id per name", async () => {
    const first = await addPayee("Acme Co");
    await addPayee("ACME CO");
    await addPayee("Gone Inc", "archived");
    const other = await addPayee("Beta");
    const rows = await repo.findPayeesByName(["acme co", "GONE INC", "beta", "missing"]);
    expect(rows).toEqual([
      { id: first, name: "Acme Co", default_category_id: null },
      { id: other, name: "Beta", default_category_id: null },
    ]);
    const accented = await addPayee("CAFÉ ZOË");
    expect(await repo.findPayeesByName(["CAFÉ ZOË"])).toEqual([
      { id: accented, name: "CAFÉ ZOË", default_category_id: null },
    ]);
    expect(await repo.findPayeesByName([])).toEqual([]);
  });

  it("lastCounterparts uses the expense/income split, else the other split, and skips bad counterparts", async () => {
    // Path 1: INCOME/EXPENSE split wins (newest transaction).
    const p1 = await addPayee("P1");
    await addTxn("2024-01-01", p1, [
      { account: checking.id, amount: -100 },
      { account: salary.id, amount: 100 },
    ]);
    await addTxn("2024-02-01", p1, [
      { account: checking.id, amount: -100 },
      { account: groceries.id, amount: 100 },
    ]);
    // Path 2: transfer; the other split is the counterpart.
    const p2 = await addPayee("P2");
    await addTxn("2024-02-01", p2, [
      { account: checking.id, amount: -300 },
      { account: savings.id, amount: 300 },
    ]);
    // Path 3: newest has a placeholder counterpart and 3 splits elsewhere; older valid one is used.
    const p3 = await addPayee("P3");
    await addTxn("2024-01-05", p3, [
      { account: checking.id, amount: -50 },
      { account: groceries.id, amount: 50 },
    ]);
    const placeholderRoot = await root("root_expense");
    await addTxn("2024-03-05", p3, [
      { account: checking.id, amount: -60 },
      { account: placeholderRoot.id, amount: 60 },
    ]);
    // Payee with only a 3-split transaction yields nothing; neither does one with an excluded counterpart.
    const p4 = await addPayee("P4");
    await addTxn("2024-03-01", p4, [
      { account: checking.id, amount: -10 },
      { account: groceries.id, amount: 5 },
      { account: groceries.id, amount: 5 },
    ]);
    const rows = await repo.lastCounterparts([p1, p2, p3, p4], checking.id);
    expect(rows.sort((a, b) => a.payee_id - b.payee_id)).toEqual([
      { payee_id: p1, account_id: groceries.id },
      { payee_id: p2, account_id: savings.id },
      { payee_id: p3, account_id: groceries.id },
    ]);
    // Archived counterpart is passed over.
    await t.db.execute("UPDATE accounts SET archived = 1 WHERE id = ?", [savings.id]);
    expect(await repo.lastCounterparts([p2], checking.id)).toEqual([]);
    expect(await repo.lastCounterparts([], checking.id)).toEqual([]);
  });
});

describe("commitImport", () => {
  async function seedScenario() {
    const existingPayee = await addPayee("Existing Payee");
    const e1 = await addTxn("2024-03-05", null, [
      { account: checking.id, amount: -1500, state: "n" },
      { account: groceries.id, amount: 1500 },
    ]);
    const e2 = await addTxn("2024-03-06", null, [
      { account: checking.id, amount: -700, state: "c" },
      { account: groceries.id, amount: 700 },
    ]);
    const input = baseInput({
      csv_profile: { header_signature: "date|desc|amt", mapping: MAPPING },
      payees_to_create: ["New Payee"],
      created: [
        {
          line_key: "c1",
          date: "2024-03-07",
          amount_cents: -2500,
          payee: { name: "New Payee" },
          memo: "m1",
          counterpart_account_id: groceries.id,
        },
        {
          line_key: "c2",
          date: "2024-03-08",
          amount_cents: 10000,
          payee: { payee_id: existingPayee },
          memo: null,
          counterpart_account_id: salary.id,
        },
        {
          line_key: "c3",
          date: "2024-03-09",
          amount_cents: -5,
          payee: null,
          memo: null,
          counterpart_account_id: groceries.id,
        },
      ],
      linked: [
        { line_key: "l1", transaction_id: e1 },
        { line_key: "l2", transaction_id: e2 },
      ],
      ignored: [{ line_key: "i1" }],
      skipped_count: 4,
      unparsed_count: 2,
    });
    return { existingPayee, e1, e2, input };
  }

  it("writes literal rows to all tables in one batch", async () => {
    const { existingPayee, e1, e2, input } = await seedScenario();
    const callsBefore = t.calls.length;
    const result = await repo.commitImport(input);
    expect(result).toEqual({
      import_id: 1,
      created_count: 3,
      linked_count: 2,
      ignored_count: 1,
      skipped_count: 4,
      unparsed_count: 2,
    });
    expect(t.calls.slice(callsBefore).map((c) => c.kind)).toEqual(["batch"]);

    const imp = await t.db.select("SELECT * FROM statement_imports");
    expect(imp).toEqual([
      expect.objectContaining({
        id: 1,
        account_id: checking.id,
        format: "ofx",
        source_file: "march.ofx",
        content_hash: "h1",
        period_start: "2024-03-01",
        period_end: "2024-03-31",
        ledger_balance_cents: 12345,
        ledger_balance_date: "2024-03-31",
        created_count: 3,
        linked_count: 2,
        ignored_count: 1,
        skipped_count: 4,
        unparsed_count: 2,
        undone_at: null,
      }),
    ]);

    const payees = await t.db.select<{ id: number; name: string }>(
      "SELECT id, name FROM payees WHERE name = 'New Payee'",
    );
    expect(payees).toHaveLength(1);

    const txns = await t.db.select<{
      id: number;
      date: string;
      payee_id: number | null;
      memo: string | null;
      source: string;
    }>("SELECT id, date, payee_id, memo, source FROM transactions WHERE id > ? ORDER BY id", [e2]);
    expect(txns.map((x) => [x.date, x.payee_id, x.memo, x.source])).toEqual([
      ["2024-03-07", payees[0].id, "m1", "manual"],
      ["2024-03-08", existingPayee, null, "manual"],
      ["2024-03-09", null, null, "manual"],
    ]);

    const splitsOf = (id: number) =>
      t.db.select<{ account_id: number; amount_cents: number; reconcile_state: string }>(
        "SELECT account_id, amount_cents, reconcile_state FROM splits WHERE transaction_id = ? ORDER BY id",
        [id],
      );
    expect(await splitsOf(txns[0].id)).toEqual([
      { account_id: checking.id, amount_cents: -2500, reconcile_state: "c" },
      { account_id: groceries.id, amount_cents: 2500, reconcile_state: "n" },
    ]);
    expect(await splitsOf(txns[1].id)).toEqual([
      { account_id: checking.id, amount_cents: 10000, reconcile_state: "c" },
      { account_id: salary.id, amount_cents: -10000, reconcile_state: "n" },
    ]);
    expect(await splitsOf(txns[2].id)).toEqual([
      { account_id: checking.id, amount_cents: -5, reconcile_state: "c" },
      { account_id: groceries.id, amount_cents: 5, reconcile_state: "n" },
    ]);

    const lines = await t.db.select("SELECT * FROM statement_import_lines ORDER BY id");
    expect(lines).toEqual([
      expect.objectContaining({
        line_key: "c1",
        action: "created",
        transaction_id: txns[0].id,
        prior_state: null,
        import_id: 1,
      }),
      expect.objectContaining({ line_key: "c2", action: "created", transaction_id: txns[1].id }),
      expect.objectContaining({ line_key: "c3", action: "created", transaction_id: txns[2].id }),
      expect.objectContaining({
        line_key: "l1",
        action: "linked",
        transaction_id: e1,
        prior_state: "n",
      }),
      expect.objectContaining({
        line_key: "l2",
        action: "linked",
        transaction_id: e2,
        prior_state: "c",
      }),
      expect.objectContaining({
        line_key: "i1",
        action: "ignored",
        transaction_id: null,
        prior_state: null,
      }),
    ]);
    expect(await splitState(e1, checking.id)).toBe("c");
    expect(await splitState(e2, checking.id)).toBe("c");

    expect(await t.db.select("SELECT statement_key, account_id FROM statement_accounts")).toEqual([
      { statement_key: "ofx:111:222", account_id: checking.id },
    ]);
    expect(await repo.getCsvProfile(checking.id)).toEqual({
      header_signature: "date|desc|amt",
      mapping: MAPPING,
    });
  });

  it("upserts statement_accounts and csv_profiles on repeat commits", async () => {
    await repo.commitImport(
      baseInput({ csv_profile: { header_signature: "a", mapping: MAPPING } }),
    );
    await repo.commitImport(
      baseInput({
        account_id: savings.id,
        statement_key: "ofx:111:222",
        csv_profile: { header_signature: "b", mapping: { ...MAPPING, delimiter: ";" } },
      }),
    );
    expect(await repo.findStatementAccount("ofx:111:222")).toBe(savings.id);
    await repo.commitImport(
      baseInput({
        csv_profile: { header_signature: "c", mapping: { ...MAPPING, delimiter: "\t" } },
      }),
    );
    expect((await repo.getCsvProfile(checking.id))?.header_signature).toBe("c");
    expect((await counts()).csv_profiles).toBe(2);
  });

  it("rolls everything back when a statement fails mid-batch", async () => {
    const { input } = await seedScenario();
    const before = await counts();
    await expect(repo.commitImport({ ...input, fail_after_statement_count: 8 })).rejects.toThrow();
    expect(await counts()).toEqual(before);
  });

  it("refuses a duplicate line key with the stale-review message and writes nothing", async () => {
    await repo.commitImport(baseInput({ ignored: [{ line_key: "dup" }] }));
    const before = await counts();
    const promise = repo.commitImport(
      baseInput({
        payees_to_create: ["Ghost"],
        created: [
          {
            line_key: "dup",
            date: "2024-03-07",
            amount_cents: -1,
            payee: { name: "Ghost" },
            memo: null,
            counterpart_account_id: groceries.id,
          },
        ],
      }),
    );
    await expect(promise).rejects.toBeInstanceOf(StatementImportError);
    await expect(promise).rejects.toThrow(
      "This statement changed since it was reviewed: a line is already imported. Review it again.",
    );
    expect(await counts()).toEqual(before);
  });

  it("refuses a linked transaction that became reconciled and writes nothing", async () => {
    const e = await addTxn("2024-03-05", null, [
      { account: checking.id, amount: -1500, state: "y" },
      { account: groceries.id, amount: 1500 },
    ]);
    const before = await counts();
    const promise = repo.commitImport(
      baseInput({
        payees_to_create: ["Ghost"],
        ignored: [{ line_key: "i" }],
        linked: [{ line_key: "l", transaction_id: e }],
      }),
    );
    await expect(promise).rejects.toBeInstanceOf(StatementImportError);
    await expect(promise).rejects.toThrow(
      "A matched transaction changed since it was reviewed. Review it again.",
    );
    expect(await counts()).toEqual(before);
    expect(await splitState(e, checking.id)).toBe("y");
  });

  it("refuses a linked transaction with no split on the account", async () => {
    const e = await addTxn("2024-03-05", null, [
      { account: savings.id, amount: -1500 },
      { account: groceries.id, amount: 1500 },
    ]);
    await expect(
      repo.commitImport(baseInput({ linked: [{ line_key: "l", transaction_id: e }] })),
    ).rejects.toThrow("A matched transaction changed since it was reviewed.");
  });
});

describe("undoImport", () => {
  async function commitScenario() {
    const e1 = await addTxn("2024-03-05", null, [
      { account: checking.id, amount: -1500, state: "n" },
      { account: groceries.id, amount: 1500 },
    ]);
    const e2 = await addTxn("2024-03-06", null, [
      { account: checking.id, amount: -700, state: "c" },
      { account: groceries.id, amount: 700 },
    ]);
    const input = baseInput({
      payees_to_create: ["Undo Payee"],
      created: [
        {
          line_key: "c1",
          date: "2024-03-07",
          amount_cents: -2500,
          payee: { name: "Undo Payee" },
          memo: null,
          counterpart_account_id: groceries.id,
        },
        {
          line_key: "c2",
          date: "2024-03-08",
          amount_cents: -300,
          payee: null,
          memo: null,
          counterpart_account_id: groceries.id,
        },
      ],
      linked: [
        { line_key: "l1", transaction_id: e1 },
        { line_key: "l2", transaction_id: e2 },
      ],
      ignored: [{ line_key: "i1" }],
    });
    const result = await repo.commitImport(input);
    return { e1, e2, input, importId: result.import_id };
  }

  it("deletes created transactions, restores prior states, frees keys, and cannot repeat", async () => {
    const { e1, e2, input, importId } = await commitScenario();
    const out = await repo.undoImport(importId);
    expect(out).toEqual({ deleted_transactions: 2, restored_links: 1 });
    expect(await splitState(e1, checking.id)).toBe("n");
    expect(await splitState(e2, checking.id)).toBe("c");
    const c = await counts();
    expect(c.transactions).toBe(2);
    expect(c.splits).toBe(4);
    expect(c.statement_import_lines).toBe(0);
    expect(c.statement_imports).toBe(1);
    const imp = await t.db.select<{ undone_at: string | null }>(
      "SELECT undone_at FROM statement_imports",
    );
    expect(imp[0].undone_at).not.toBeNull();

    await expect(repo.undoImport(importId)).rejects.toThrow(
      "This import does not exist or was already undone.",
    );
    await expect(repo.undoImport(999)).rejects.toBeInstanceOf(StatementImportError);

    const again = await repo.commitImport({ ...input, payees_to_create: [] });
    expect(again.import_id).toBe(2);
    expect((await counts()).statement_import_lines).toBe(5);
  });

  it("is refused, changing nothing, when a created split is reconciled", async () => {
    const { importId } = await commitScenario();
    await t.db.execute(
      `UPDATE splits SET reconcile_state = 'y'
       WHERE account_id = ? AND amount_cents = -2500`,
      [checking.id],
    );
    const before = await counts();
    const promise = repo.undoImport(importId);
    await expect(promise).rejects.toBeInstanceOf(StatementImportError);
    await expect(promise).rejects.toThrow(
      "Cannot undo: 1 transaction(s) from this import are reconciled. Un-reconcile them first.",
    );
    expect(await counts()).toEqual(before);
    const imps = await repo.listImports();
    expect(imps[0].undoable).toBe(false);
  });

  it("is refused when the linked account split is reconciled", async () => {
    const { e1, importId } = await commitScenario();
    await t.db.execute(
      "UPDATE splits SET reconcile_state = 'y' WHERE transaction_id = ? AND account_id = ?",
      [e1, checking.id],
    );
    const before = await counts();
    await expect(repo.undoImport(importId)).rejects.toThrow(
      "Cannot undo: 1 transaction(s) from this import are reconciled.",
    );
    expect(await counts()).toEqual(before);
  });

  it("aborts the batch when a split becomes reconciled after the pre-check", async () => {
    const { importId } = await commitScenario();
    const racing = createStatementsRepo({
      ...t.db,
      batch: async (statements) => {
        await t.db.execute(
          "UPDATE splits SET reconcile_state = 'y' WHERE account_id = ? AND amount_cents = -2500",
          [checking.id],
        );
        return t.db.batch(statements);
      },
    });
    const before = await counts();
    const promise = racing.undoImport(importId);
    await expect(promise).rejects.toBeInstanceOf(StatementImportError);
    await expect(promise).rejects.toThrow(
      "Cannot undo: 1 transaction(s) from this import are reconciled. Un-reconcile them first.",
    );
    expect(await counts()).toEqual(before);
  });

  it("aborts the batch when the import is undone after the pre-check", async () => {
    const { importId } = await commitScenario();
    const racing = createStatementsRepo({
      ...t.db,
      batch: async (statements) => {
        await t.db.execute(
          "UPDATE statement_imports SET undone_at = datetime('now') WHERE id = ?",
          [importId],
        );
        return t.db.batch(statements);
      },
    });
    const before = await counts();
    await expect(racing.undoImport(importId)).rejects.toThrow(
      "This import does not exist or was already undone.",
    );
    expect(await counts()).toEqual(before);
  });

  it("ignores a reconciled split on the other account of a linked transaction", async () => {
    const e = await addTxn("2024-03-05", null, [
      { account: checking.id, amount: -100 },
      { account: savings.id, amount: 100, state: "y" },
    ]);
    const r = await repo.commitImport(
      baseInput({ linked: [{ line_key: "l", transaction_id: e }] }),
    );
    expect(await repo.undoImport(r.import_id)).toEqual({
      deleted_transactions: 0,
      restored_links: 1,
    });
  });
});

describe("listImports and latestStatementBalance", () => {
  it("lists newest first, filters by account, joins the name and reports undoable", async () => {
    const a = await repo.commitImport(baseInput({ ignored: [{ line_key: "a" }] }));
    const b = await repo.commitImport(
      baseInput({
        account_id: savings.id,
        statement_key: null,
        ledger_balance: null,
        source_file: "sav.csv",
        format: "csv",
        ignored: [{ line_key: "a" }],
      }),
    );
    await repo.undoImport(a.import_id);
    const all = await repo.listImports();
    expect(all.map((r) => [r.id, r.account_name, r.format, r.undoable])).toEqual([
      [b.import_id, "Savings S", "csv", true],
      [a.import_id, "Checking S", "ofx", false],
    ]);
    expect(all[1].undone_at).not.toBeNull();
    expect((await repo.listImports(checking.id)).map((r) => r.id)).toEqual([a.import_id]);
  });

  it("latestStatementBalance picks the newest balance date among not-undone imports", async () => {
    expect(await repo.latestStatementBalance(checking.id)).toBeNull();
    const old = await repo.commitImport(
      baseInput({
        source_file: "old.ofx",
        ledger_balance: { amount_cents: 100, date: "2024-01-31" },
        ignored: [{ line_key: "o" }],
      }),
    );
    const newer = await repo.commitImport(
      baseInput({
        source_file: "new.ofx",
        ledger_balance: { amount_cents: 200, date: "2024-02-29" },
        ignored: [{ line_key: "n" }],
      }),
    );
    await repo.commitImport(
      baseInput({ source_file: "nobal.ofx", ledger_balance: null, ignored: [{ line_key: "z" }] }),
    );
    expect(await repo.latestStatementBalance(checking.id)).toEqual({
      amount_cents: 200,
      date: "2024-02-29",
      import_id: newer.import_id,
      source_file: "new.ofx",
    });
    await repo.undoImport(newer.import_id);
    expect(await repo.latestStatementBalance(checking.id)).toEqual({
      amount_cents: 100,
      date: "2024-01-31",
      import_id: old.import_id,
      source_file: "old.ofx",
    });
    expect(await repo.latestStatementBalance(savings.id)).toBeNull();
  });
});

describe("batch SQL shape", () => {
  it("emits no statement that starts with SELECT/WITH/VALUES/PRAGMA or uses the row-return clause", async () => {
    const e = await addTxn("2024-03-05", null, [
      { account: checking.id, amount: -1500 },
      { account: groceries.id, amount: 1500 },
    ]);
    const callsBefore = t.calls.length;
    const r = await repo.commitImport(
      baseInput({
        payees_to_create: ["Shape"],
        csv_profile: { header_signature: "s", mapping: MAPPING },
        created: [
          {
            line_key: "c",
            date: "2024-03-07",
            amount_cents: -1,
            payee: { name: "Shape" },
            memo: null,
            counterpart_account_id: groceries.id,
          },
        ],
        linked: [{ line_key: "l", transaction_id: e }],
        ignored: [{ line_key: "i" }],
      }),
    );
    await repo.undoImport(r.import_id);
    const batches = t.calls.slice(callsBefore).filter((c) => c.kind === "batch");
    expect(batches).toHaveLength(2);
    const statements = batches.flatMap((b) => b.sql.split(";\n"));
    expect(statements.length).toBeGreaterThan(10);
    for (const sql of statements) {
      expect(sql.trim()).not.toMatch(/^(select|with|values|pragma)\b/i);
      expect(sql).not.toMatch(/returning/i);
    }
  });
});

describe("PDF statement columns", () => {
  it("persists and lists opening balance, extraction method and checks for a pdf import", async () => {
    const checks = JSON.stringify({ ok: true, checks: [] });
    const r = await repo.commitImport(
      baseInput({
        format: "pdf",
        statement_key: null,
        source_file: "march.pdf",
        content_hash: "pdfhash",
        opening_balance: { amount_cents: -2500, date: "2024-03-01" },
        extraction_method: "layout_ai",
        checks_json: checks,
        ignored: [{ line_key: "p1" }],
      }),
    );
    const [row] = await repo.listImports(checking.id);
    expect(row.id).toBe(r.import_id);
    expect(row.format).toBe("pdf");
    expect(row.opening_balance_cents).toBe(-2500);
    expect(row.opening_balance_date).toBe("2024-03-01");
    expect(row.extraction_method).toBe("layout_ai");
    expect(row.checks_json).toBe(checks);
  });

  it("leaves the new columns NULL for OFX and CSV commits (fields absent or explicit null)", async () => {
    await repo.commitImport(baseInput({ ignored: [{ line_key: "a" }] }));
    await repo.commitImport(
      baseInput({
        format: "csv",
        statement_key: null,
        source_file: "x.csv",
        opening_balance: null,
        extraction_method: null,
        checks_json: null,
        ignored: [{ line_key: "b" }],
      }),
    );
    const rows = await repo.listImports(checking.id);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.opening_balance_cents).toBeNull();
      expect(row.opening_balance_date).toBeNull();
      expect(row.extraction_method).toBeNull();
      expect(row.checks_json).toBeNull();
    }
  });
});
