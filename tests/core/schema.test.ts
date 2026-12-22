import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

async function names(t: TestDb, type: "table" | "index"): Promise<string[]> {
  return (
    await t.db.select<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = '${type}' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
  ).map((row) => row.name);
}

describe("test database schema (v9 ledger)", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  it("applies the real migration files, in order, ending at the ledger schema", async () => {
    const tables = await names(t, "table");
    expect(tables).toEqual(
      expect.arrayContaining([
        "accounts",
        "payees",
        "transactions",
        "splits",
        "legacy_category_map",
        "recurring_bills",
        "recurring_bill_suggestion_dismissals",
        "import_log",
        "gnucash_import_links",
        "statement_accounts", // migration 0013
        "csv_profiles",
        "statement_imports",
        "statement_import_lines",
        "chat_conversations", // migration 0015
        "chat_messages",
        "chat_tool_calls",
        "tax_lines",
        "account_tax_lines",
        "pdf_layouts", // migration 0016
        "change_sets",
        "change_set_items",
      ]),
    );
    for (const dropped of ["payments", "categories", "payment_exports", "gnucash_matches"]) {
      expect(tables).not.toContain(dropped);
    }

    const indexes = await names(t, "index");
    expect(indexes).toEqual(
      expect.arrayContaining([
        "idx_recurring_bills_payee_id", // migration 0002 — proves incremental application
        "idx_import_log_content_hash", // migration 0003
        "idx_recurring_suggestion_dismissals_payee", // migration 0005
        "idx_accounts_parent_id",
        "idx_accounts_type_archived_name",
        "idx_transactions_date",
        "idx_transactions_payee_id",
        "idx_splits_transaction_id",
        "idx_splits_account_id",
        "idx_transactions_xlsx_identity",
        "idx_transactions_xlsx_business",
        "idx_gnucash_import_links_transaction", // migration 0010
        "idx_csv_profiles_header", // migration 0013
        "idx_statement_imports_account",
        "idx_statement_import_lines_import",
        "idx_statement_import_lines_transaction",
      ]),
    );
    expect(indexes).not.toContain("idx_payments_xlsx_identity");

    const recurringColumns = await t.db.select<{ name: string; type: string }>(
      "PRAGMA table_info(recurring_bills)",
    );
    expect(recurringColumns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "anchor_month", type: "INTEGER" }),
        expect.objectContaining({ name: "anchor_phase", type: "INTEGER" }),
      ]),
    );
  });

  it("has the v9 accounts, transactions and splits columns", async () => {
    const cols = async (table: string) =>
      (await t.db.select<{ name: string }>(`PRAGMA table_info(${table})`)).map((c) => c.name);
    expect(await cols("accounts")).toEqual([
      "id",
      "name",
      "type",
      "subtype",
      "parent_id",
      "placeholder",
      "system_role",
      "last4",
      "gnucash_guid",
      "archived",
      "commodity_id",
    ]);
    expect(await cols("transactions")).toEqual([
      "id",
      "date",
      "payee_id",
      "memo",
      "source",
      "external_ref",
      "source_sheet",
      "source_row",
      "source_col",
      "occurrence_index",
      "import_account_id",
      "import_amount_cents",
      "created_at",
      "check_number",
    ]);
    expect(await t.db.select("PRAGMA table_info(transactions)")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "source_sheet", type: "TEXT" }),
        expect.objectContaining({ name: "source_row", type: "INTEGER" }),
        expect.objectContaining({ name: "source_col", type: "INTEGER" }),
        expect.objectContaining({ name: "occurrence_index", type: "INTEGER" }),
      ]),
    );
    expect(await cols("splits")).toEqual([
      "id",
      "transaction_id",
      "account_id",
      "amount_cents",
      "memo",
      "reconcile_state",
      "quantity",
    ]);
  });

  it("seeds the five roots and the two system accounts on a fresh book", async () => {
    const rows = await t.db.select<{
      system_role: string;
      placeholder: number;
      parent_id: number | null;
    }>(
      "SELECT system_role, placeholder, parent_id FROM accounts WHERE system_role IS NOT NULL ORDER BY id",
    );
    expect(rows.map((r) => r.system_role)).toEqual([
      "root_asset",
      "root_liability",
      "root_income",
      "root_expense",
      "root_equity",
      "uncategorized",
      "opening_balances",
    ]);
    expect(rows.slice(0, 5).every((r) => r.placeholder === 1 && r.parent_id === null)).toBe(true);
    expect(rows.slice(5).every((r) => r.placeholder === 0 && r.parent_id !== null)).toBe(true);
  });

  it("enforces account CHECKs (type, subtype, root-only NULL parent)", async () => {
    const [root] = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_asset'",
    );
    const insert = (type: string, subtype: string | null, parent: number | null) =>
      t.db.execute("INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('X', ?, ?, ?)", [
        type,
        subtype,
        parent,
      ]);
    await expect(insert("BOGUS", null, root.id)).rejects.toThrow();
    await expect(insert("ASSET", "credit_card", root.id)).rejects.toThrow();
    await expect(insert("EXPENSE", "bank", root.id)).rejects.toThrow();
    await expect(insert("ASSET", "bank", null)).rejects.toThrow();
    await expect(insert("ASSET", "bank", root.id)).resolves.toBeDefined();
  });

  it("enforces xlsx identity invariants and deterministic uniqueness on transactions", async () => {
    const accountId = (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Checking', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
      )
    ).lastInsertId;
    const payeeId = (await t.repos.payees.insert({ name: "Power Co" })).id;

    const insertXlsx = (
      sheet: string | null,
      row: number | null,
      col: number | null,
      occ: number | null,
      importAccount: number | null = accountId,
      importAmount: number | null = 4000,
    ) =>
      t.db.execute(
        `INSERT INTO transactions (
          payee_id, date, source, source_sheet, source_row, source_col, occurrence_index,
          import_account_id, import_amount_cents
        ) VALUES (?, '2026-01-10', 'xlsx', ?, ?, ?, ?, ?, ?)`,
        [payeeId, sheet, row, col, occ, importAccount, importAmount],
      );

    await expect(insertXlsx(null, 8, 2, 1)).rejects.toThrow();
    await expect(insertXlsx("2026", 8, 2, 0)).rejects.toThrow();
    // NOT NULL snapshot is required for xlsx rows (NULLs are distinct in a unique index).
    await expect(insertXlsx("2026", 8, 2, 1, accountId, null)).rejects.toThrow();
    await expect(insertXlsx("2026", 8, 2, 1, null, 4000)).rejects.toThrow();
    await expect(insertXlsx("2026", 8, 2, 1)).resolves.toBeDefined();
    await expect(insertXlsx("2026", 8, 2, 1)).rejects.toThrow();

    await expect(
      t.db.execute(
        "INSERT INTO transactions (payee_id, date, source) VALUES (?, '2026-01-11', 'manual')",
        [payeeId],
      ),
    ).resolves.toBeDefined();
  });

  it("rejects a split referencing an unknown account with the FK error", async () => {
    const txId = (
      await t.db.execute("INSERT INTO transactions (date, source) VALUES ('2026-01-01', 'manual')")
    ).lastInsertId;
    await expect(
      t.db.execute(
        "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, 99999, 100)",
        [txId],
      ),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
  });

  it("enforces foreign keys, like the app's sqlx connections", async () => {
    const [pragma] = await t.db.select<{ foreign_keys: number }>("PRAGMA foreign_keys");
    expect(pragma.foreign_keys).toBe(1);
  });

  it("cascades gnucash_import_links on transaction delete and rejects an empty guid", async () => {
    await t.db.execute("INSERT INTO transactions (date, source) VALUES ('2026-01-01', 'manual')");
    const [txn] = await t.db.select<{ id: number }>("SELECT id FROM transactions");
    await expect(
      t.db.execute("INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES ('', ?)", [
        txn.id,
      ]),
    ).rejects.toThrow();
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES ('guid-1', ?)",
      [txn.id],
    );
    expect(await t.db.select("SELECT txn_guid FROM gnucash_import_links")).toHaveLength(1);
    await t.db.execute("DELETE FROM transactions WHERE id = ?", [txn.id]);
    expect(await t.db.select("SELECT txn_guid FROM gnucash_import_links")).toEqual([]);
  });
});

describe("migration 0009 on a v8 book", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb({ upToVersion: 8 })));
  afterEach(() => t.close());

  async function exec(sql: string, params: (string | number | null)[] = []) {
    return (await t.db.execute(sql, params)).lastInsertId;
  }

  /** Seed a v8 book: nested categories, payees with defaults, mixed-source payments. */
  async function seedLegacy() {
    const checking = await exec(
      "INSERT INTO accounts (name, kind, last4) VALUES ('Checking', 'checking', '1111')",
    );
    const credit = await exec(
      "INSERT INTO accounts (name, kind, gnucash_guid, archived) VALUES ('Card', 'credit', 'guid-card', 1)",
    );
    const cash = await exec("INSERT INTO accounts (name, kind) VALUES ('Wallet', 'cash')");
    const utilities = await exec(
      "INSERT INTO categories (name, gnucash_guid) VALUES ('Utilities', 'guid-util')",
    );
    const electric = await exec("INSERT INTO categories (name, parent_id) VALUES ('Electric', ?)", [
      utilities,
    ]);
    const peak = await exec(
      "INSERT INTO categories (name, parent_id, archived) VALUES ('Peak', ?, 1)",
      [electric],
    );
    const food = await exec("INSERT INTO categories (name) VALUES ('Food')");
    const power = await exec(
      "INSERT INTO payees (name, default_category_id, default_account_id) VALUES ('Power Co', ?, ?)",
      [electric, checking],
    );
    const grocer = await exec("INSERT INTO payees (name) VALUES ('Grocer')");
    const ins = (cols: string, vals: (string | number | null)[]) =>
      exec(
        `INSERT INTO payments (${cols}, created_at) VALUES (${vals.map(() => "?").join(", ")}, '2026-01-01 08:00:00')`,
        vals,
      );
    const base = "payee_id, account_id, category_id, date, amount_cents, memo, source";
    const p1 = await ins(base + ", source_sheet, source_row, source_col, occurrence_index", [
      power,
      checking,
      peak,
      "2026-01-10",
      12345,
      "jan",
      "xlsx",
      "2026",
      8,
      2,
      1,
    ]);
    const p2 = await ins(base + ", external_ref", [
      grocer,
      credit,
      null,
      "2026-01-11",
      999,
      null,
      "gnucash",
      "txn-1",
    ]);
    const p3 = await ins(base, [grocer, cash, food, "2026-01-12", 0, "zero", "manual"]);
    const p4 = await ins(base, [power, checking, utilities, "2026-01-13", 100, null, "manual"]);
    return {
      checking,
      credit,
      cash,
      utilities,
      electric,
      peak,
      food,
      power,
      grocer,
      ids: [p1, p2, p3, p4],
    };
  }

  it("migrates every payment to one balanced two-split transaction, losing nothing", async () => {
    const seed = await seedLegacy();
    const oldPayments = await t.db.select<Record<string, number | string | null>>(
      "SELECT * FROM payments ORDER BY id",
    );
    const oldCategories = (
      await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM categories")
    )[0].n;
    const oldAccounts = await t.db.select<{
      id: number;
      name: string;
      last4: string | null;
      gnucash_guid: string | null;
      archived: number;
    }>("SELECT id, name, last4, gnucash_guid, archived FROM accounts ORDER BY id");

    t.applyRemainingMigrations();

    expect(await t.db.select("PRAGMA foreign_key_check")).toEqual([]);
    const [fk] = await t.db.select<{ foreign_keys: number }>("PRAGMA foreign_keys");
    expect(fk.foreign_keys).toBe(1);

    // Row counts preserved.
    const [{ n: txCount }] = await t.db.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM transactions",
    );
    const [{ n: splitCount }] = await t.db.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM splits",
    );
    expect(txCount).toBe(oldPayments.length);
    expect(splitCount).toBe(2 * oldPayments.length);
    const [{ n: mapped }] = await t.db.select<{ n: number }>(
      `SELECT COUNT(*) AS n FROM accounts a JOIN legacy_category_map m ON m.account_id = a.id WHERE a.type = 'EXPENSE'`,
    );
    expect(mapped).toBe(oldCategories);
    const [{ total }] = await t.db.select<{ total: number }>(
      "SELECT SUM(amount_cents) AS total FROM splits",
    );
    expect(total).toBe(0);

    // Per-payment fidelity.
    for (const p of oldPayments) {
      const [tx] = await t.db.select<Record<string, number | string | null>>(
        "SELECT * FROM transactions WHERE id = ?",
        [p.id],
      );
      for (const col of [
        "date",
        "payee_id",
        "memo",
        "source",
        "external_ref",
        "source_sheet",
        "source_row",
        "source_col",
        "occurrence_index",
        "created_at",
      ]) {
        expect(tx[col], `${col} of payment ${p.id}`).toBe(p[col]);
      }
      expect(tx.import_account_id).toBe(p.source === "xlsx" ? p.account_id : null);
      expect(tx.import_amount_cents).toBe(p.source === "xlsx" ? p.amount_cents : null);

      const splits = await t.db.select<{
        account_id: number;
        amount_cents: number;
        reconcile_state: string;
      }>(
        "SELECT account_id, amount_cents, reconcile_state FROM splits WHERE transaction_id = ? ORDER BY id",
        [p.id],
      );
      expect(splits).toHaveLength(2);
      expect(splits.every((s) => s.reconcile_state === "n")).toBe(true);
      expect(splits[0].amount_cents).toBe(p.amount_cents);
      expect(splits[1]).toMatchObject({
        account_id: p.account_id,
        amount_cents: 0 - (p.amount_cents as number),
      });
      const [expenseAcct] = await t.db.select<{
        type: string;
        system_role: string | null;
        cat: number | null;
      }>(
        `SELECT a.type, a.system_role, m.category_id AS cat FROM accounts a
         LEFT JOIN legacy_category_map m ON m.account_id = a.id WHERE a.id = ?`,
        [splits[0].account_id],
      );
      expect(expenseAcct.type).toBe("EXPENSE");
      if (p.category_id === null) expect(expenseAcct.system_role).toBe("uncategorized");
      else expect(expenseAcct.cat).toBe(p.category_id);
    }

    // Funding accounts: ids and attributes preserved, mapped to type/subtype under roots.
    const accounts = await t.db.select<{
      id: number;
      name: string;
      type: string;
      subtype: string;
      last4: string | null;
      gnucash_guid: string | null;
      archived: number;
      parent_role: string;
    }>(
      `SELECT a.id, a.name, a.type, a.subtype, a.last4, a.gnucash_guid, a.archived, r.system_role AS parent_role
       FROM accounts a JOIN accounts r ON r.id = a.parent_id WHERE a.id IN (?, ?, ?) ORDER BY a.id`,
      [seed.checking, seed.credit, seed.cash],
    );
    expect(accounts).toEqual([
      expect.objectContaining({
        id: seed.checking,
        type: "ASSET",
        subtype: "bank",
        parent_role: "root_asset",
      }),
      expect.objectContaining({
        id: seed.credit,
        type: "LIABILITY",
        subtype: "credit_card",
        parent_role: "root_liability",
      }),
      expect.objectContaining({
        id: seed.cash,
        type: "ASSET",
        subtype: "cash",
        parent_role: "root_asset",
      }),
    ]);
    for (const old of oldAccounts) {
      const a = accounts.find((x) => x.id === old.id)!;
      expect([a.name, a.last4, a.gnucash_guid, a.archived]).toEqual([
        old.name,
        old.last4,
        old.gnucash_guid,
        old.archived,
      ]);
    }
  });

  it("maps nested categories at any depth, preserving name, guid and archived", async () => {
    const seed = await seedLegacy();
    t.applyRemainingMigrations();
    const rowFor = async (categoryId: number) =>
      (
        await t.db.select<{
          id: number;
          name: string;
          type: string;
          gnucash_guid: string | null;
          archived: number;
          parent_id: number;
          parent_role: string | null;
        }>(
          `SELECT a.id, a.name, a.type, a.gnucash_guid, a.archived, a.parent_id, p.system_role AS parent_role
         FROM legacy_category_map m JOIN accounts a ON a.id = m.account_id JOIN accounts p ON p.id = a.parent_id
         WHERE m.category_id = ?`,
          [categoryId],
        )
      )[0];
    const util = await rowFor(seed.utilities);
    const electric = await rowFor(seed.electric);
    const peak = await rowFor(seed.peak);
    const food = await rowFor(seed.food);
    expect(util).toMatchObject({
      name: "Utilities",
      type: "EXPENSE",
      gnucash_guid: "guid-util",
      archived: 0,
      parent_role: "root_expense",
    });
    expect(food.parent_role).toBe("root_expense");
    expect(electric.parent_id).toBe(util.id);
    expect(peak.parent_id).toBe(electric.id);
    expect(peak).toMatchObject({ name: "Peak", archived: 1 });
  });

  it("remaps payee default categories and keeps other payee columns", async () => {
    const seed = await seedLegacy();
    t.applyRemainingMigrations();
    const [power] = await t.db.select<{
      id: number;
      default_category_id: number;
      default_account_id: number;
    }>("SELECT id, default_category_id, default_account_id FROM payees WHERE id = ?", [seed.power]);
    const [mapped] = await t.db.select<{ account_id: number }>(
      "SELECT account_id FROM legacy_category_map WHERE category_id = ?",
      [seed.electric],
    );
    expect(power.default_category_id).toBe(mapped.account_id);
    expect(power.default_account_id).toBe(seed.checking);
    const [grocer] = await t.db.select<{ default_category_id: number | null }>(
      "SELECT default_category_id FROM payees WHERE id = ?",
      [seed.grocer],
    );
    expect(grocer.default_category_id).toBeNull();
  });

  it("creates the seven system accounts above every legacy account id", async () => {
    const seed = await seedLegacy();
    t.applyRemainingMigrations();
    const rows = await t.db.select<{
      id: number;
      system_role: string;
      type: string;
      placeholder: number;
    }>(
      "SELECT id, system_role, type, placeholder FROM accounts WHERE system_role IS NOT NULL ORDER BY id",
    );
    expect(rows).toHaveLength(7);
    expect(Math.min(...rows.map((r) => r.id))).toBeGreaterThan(
      Math.max(seed.checking, seed.credit, seed.cash),
    );
    expect(rows.find((r) => r.system_role === "uncategorized")).toMatchObject({
      type: "EXPENSE",
      placeholder: 0,
    });
    expect(rows.find((r) => r.system_role === "opening_balances")).toMatchObject({
      type: "EQUITY",
      placeholder: 0,
    });
  });

  it("deleting an unreferenced migrated category account removes its map row", async () => {
    const seed = await seedLegacy();
    t.applyRemainingMigrations();
    const [{ account_id }] = await t.db.select<{ account_id: number }>(
      "SELECT account_id FROM legacy_category_map WHERE category_id = ?",
      [seed.peak],
    );
    // Peak is a leaf, but payment 1 posts to it — delete an unreferenced one instead.
    const [{ account_id: foodAcct }] = await t.db.select<{ account_id: number }>(
      "SELECT account_id FROM legacy_category_map WHERE category_id = ?",
      [seed.food],
    );
    await t.db.execute("DELETE FROM splits WHERE account_id = ?", [foodAcct]);
    await t.db.execute("DELETE FROM payees WHERE default_category_id = ?", [foodAcct]);
    await t.db.execute("DELETE FROM accounts WHERE id = ?", [foodAcct]);
    expect(
      await t.db.select("SELECT 1 FROM legacy_category_map WHERE account_id = ?", [foodAcct]),
    ).toEqual([]);
    expect(
      await t.db.select("SELECT 1 FROM legacy_category_map WHERE account_id = ?", [account_id]),
    ).toHaveLength(1);
  });

  it("rejects an xlsx transaction with NULL import_amount_cents after migration", async () => {
    const seed = await seedLegacy();
    t.applyRemainingMigrations();
    await expect(
      t.db.execute(
        `INSERT INTO transactions (payee_id, date, source, source_sheet, source_row, source_col, occurrence_index, import_account_id, import_amount_cents)
         VALUES (?, '2026-02-01', 'xlsx', '2026', 1, 1, 1, ?, NULL)`,
        [seed.power, seed.checking],
      ),
    ).rejects.toThrow();
  });

  it("migrates an empty v8 book without error", async () => {
    t.applyRemainingMigrations();
    expect(await t.db.select("PRAGMA foreign_key_check")).toEqual([]);
    const [{ n }] = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM accounts");
    expect(n).toBe(7);
  });
});

describe("migration 0013 statement import tables", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  async function newAccount(name: string): Promise<number> {
    return (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES (?, 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
        [name],
      )
    ).lastInsertId;
  }
  async function newImport(
    accountId: number,
    balance: [number, string] | [null, null] = [null, null],
  ) {
    return (
      await t.db.execute(
        "INSERT INTO statement_imports (account_id, format, source_file, content_hash, ledger_balance_cents, ledger_balance_date) VALUES (?, 'ofx', 'a.ofx', 'h', ?, ?)",
        [accountId, balance[0], balance[1]],
      )
    ).lastInsertId;
  }
  async function newTxn(): Promise<number> {
    return (
      await t.db.execute("INSERT INTO transactions (date, source) VALUES ('2026-01-01', 'manual')")
    ).lastInsertId;
  }
  const insertLine = (
    importId: number,
    accountId: number,
    key: string,
    action: string,
    txnId: number | null,
    prior: string | null,
  ) =>
    t.db.execute(
      "INSERT INTO statement_import_lines (import_id, account_id, line_key, action, transaction_id, prior_state) VALUES (?, ?, ?, ?, ?, ?)",
      [importId, accountId, key, action, txnId, prior],
    );

  it("rejects a duplicate (account_id, line_key)", async () => {
    const acct = await newAccount("Checking");
    const imp = await newImport(acct);
    await expect(insertLine(imp, acct, "k1", "ignored", null, null)).resolves.toBeDefined();
    await expect(insertLine(imp, acct, "k1", "ignored", null, null)).rejects.toThrow(/UNIQUE/);
  });

  it("enforces the action / transaction_id / prior_state CHECKs", async () => {
    const acct = await newAccount("Checking");
    const imp = await newImport(acct);
    const txn = await newTxn();
    await expect(insertLine(imp, acct, "k1", "ignored", txn, null)).rejects.toThrow();
    await expect(insertLine(imp, acct, "k2", "linked", txn, null)).rejects.toThrow();
    await expect(insertLine(imp, acct, "k3", "created", null, null)).rejects.toThrow();
    await expect(insertLine(imp, acct, "k4", "linked", txn, "c")).resolves.toBeDefined();
    await expect(insertLine(imp, acct, "k5", "created", txn, null)).resolves.toBeDefined();
  });

  it("cascades a line row when its transaction is deleted", async () => {
    const acct = await newAccount("Checking");
    const imp = await newImport(acct);
    const txn = await newTxn();
    await insertLine(imp, acct, "k1", "created", txn, null);
    expect(await t.db.select("SELECT id FROM statement_import_lines")).toHaveLength(1);
    await t.db.execute("DELETE FROM transactions WHERE id = ?", [txn]);
    expect(await t.db.select("SELECT id FROM statement_import_lines")).toEqual([]);
  });

  it("requires ledger_balance_cents and ledger_balance_date to be set together", async () => {
    const acct = await newAccount("Checking");
    await expect(
      t.db.execute(
        "INSERT INTO statement_imports (account_id, format, source_file, content_hash, ledger_balance_cents) VALUES (?, 'ofx', 'a', 'h', 100)",
        [acct],
      ),
    ).rejects.toThrow();
    await expect(
      t.db.execute(
        "INSERT INTO statement_imports (account_id, format, source_file, content_hash, ledger_balance_date) VALUES (?, 'ofx', 'a', 'h', '2026-01-31')",
        [acct],
      ),
    ).rejects.toThrow();
    await expect(newImport(acct, [100, "2026-01-31"])).resolves.toBeDefined();
  });

  it("cascades every statement table on account delete, and deleteAccount allows undone-import accounts", async () => {
    const acct = await newAccount("Checking");
    await t.db.execute(
      "INSERT INTO statement_accounts (statement_key, account_id) VALUES ('ofx::1', ?)",
      [acct],
    );
    await t.db.execute(
      "INSERT INTO csv_profiles (account_id, header_signature, mapping_json) VALUES (?, 'a|b', '{}')",
      [acct],
    );
    const imp = await newImport(acct);
    const txn = await newTxn();
    await insertLine(imp, acct, "k1", "created", txn, null);
    await t.db.execute("DELETE FROM accounts WHERE id = ?", [acct]);
    for (const table of [
      "statement_accounts",
      "csv_profiles",
      "statement_imports",
      "statement_import_lines",
    ]) {
      expect(await t.db.select(`SELECT 1 FROM ${table}`)).toEqual([]);
    }

    const undone = await newAccount("Savings");
    const undoneImp = await newImport(undone);
    await t.db.execute("UPDATE statement_imports SET undone_at = datetime('now') WHERE id = ?", [
      undoneImp,
    ]);
    await expect(t.repos.ledger.deleteAccount(undone)).resolves.toBe(true);
    expect(await t.db.select("SELECT 1 FROM statement_imports")).toEqual([]);
  });
});

describe("account view tables (migration 0014)", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  async function columns(table: string): Promise<string[]> {
    return (
      await t.db.select<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
    ).map((row) => row.name);
  }

  it("creates account_views and account_view_state with the frozen columns", async () => {
    const tables = await names(t, "table");
    expect(tables).toEqual(expect.arrayContaining(["account_views", "account_view_state"]));
    expect(await columns("account_views")).toEqual([
      "id",
      "name",
      "criteria_json",
      "sort_json",
      "created_at",
      "updated_at",
    ]);
    expect(await columns("account_view_state")).toEqual([
      "scope",
      "view_ref",
      "sort_json",
      "updated_at",
    ]);
  });

  it("enforces case-insensitive name uniqueness", async () => {
    const insert =
      "INSERT INTO account_views (name, criteria_json, sort_json) VALUES (?, '{}', '{}')";
    await t.db.execute(insert, ["Bank"]);
    await expect(t.db.execute(insert, ["bank"])).rejects.toThrow();
  });

  it("rejects a scope other than accounts_page", async () => {
    const insert =
      "INSERT INTO account_view_state (scope, view_ref, sort_json) VALUES (?, 'preset:all', '{}')";
    await expect(t.db.execute(insert, ["reports_page"])).rejects.toThrow();
    await t.db.execute(insert, ["accounts_page"]);
    expect(await t.db.select("SELECT 1 FROM account_view_state")).toHaveLength(1);
  });
});

describe("migration 0015 ledger chat", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  const EXPECTED_TAX_LINES: Array<[string, string, string | null, string]> = [
    ["SCH_A_MEDICAL", "Schedule A", "1", "deduction"],
    ["SCH_A_STATE_LOCAL_TAX", "Schedule A", "5a", "deduction"],
    ["SCH_A_REAL_ESTATE_TAX", "Schedule A", "5b", "deduction"],
    ["SCH_A_PERSONAL_PROPERTY_TAX", "Schedule A", "5c", "deduction"],
    ["SCH_A_MORTGAGE_INTEREST", "Schedule A", "8a", "deduction"],
    ["SCH_A_CHARITY_CASH", "Schedule A", "11", "deduction"],
    ["SCH_A_CHARITY_NONCASH", "Schedule A", "12", "deduction"],
    ["SCH_C_GROSS_RECEIPTS", "Schedule C", "1", "business_income"],
    ["SCH_C_ADVERTISING", "Schedule C", "8", "business_expense"],
    ["SCH_C_CAR_TRUCK", "Schedule C", "9", "business_expense"],
    ["SCH_C_COMMISSIONS", "Schedule C", "10", "business_expense"],
    ["SCH_C_CONTRACT_LABOR", "Schedule C", "11", "business_expense"],
    ["SCH_C_INSURANCE", "Schedule C", "15", "business_expense"],
    ["SCH_C_INTEREST_OTHER", "Schedule C", "16b", "business_expense"],
    ["SCH_C_LEGAL_PROFESSIONAL", "Schedule C", "17", "business_expense"],
    ["SCH_C_OFFICE", "Schedule C", "18", "business_expense"],
    ["SCH_C_RENT_OTHER", "Schedule C", "20b", "business_expense"],
    ["SCH_C_REPAIRS", "Schedule C", "21", "business_expense"],
    ["SCH_C_SUPPLIES", "Schedule C", "22", "business_expense"],
    ["SCH_C_TAXES_LICENSES", "Schedule C", "23", "business_expense"],
    ["SCH_C_TRAVEL", "Schedule C", "24a", "business_expense"],
    ["SCH_C_MEALS", "Schedule C", "24b", "business_expense"],
    ["SCH_C_UTILITIES", "Schedule C", "25", "business_expense"],
    ["SCH_C_OTHER", "Schedule C", "27a", "business_expense"],
    ["W2_WAGES", "Form W-2", null, "income"],
    ["F1099_INT", "Form 1099-INT", null, "income"],
    ["F1099_DIV", "Form 1099-DIV", null, "income"],
    ["F1099_NEC", "Form 1099-NEC/MISC", null, "income"],
    ["HSA_CONTRIB", "Form 8889", null, "info"],
    ["HSA_DIST", "Form 8889", null, "info"],
  ];

  async function rootId(role: string): Promise<number> {
    const [row] = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = ?",
      [role],
    );
    return row.id;
  }

  async function addAccount(name: string, type: string, parent: number): Promise<number> {
    return (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        name,
        type,
        parent,
      ])
    ).lastInsertId;
  }

  async function addConversation(): Promise<number> {
    return (await t.db.execute("INSERT INTO chat_conversations (title) VALUES ('Chat')"))
      .lastInsertId;
  }

  async function addMessage(conversationId: number, seq = 1, role = "user"): Promise<number> {
    return (
      await t.db.execute(
        "INSERT INTO chat_messages (conversation_id, seq, role, content) VALUES (?, ?, ?, 'hi')",
        [conversationId, seq, role],
      )
    ).lastInsertId;
  }

  async function addToolCall(messageId: number, seq = 1, ok = 1): Promise<number> {
    return (
      await t.db.execute(
        "INSERT INTO chat_tool_calls (message_id, seq, tool_name, args_json, result_json, ok) VALUES (?, ?, 'x', '{}', '{}', ?)",
        [messageId, seq, ok],
      )
    ).lastInsertId;
  }

  it("seeds exactly the 30 tax lines in order with the 0017 txf codes", async () => {
    const rows = await t.db.select<{
      code: string;
      form: string;
      line: string | null;
      kind: string;
      txf_code: string | null;
      sort_order: number;
      archived: number;
    }>("SELECT * FROM tax_lines ORDER BY sort_order");
    expect(rows).toHaveLength(30);
    expect(rows.map((r) => [r.code, r.form, r.line, r.kind])).toEqual(EXPECTED_TAX_LINES);
    expect(rows.every((r) => r.archived === 0)).toBe(true);
    expect(Object.fromEntries(rows.map((r) => [r.code, r.txf_code]))).toEqual(EXPECTED_TXF_CODES);
    const orders = rows.map((r) => r.sort_order);
    expect([...orders].sort((a, b) => a - b)).toEqual(orders);
    expect(new Set(orders).size).toBe(30);
  });

  it("cascades conversation -> messages -> tool calls", async () => {
    const conv = await addConversation();
    const msg = await addMessage(conv);
    await addToolCall(msg);
    await t.db.execute("DELETE FROM chat_conversations WHERE id = ?", [conv]);
    expect(await t.db.select("SELECT 1 FROM chat_messages")).toEqual([]);
    expect(await t.db.select("SELECT 1 FROM chat_tool_calls")).toEqual([]);
  });

  it("deleting an account removes its account_tax_lines row", async () => {
    const acct = await addAccount("Mortgage Interest", "EXPENSE", await rootId("root_expense"));
    const [line] = await t.db.select<{ id: number }>(
      "SELECT id FROM tax_lines WHERE code = 'SCH_A_MORTGAGE_INTEREST'",
    );
    await t.db.execute("INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (?, ?)", [
      acct,
      line.id,
    ]);
    expect(await t.db.select("SELECT 1 FROM account_tax_lines")).toHaveLength(1);
    await t.db.execute("DELETE FROM accounts WHERE id = ?", [acct]);
    expect(await t.db.select("SELECT 1 FROM account_tax_lines")).toEqual([]);
  });

  it("enforces role, kind, ok and uniqueness constraints", async () => {
    const conv = await addConversation();
    await expect(addMessage(conv, 1, "system")).rejects.toThrow();
    const msg = await addMessage(conv, 1, "assistant");
    await expect(addMessage(conv, 1, "user")).rejects.toThrow();
    await expect(addToolCall(msg, 1, 2)).rejects.toThrow();
    await addToolCall(msg, 1, 1);
    await expect(addToolCall(msg, 1, 0)).rejects.toThrow();
    await expect(
      t.db.execute(
        "INSERT INTO tax_lines (code, form, label, kind, sort_order) VALUES ('BAD', 'F', 'L', 'bogus', 99)",
      ),
    ).rejects.toThrow();
    await expect(
      t.db.execute(
        "INSERT INTO chat_messages (conversation_id, seq, role, content, figure_check_ok) VALUES (?, 9, 'user', 'x', 2)",
        [conv],
      ),
    ).rejects.toThrow();
  });

  it("creates the four v_ai_* views and nothing else uses the prefix", async () => {
    const views = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE name LIKE 'v\\_ai\\_%' ESCAPE '\\' ORDER BY name",
    );
    expect(views.map((v) => v.name)).toEqual([
      "v_ai_accounts",
      "v_ai_splits",
      "v_ai_tax_lines",
      "v_ai_transactions",
    ]);
    expect(await t.db.select("SELECT * FROM v_ai_tax_lines")).toHaveLength(30);
    await t.db.execute("UPDATE tax_lines SET archived = 1 WHERE code = 'HSA_DIST'");
    const visible = await t.db.select<{ code: string }>("SELECT code FROM v_ai_tax_lines");
    expect(visible).toHaveLength(29);
    expect(visible.map((v) => v.code)).not.toContain("HSA_DIST");
  });

  it("v_ai_accounts builds the colon-joined path and tax_line_code", async () => {
    const housing = await addAccount("Housing", "EXPENSE", await rootId("root_expense"));
    const mortgage = await addAccount("Mortgage Interest", "EXPENSE", housing);
    const [line] = await t.db.select<{ id: number }>(
      "SELECT id FROM tax_lines WHERE code = 'SCH_A_MORTGAGE_INTEREST'",
    );
    await t.db.execute("INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (?, ?)", [
      mortgage,
      line.id,
    ]);
    const rows = await t.db.select<{ path: string; tax_line_code: string | null }>(
      "SELECT path, tax_line_code FROM v_ai_accounts WHERE id IN (?, ?) ORDER BY id",
      [housing, mortgage],
    );
    expect(rows).toEqual([
      { path: "Expenses:Housing", tax_line_code: null },
      { path: "Expenses:Housing:Mortgage Interest", tax_line_code: "SCH_A_MORTGAGE_INTEREST" },
    ]);
  });

  it("v_ai_splits returns one row per split with integer amount_cents", async () => {
    const expense = await addAccount("Rent", "EXPENSE", await rootId("root_expense"));
    const bank = (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Checking', 'ASSET', 'bank', ?)",
        [await rootId("root_asset")],
      )
    ).lastInsertId;
    const payee = (await t.repos.payees.insert({ name: "Landlord" })).id;
    const txn = (
      await t.db.execute(
        "INSERT INTO transactions (date, payee_id, memo) VALUES ('2026-02-01', ?, 'Feb rent')",
        [payee],
      )
    ).lastInsertId;
    for (const [account, cents] of [
      [expense, 120000],
      [bank, -120000],
    ]) {
      await t.db.execute(
        "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?)",
        [txn, account, cents],
      );
    }
    const rows = await t.db.select<{
      transaction_id: number;
      payee: string;
      account_path: string;
      account_type: string;
      amount_cents: number;
      reconcile_state: string;
    }>("SELECT * FROM v_ai_splits WHERE transaction_id = ? ORDER BY split_id", [txn]);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.amount_cents)).toEqual([120000, -120000]);
    expect(rows.every((r) => Number.isInteger(r.amount_cents))).toBe(true);
    expect(rows[0]).toMatchObject({
      payee: "Landlord",
      account_path: "Expenses:Rent",
      account_type: "EXPENSE",
      reconcile_state: "n",
    });
    expect(rows[1].account_path).toBe("Assets:Checking");
    expect(await t.db.select("SELECT * FROM v_ai_transactions WHERE id = ?", [txn])).toEqual([
      { id: txn, date: "2026-02-01", payee: "Landlord", memo: "Feb rent", check_number: null },
    ]);
    const bare = (await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-02-02')"))
      .lastInsertId;
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, 500), (?, ?, -500)",
      [bare, expense, bare, bank],
    );
    expect(await t.db.select("SELECT * FROM v_ai_transactions WHERE id = ?", [bare])).toEqual([
      { id: bare, date: "2026-02-02", payee: null, memo: null, check_number: null },
    ]);
    expect(
      await t.db.select(
        "SELECT payee, amount_cents FROM v_ai_splits WHERE transaction_id = ? ORDER BY split_id",
        [bare],
      ),
    ).toEqual([
      { payee: null, amount_cents: 500 },
      { payee: null, amount_cents: -500 },
    ]);
  });
});

/** Exact TXF codes from migration 0017 (GnuCash 5.9 txf.scm); HSA lines have none. */
const EXPECTED_TXF_CODES: Record<string, string | null> = {
  SCH_A_MEDICAL: "484",
  SCH_A_STATE_LOCAL_TAX: "275",
  SCH_A_REAL_ESTATE_TAX: "276",
  SCH_A_PERSONAL_PROPERTY_TAX: "535",
  SCH_A_MORTGAGE_INTEREST: "283",
  SCH_A_CHARITY_CASH: "280",
  SCH_A_CHARITY_NONCASH: "485",
  SCH_C_GROSS_RECEIPTS: "293",
  SCH_C_ADVERTISING: "304",
  SCH_C_CAR_TRUCK: "306",
  SCH_C_COMMISSIONS: "307",
  SCH_C_CONTRACT_LABOR: "685",
  SCH_C_INSURANCE: "310",
  SCH_C_INTEREST_OTHER: "312",
  SCH_C_LEGAL_PROFESSIONAL: "298",
  SCH_C_OFFICE: "313",
  SCH_C_RENT_OTHER: "300",
  SCH_C_REPAIRS: "315",
  SCH_C_SUPPLIES: "301",
  SCH_C_TAXES_LICENSES: "316",
  SCH_C_TRAVEL: "317",
  SCH_C_MEALS: "294",
  SCH_C_UTILITIES: "318",
  SCH_C_OTHER: "302",
  W2_WAGES: "460",
  F1099_INT: "287",
  F1099_DIV: "286",
  F1099_NEC: "561",
  HSA_CONTRIB: null,
  HSA_DIST: null,
};

describe("migration 0016 pdf statements and change sets", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  async function account(): Promise<number> {
    return (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Bank', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
      )
    ).lastInsertId;
  }
  const insertImport = (accountId: number, extra: string, values: unknown[]) =>
    t.db.execute(
      `INSERT INTO statement_imports (account_id, format, source_file, content_hash${extra ? ", " + extra.split("|")[0] : ""}) VALUES (?, ?, 'a', 'h'${extra ? ", " + extra.split("|")[1] : ""})`,
      [accountId, ...values] as never[],
    );

  it("accepts format pdf and rejects unknown formats", async () => {
    const a = await account();
    await insertImport(a, "", ["pdf"]);
    await expect(insertImport(a, "", ["xls"])).rejects.toThrow();
  });

  it("keeps the account index and defaults the new columns to NULL", async () => {
    expect(await names(t, "index")).toContain("idx_statement_imports_account");
    const a = await account();
    const id = (await insertImport(a, "", ["ofx"])).lastInsertId;
    const [row] = await t.db.select<Record<string, unknown>>(
      "SELECT opening_balance_cents, opening_balance_date, extraction_method, checks_json FROM statement_imports WHERE id = ?",
      [id],
    );
    expect(row).toEqual({
      opening_balance_cents: null,
      opening_balance_date: null,
      extraction_method: null,
      checks_json: null,
    });
  });

  it("adds the four nullable archive columns (migration 0018)", async () => {
    for (const table of ["statement_imports", "import_log"]) {
      const cols = await t.db.select<{ name: string; type: string; notnull: number }>(
        `SELECT name, type, "notnull" FROM pragma_table_info('${table}')`,
      );
      for (const name of ["archived_path", "archived_sha256"]) {
        expect(cols.find((c) => c.name === name)).toEqual({ name, type: "TEXT", notnull: 0 });
      }
    }
  });

  it("requires opening balance cents and date together and validates extraction_method", async () => {
    const a = await account();
    await insertImport(a, "opening_balance_cents, opening_balance_date|?, ?", [
      "pdf",
      100,
      "2026-01-01",
    ]);
    await expect(insertImport(a, "opening_balance_cents|?", ["pdf", 100])).rejects.toThrow();
    await expect(
      insertImport(a, "opening_balance_date|?", ["pdf", "2026-01-01"]),
    ).rejects.toThrow();
    for (const method of ["text", "layout_ai", "ocr", "vision"]) {
      await insertImport(a, "extraction_method|?", ["pdf", method]);
    }
    await expect(insertImport(a, "extraction_method|?", ["pdf", "magic"])).rejects.toThrow();
  });

  it("enforces pdf_layouts CHECK and UNIQUE(fingerprint), and nulls account_id on account delete", async () => {
    const a = await account();
    const ins = (fp: string, source: string, acct: number | null) =>
      t.db.execute(
        "INSERT INTO pdf_layouts (fingerprint, account_id, name, layout_json, source, created_at, updated_at) VALUES (?, ?, 'n', '{}', ?, 't', 't')",
        [fp, acct, source],
      );
    const id = (await ins("fp1", "manual", a)).lastInsertId;
    await expect(ins("fp1", "manual", null)).rejects.toThrow();
    await expect(ins("fp2", "bogus", null)).rejects.toThrow();
    await t.db.execute("DELETE FROM accounts WHERE id = ?", [a]);
    const [row] = await t.db.select<{ account_id: number | null }>(
      "SELECT account_id FROM pdf_layouts WHERE id = ?",
      [id],
    );
    expect(row.account_id).toBeNull();
  });

  it("enforces change_sets and change_set_items CHECKs, UNIQUE(seq) and cascade", async () => {
    const insSet = (origin: string, status: string) =>
      t.db.execute(
        "INSERT INTO change_sets (title, origin, status, created_at) VALUES ('t', ?, ?, 'now')",
        [origin, status],
      );
    await expect(insSet("robot", "staged")).rejects.toThrow();
    await expect(insSet("agent", "weird")).rejects.toThrow();
    const setId = (await insSet("agent", "staged")).lastInsertId;
    const insItem = (seq: number, kind: string, extra = "", values: unknown[] = []) =>
      t.db.execute(
        `INSERT INTO change_set_items (change_set_id, seq, kind, before_json, after_json${extra ? ", " + extra.split("|")[0] : ""}) VALUES (?, ?, ?, '{}', '{}'${extra ? ", " + extra.split("|")[1] : ""})`,
        [setId, seq, kind, ...values] as never[],
      );
    const itemId = (await insItem(1, "set_payee")).lastInsertId;
    await expect(insItem(1, "set_payee")).rejects.toThrow();
    await expect(insItem(2, "bogus_kind")).rejects.toThrow();
    await expect(insItem(3, "set_payee", "decision|?", ["maybe"])).rejects.toThrow();
    await expect(insItem(4, "set_payee", "applied|?", [2])).rejects.toThrow();
    const [row] = await t.db.select<{ decision: string; applied: number }>(
      "SELECT decision, applied FROM change_set_items WHERE id = ?",
      [itemId],
    );
    expect(row).toEqual({ decision: "pending", applied: 0 });
    await t.db.execute("DELETE FROM change_sets WHERE id = ?", [setId]);
    expect(await t.db.select("SELECT 1 FROM change_set_items")).toEqual([]);
  });

  it("upgrades a v15 book preserving statement rows and lines", async () => {
    const old = openTestDb({ upToVersion: 15 });
    try {
      const acct = (
        await old.db.execute(
          "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Bank', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
        )
      ).lastInsertId;
      const imp = (
        await old.db.execute(
          "INSERT INTO statement_imports (account_id, format, source_file, content_hash, ledger_balance_cents, ledger_balance_date, created_count) VALUES (?, 'csv', 'a.csv', 'h', 500, '2026-01-31', 3)",
          [acct],
        )
      ).lastInsertId;
      await old.db.execute(
        "INSERT INTO statement_import_lines (import_id, account_id, line_key, action) VALUES (?, ?, 'k', 'ignored')",
        [imp, acct],
      );
      old.applyRemainingMigrations();
      const [row] = await old.db.select<Record<string, unknown>>(
        "SELECT id, format, content_hash, ledger_balance_cents, created_count, opening_balance_cents, checks_json FROM statement_imports",
      );
      expect(row).toEqual({
        id: imp,
        format: "csv",
        content_hash: "h",
        ledger_balance_cents: 500,
        created_count: 3,
        opening_balance_cents: null,
        checks_json: null,
      });
      expect(
        await old.db.select("SELECT line_key FROM statement_import_lines WHERE import_id = ?", [
          imp,
        ]),
      ).toEqual([{ line_key: "k" }]);
      await old.db.execute(
        "INSERT INTO statement_imports (account_id, format, source_file, content_hash) VALUES (?, 'pdf', 'a.pdf', 'h2')",
        [acct],
      );
    } finally {
      old.close();
    }
  });
});
