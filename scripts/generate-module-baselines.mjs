#!/usr/bin/env node
// Regenerates the core baseline and the per-module baselines from the numbered migrations.
//
//   node scripts/generate-module-baselines.mjs            write the baseline files
//   node scripts/generate-module-baselines.mjs --check    exit 1 when a committed file differs
//
// The generator applies migrations 0001-0051 to an in-memory database, then writes the schema
// (tables, then indexes, triggers and views, in creation order) and the seed rows that the
// migrations leave behind. A table listed in MODULE_TABLES goes to its module's baseline with its
// indexes and rows; every other table is core. `module_schema` rows are not part of the core
// baseline: the app records them when a module is installed.
import BetterSqlite3 from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../src-tauri/migrations",
);

/** Tables owned by each module, in the order their baselines create them. */
export const MODULE_TABLES = {
  business: [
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
  ],
  investments: [
    "investment_accounts",
    "lots",
    "lot_assignments",
    "contribution_limits",
    "retirement_contributions",
    "retirement_distributions",
    "metal_products",
  ],
  "data-brokers": [
    "privacy_settings",
    "privacy_outlook",
    "privacy_letters",
    "privacy_replies",
    "privacy_sightings",
    "privacy_searches",
    "privacy_imports",
    "privacy_sighting_dismissals",
    "privacy_members",
    "privacy_catalog_brokers",
    "privacy_catalog_refreshes",
  ],
};

const footerNote = (moduleId) =>
  `-- generated from migrations 0001-${moduleId === null ? "0051" : "0047"}; do not edit; new changes go in a new numbered file.`;

function headerOf(moduleId) {
  return moduleId === null
    ? "-- Core schema baseline: a new book starts here (user_version 51). Module tables live in modules/<id>/."
    : `-- Module baseline (version 1): ${moduleId}.`;
}

/** Relative path (under the migrations directory) of a baseline file. */
export function baselinePath(moduleId) {
  return moduleId === null
    ? join("baseline", "core.sql")
    : join("modules", moduleId, "0001_baseline.sql");
}

function applyMigrations(db, dir) {
  const files = readdirSync(dir)
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort();
  if (files.length === 0) throw new Error(`no migrations found in ${dir}`);
  db.pragma("foreign_keys = OFF");
  for (const name of files) {
    db.exec("BEGIN");
    try {
      db.exec(readFileSync(join(dir, name), "utf8"));
      const violations = db.pragma("foreign_key_check");
      if (violations.length > 0) throw new Error(`migration ${name} left foreign key violations`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

function quoteIdent(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

function rowInserts(db, table) {
  const columns = db.pragma(`table_info(${quoteIdent(table)})`).map((c) => c.name);
  const select = columns.map((c) => `quote(${quoteIdent(c)})`).join(", ");
  const names = columns.map(quoteIdent).join(", ");
  return db
    .prepare(`SELECT ${select} FROM ${quoteIdent(table)} ORDER BY rowid`)
    .raw()
    .all()
    .map((values) => `INSERT INTO ${quoteIdent(table)} (${names}) VALUES (${values.join(", ")});`);
}

/**
 * The baseline file contents, keyed by path relative to `migrationsDir`
 * (`baseline/core.sql`, `modules/<id>/0001_baseline.sql`).
 */
export function generate(migrationsDir = MIGRATIONS_DIR) {
  const db = new BetterSqlite3(":memory:");
  try {
    applyMigrations(db, migrationsDir);
    const owner = new Map();
    for (const [moduleId, tables] of Object.entries(MODULE_TABLES)) {
      for (const table of tables) owner.set(table, moduleId);
    }
    const objects = db
      .prepare(
        `SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'document_pages_fts_%' AND name NOT LIKE 'statement_chunks_fts_%'
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END,
                  rowid`,
      )
      .all();
    const tables = objects.filter((o) => o.type === "table").map((o) => o.name);
    for (const moduleTables of Object.values(MODULE_TABLES)) {
      for (const table of moduleTables) {
        if (!tables.includes(table)) throw new Error(`module table ${table} is not in the schema`);
      }
    }
    const ownerOf = (o) => owner.get(o.tbl) ?? null;
    const out = {};
    for (const moduleId of [null, ...Object.keys(MODULE_TABLES)]) {
      const statements = objects.filter((o) => ownerOf(o) === moduleId).map((o) => `${o.sql};`);
      const rowGroups = [];
      for (const table of tables) {
        if ((owner.get(table) ?? null) !== moduleId) continue;
        if (
          table === "module_schema" ||
          table.startsWith("document_pages_fts") ||
          table.startsWith("statement_chunks_fts")
        )
          continue;
        const inserts = rowInserts(db, table);
        if (inserts.length > 0) rowGroups.push(inserts.join("\n"));
      }
      // Schema statements and each table's rows are separated by a blank line.
      const body = [statements.join("\n\n"), ...rowGroups].filter((s) => s !== "").join("\n\n");
      out[baselinePath(moduleId)] = `${headerOf(moduleId)}\n${footerNote(moduleId)}\n\n${body}\n`;
    }
    return out;
  } finally {
    db.close();
  }
}

/** Paths whose committed content differs from the generated content (empty when in sync). */
export function checkBaselines(migrationsDir = MIGRATIONS_DIR, baselineDir = migrationsDir) {
  const generated = generate(migrationsDir);
  return Object.entries(generated)
    .filter(([path, content]) => {
      const file = join(baselineDir, path);
      return !existsSync(file) || readFileSync(file, "utf8") !== content;
    })
    .map(([path]) => path);
}

function main(argv) {
  if (argv.includes("--check")) {
    const stale = checkBaselines();
    if (stale.length > 0) {
      console.error(`baselines out of date: ${stale.join(", ")}`);
      process.exit(1);
    }
    console.log("baselines match the migrations");
    return;
  }
  for (const [path, content] of Object.entries(generate())) {
    const file = join(MIGRATIONS_DIR, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    console.log(`wrote ${path}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
