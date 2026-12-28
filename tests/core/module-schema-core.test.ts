/**
 * Core without module tables: install applies the schema, and every shared path (transaction
 * edits, TXF export, Outlook sharing, category moves, commodity checks) works on a new book that
 * lacks Business, Investments and data-brokers tables. Also a guard scan that keeps new couplings
 * from slipping into shared code. All values are invented; databases are in memory.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mem = vi.hoisted(() => ({ data: new Map<string, unknown>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => {
        const v = mem.data.get(k);
        return v === undefined ? undefined : structuredClone(v);
      },
      set: async (k: string, v: unknown) => void mem.data.set(k, structuredClone(v)),
      delete: async (k: string) => void mem.data.delete(k),
      save: async () => undefined,
    };
  }),
}));

import {
  buildTxfExport,
  getModuleInstalled,
  getModuleSchemaVersion,
  hasModuleSchema,
  installModule,
  mergeCategories,
  moveToCategory,
  postTransaction,
  SCHEMA_MODULE_IDS,
  setModuleInstalled,
  type NewTransaction,
  type Repositories,
} from "../../src/core";
import {
  loadOutlookSettings,
  outlookModuleKey,
  sendAsFor,
  setOutlookBook,
} from "../../src/outlook";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t?.close());

async function tableExists(name: string): Promise<boolean> {
  const rows = await t.db.select("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [
    name,
  ]);
  return rows.length > 0;
}

async function account(
  repos: Repositories,
  name: string,
  type: "ASSET" | "EXPENSE",
  role: "root_asset" | "root_expense",
) {
  const root = (await repos.ledger.getSystemAccount(role))!;
  return repos.ledger.insertAccount({ name, type, parent_id: root.id });
}

describe("schema access and install", () => {
  it("reads the module schema version and presence", async () => {
    t = openTestDb({ newBook: true, modules: ["business"] });
    expect(await getModuleSchemaVersion(t.db, "business")).toBe(4);
    expect(await hasModuleSchema(t.db, "business")).toBe(true);
    expect(await hasModuleSchema(t.db, "investments")).toBe(false);
    expect(await t.repos.moduleSchema.version("investments")).toBeNull();
  });

  it("installModule creates the tables, stores installed, and a second install keeps the version", async () => {
    t = openTestDb({ newBook: true });
    expect(await tableExists("lots")).toBe(false);
    await installModule(t.repos, "investments");
    expect(await tableExists("lots")).toBe(true);
    expect(await t.repos.bookSettings.get("modules.investments.installed")).toBe(true);
    await installModule(t.repos, "investments");
    expect(await t.repos.moduleSchema.version("investments")).toBe(2);
  });

  it("stores nothing when apply fails and propagates the error", async () => {
    t = openTestDb({ newBook: true });
    const failing = {
      bookSettings: t.repos.bookSettings,
      moduleSchema: {
        version: t.repos.moduleSchema.version,
        apply: async () => {
          throw new Error("This book is read-only, so the module can't be installed.");
        },
      },
    };
    await expect(installModule(failing, "business")).rejects.toThrow(/read-only/);
    expect(await t.repos.bookSettings.get("modules.business.installed")).toBeUndefined();
  });

  it("apply without a database method says the build can't install modules", async () => {
    t = openTestDb({ newBook: true });
    const { applyModuleSchema: _unused, ...rest } = t.db;
    void _unused;
    const { createModuleSchemaRepo } = await import("../../src/core");
    await expect(createModuleSchemaRepo(rest).apply("business")).rejects.toThrow(
      /can't install modules/,
    );
  });

  it("getModuleInstalled is false without the schema, even with a stored flag or data", async () => {
    t = openTestDb({ newBook: true });
    const settings = t.repos.bookSettings;
    await setModuleInstalled(settings, "business", true);
    const yes = async () => true;
    expect(await getModuleInstalled(settings, "business", yes, t.repos.moduleSchema)).toBe(false);
    expect(await getModuleInstalled(settings, "business", yes)).toBe(true); // no schema gate
    await t.repos.moduleSchema.apply("business");
    expect(await getModuleInstalled(settings, "business", yes, t.repos.moduleSchema)).toBe(true);
  });

  it("Remove keeps the tables", async () => {
    t = openTestDb({ newBook: true });
    await installModule(t.repos, "business");
    await setModuleInstalled(t.repos.bookSettings, "business", false);
    expect(await tableExists("invoices")).toBe(true);
    expect(await t.repos.moduleSchema.version("business")).toBe(4);
  });
});

describe("core paths on a new book without module tables", () => {
  beforeEach(() => {
    t = openTestDb({ newBook: true });
  });

  it("edits a transaction, including a date change into another year", async () => {
    const checking = await account(t.repos, "Test Checking", "ASSET", "root_asset");
    const food = await account(t.repos, "Test Food", "EXPENSE", "root_expense");
    const input: NewTransaction = {
      date: "2031-03-04",
      payee_id: null,
      memo: "first",
      splits: [
        { account_id: food.id, amount_cents: 1234 },
        { account_id: checking.id, amount_cents: -1234 },
      ],
    };
    const posted = await postTransaction(t.repos.ledger, input);
    const edited = await t.repos.ledger.replaceTransaction(posted.id, {
      ...input,
      date: "2032-01-09",
      memo: "second",
    });
    expect(edited?.date).toBe("2032-01-09");
    expect(edited?.memo).toBe("second");
  });

  it("moves the tax year of retirement tags when Investments is installed", async () => {
    await t.repos.moduleSchema.apply("investments");
    const retirement = await account(t.repos, "Test 401k", "ASSET", "root_asset");
    const food = await account(t.repos, "Test Food", "EXPENSE", "root_expense");
    await t.db.execute(
      "INSERT INTO investment_accounts (account_id, kind, retirement_type) VALUES (?, 'retirement', '401k')",
      [retirement.id],
    );
    const input: NewTransaction = {
      date: "2031-03-04",
      payee_id: null,
      memo: null,
      splits: [
        { account_id: food.id, amount_cents: 500 },
        { account_id: retirement.id, amount_cents: -500 },
      ],
    };
    const posted = await postTransaction(t.repos.ledger, input);
    await t.db.execute(
      "INSERT INTO retirement_contributions (transaction_id, account_id, kind, tax_year) VALUES (?, ?, 'personal', 2031)",
      [posted.id, retirement.id],
    );
    await t.repos.ledger.replaceTransaction(posted.id, { ...input, date: "2032-02-02" });
    const rows = await t.db.select<{ tax_year: number }>(
      "SELECT tax_year FROM retirement_contributions WHERE transaction_id = ?",
      [posted.id],
    );
    expect(rows).toEqual([{ tax_year: 2032 }]);
  });

  it("exports TXF the same as a book whose Business module has no rules", async () => {
    const without = await buildTxfExport(t.repos, {
      tax_year: 2031,
      mode: "summary",
      generated_on: "2032-01-15",
    });
    const other = openTestDb({ newBook: true, modules: ["business"] });
    try {
      const withModule = await buildTxfExport(other.repos, {
        tax_year: 2031,
        mode: "summary",
        generated_on: "2032-01-15",
      });
      expect(without).toEqual(withModule);
    } finally {
      other.close();
    }
  });

  describe("outlook shared settings", () => {
    beforeEach(() => {
      mem.data.clear();
      mem.data.set("bookPath", "/books/sample/fin-app.db");
      setOutlookBook(t.repos.outlook, t.repos.privacyOutlook, async () =>
        hasModuleSchema(t.db, "data-brokers"),
      );
    });
    afterEach(() => setOutlookBook(null));

    it("loads the book's connections and sendAs without the privacy table", async () => {
      const id = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Sample Studio')"))
        .lastInsertId;
      await t.repos.outlook.upsert({
        business_id: id,
        connection_id: "c0123456789abcdef",
        address: "a@example.com",
        name: null,
      });
      const settings = await loadOutlookSettings();
      expect(Object.values(settings.connections).map((c) => c.address)).toEqual(["a@example.com"]);
      expect(await sendAsFor("c0123456789abcdef")).toBeNull();
      expect(await sendAsFor("unknown-connection")).toBeNull();
    });

    it("shows the module's account once the data-brokers schema is applied", async () => {
      await t.repos.moduleSchema.apply("data-brokers");
      await t.repos.privacyOutlook.upsert({
        connection_id: "cmodule0123456789",
        address: "m@example.com",
        name: null,
      });
      const settings = await loadOutlookSettings();
      expect(Object.keys(settings.connections)).toContain(
        outlookModuleKey("/books/sample/fin-app.db", "data-brokers"),
      );
    });
  });

  it("moves and merges categories without the Business tables", async () => {
    const checking = await account(t.repos, "Test Checking", "ASSET", "root_asset");
    const a = await account(t.repos, "Test Cat A", "EXPENSE", "root_expense");
    const b = await account(t.repos, "Test Cat B", "EXPENSE", "root_expense");
    const posted = await postTransaction(t.repos.ledger, {
      date: "2031-03-04",
      payee_id: null,
      memo: null,
      splits: [
        { account_id: a.id, amount_cents: 700 },
        { account_id: checking.id, amount_cents: -700 },
      ],
    });
    expect(await t.repos.categoryMove.listBusinessTaxLines()).toEqual([]);
    const result = await moveToCategory(t.repos, { transactionIds: [posted.id] }, b.id, {
      setPayeeDefaults: false,
    });
    expect(result.moved_splits).toBe(1);
    const merged = await mergeCategories(t.repos, [b.id], a.id);
    expect(merged.moved_splits).toBe(1);
  });

  it("treats a missing Investments schema as not used when checking commodities", async () => {
    const c = await t.repos.commodities.create({
      kind: "stock",
      name: "Test Fund",
      symbol: "TSTF",
    });
    const updated = await t.repos.commodities.update(c.id, { quote_source: "yahoo" });
    expect(updated.quote_source).toBe("yahoo");
    const scaled = await t.repos.commodities.update(c.id, { price_scale: 10000 });
    expect(scaled.price_scale).toBe(10000);
  });
});

// ---------------------------------------------------------------- guard scan

const SRC = resolve(fileURLToPath(new URL("../../src", import.meta.url)));

const MODULE_TABLES = [
  "business_deposit_accounts",
  "customers",
  "invoices",
  "custom_fields",
  "invoice_lines",
  "invoice_payments",
  "invoice_documents",
  "invoice_deposit_ignores",
  "estimates",
  "estimate_lines",
  "estimate_custom_fields",
  "estimate_documents",
  "recurring_schedules",
  "time_entries",
  "invoice_reminders",
  "customer_1099",
  "business_accounts",
  "business_transaction_overrides",
  "business_tax_lines",
  "business_category_rules",
  "invoice_donations",
  "donation_expenses",
  "investment_accounts",
  "lots",
  "lot_assignments",
  "investment_imports",
  "investment_import_lines",
  "contribution_limits",
  "retirement_contributions",
  "retirement_distributions",
  "metal_products",
  "privacy_catalog_brokers",
  "privacy_custom_fields",
  "privacy_catalog_refreshes",
  "privacy_imports",
  "privacy_letters",
  "privacy_members",
  "privacy_outlook",
  "privacy_replies",
  "privacy_searches",
  "privacy_settings",
  "privacy_sighting_dismissals",
  "privacy_sightings",
];

/**
 * Repository keys of the module repositories, derived from `src/core/index.ts`: the factories
 * imported from the module folders, then the `createRepositories` keys that call one of them
 * (`businesses` and `outlook` read core tables).
 */
const INDEX_SRC = readFileSync(join(SRC, "core/index.ts"), "utf8");
const MODULE_FACTORIES = new Set(
  [...INDEX_SRC.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/(?:business|investments|privacy)\//g)]
    .flatMap((m) => m[1].split(","))
    .map((name) => name.trim().replace(/^type\s+/, ""))
    .filter((name) => /^create\w+$/.test(name)),
);
const MODULE_REPO_KEYS = [...INDEX_SRC.matchAll(/^\s+(\w+): (create\w+)\(/gm)]
  .filter((m) => MODULE_FACTORIES.has(m[2]))
  .map((m) => m[1])
  .filter((key) => key !== "businesses" && key !== "outlook");

const ALLOW_LIST = [
  "core/repositories/ledger.ts",
  "core/txf.ts",
  "outlook.ts",
  "book.ts",
  "core/repositories/category-move.ts",
  "core/repositories/commodities.ts",
  "core/index.ts",
];

const SKIP_DIRS = ["core/business/", "core/investments/", "core/privacy/", "modules/", "help/"];

const TABLE_ALT = MODULE_TABLES.join("|");
const SQL_RE = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+(?:${TABLE_ALT})\\b`, "i");
const LITERAL_RE = new RegExp(`(["'\`])(?:${TABLE_ALT})\\1`);
const REPO_KEYS = MODULE_REPO_KEYS.join("|");
const REPO_RE = new RegExp(`\\brepos\\.(?:${REPO_KEYS})\\b`);

/** Names that hold the whole repository set: `repos`, `const r = repos`, `r: Repositories`. */
function repoAliases(source: string): string[] {
  const names = new Set(["repos"]);
  for (const m of source.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*repos\s*[;,\n]/g)) {
    names.add(m[1]);
  }
  for (const m of source.matchAll(/\b(\w+)\s*:\s*Repositories\b/g)) names.add(m[1]);
  return [...names];
}

/** True when the source reads a module repository: `repos.lots`, `r.lots`, or `{ lots } = repos`. */
function reachesModuleRepo(source: string): boolean {
  if (REPO_RE.test(source)) return true;
  const aliases = repoAliases(source);
  const access = new RegExp(`\\b(?:${aliases.join("|")})\\.(?:${REPO_KEYS})\\b`);
  const destructure = new RegExp(
    `\\{[^}]*\\b(?:${REPO_KEYS})\\b[^}]*\\}\\s*=\\s*(?:${aliases.join("|")})(?![\\w.])`,
  );
  return access.test(source) || destructure.test(source);
}

/** Which kinds of coupling the source has: a = SQL, b = table-name literal, c = repo call. */
export function couplings(source: string): string[] {
  const out: string[] = [];
  if (SQL_RE.test(source)) out.push("a");
  if (LITERAL_RE.test(source)) out.push("b");
  if (reachesModuleRepo(source)) out.push("c");
  return out;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

const files = walk(SRC).map((full) => ({ rel: relative(SRC, full).replaceAll("\\", "/"), full }));

const IMPORTER_RE =
  /^core\/(gnucash-full-import|gnucash-import|quickbooks-import|statement-import|import-review|import-archive)\.ts$|^core\/repositories\/quickbooks\.ts$|^core\/pdf-import\//;

describe("guard scan", () => {
  it("derives the module repository keys from core/index.ts", () => {
    expect(MODULE_REPO_KEYS).toHaveLength(26);
    expect(MODULE_REPO_KEYS).toEqual(
      expect.arrayContaining(["invoices", "lots", "privacyData", "investmentExportSkips"]),
    );
    expect(MODULE_REPO_KEYS).not.toContain("businesses");
  });

  it("detects each kind of coupling", () => {
    expect(couplings("db.execute('UPDATE lots SET x = 1')")).toEqual(["a"]);
    expect(couplings("const t = 'privacy_outlook';")).toEqual(["b"]);
    expect(couplings("await repos.retirementTags.list()")).toEqual(["c"]);
    expect(couplings("repos.businesses.list(); repos.outlook.list()")).toEqual([]);
  });

  it("catches destructured and aliased repository access (kind c)", () => {
    expect(couplings("const { lots } = repos;")).toEqual(["c"]);
    expect(couplings("const { businesses, retirementTags: tags } = repos;")).toEqual(["c"]);
    expect(couplings("const r = repos;\nawait r.retirementTags.list();")).toEqual(["c"]);
    expect(couplings("function f(store: Repositories) { return store.lots.list(); }")).toEqual([
      "c",
    ]);
    expect(couplings("const { lots } = repos.ledger;")).toEqual([]);
    expect(couplings("const r = other;\nr.lots.list();")).toEqual([]);
    expect(couplings("const { businesses } = repos;")).toEqual([]);
  });

  it("lists exactly the tables that the module baseline files create", () => {
    const created: string[] = [];
    const dirs = readdirSync(join(SRC, "../src-tauri/migrations/modules")).sort();
    expect([...SCHEMA_MODULE_IDS].sort()).toEqual(dirs);
    for (const id of dirs) {
      const dir = join(SRC, `../src-tauri/migrations/modules/${id}`);
      const sql = readdirSync(dir)
        .filter((n) => n.endsWith(".sql"))
        .sort()
        .map((n) => readFileSync(join(dir, n), "utf8"))
        .join("\n");
      created.push(...[...sql.matchAll(/^CREATE TABLE "?(\w+)"? /gm)].map((m) => m[1]));
    }
    expect([...MODULE_TABLES].sort()).toEqual(created.sort());
  });

  it("finds no coupling in shared code outside the allow-list", () => {
    const offenders = files
      .filter(({ rel }) => !SKIP_DIRS.some((d) => rel.startsWith(d)) && !ALLOW_LIST.includes(rel))
      .map(({ rel, full }) => ({ rel, kinds: couplings(readFileSync(full, "utf8")) }))
      .filter((f) => f.kinds.length > 0);
    expect(offenders).toEqual([]);
  });

  it("finds no coupling in any importer", () => {
    const importers = files.filter(({ rel }) => IMPORTER_RE.test(rel));
    expect(importers.length).toBeGreaterThan(0);
    const offenders = importers
      .map(({ rel, full }) => ({ rel, kinds: couplings(readFileSync(full, "utf8")) }))
      .filter((f) => f.kinds.length > 0);
    expect(offenders).toEqual([]);
  });
});
