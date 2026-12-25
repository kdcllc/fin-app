/**
 * Expense categories by purpose (a business, personal, or still to review) with their tax line:
 * list, create, edit, change many at once (with undo) and create the starter set of a business's
 * tax form. The purpose is the existing category rule (`business_category_rules`); a business
 * category's line is a `business_tax_lines` row, a personal one an `account_tax_lines` row.
 * Money-free; no SQL here (see `repositories/category-move.ts`).
 */
import type { BatchStatement } from "../db";
import type { BusinessTaxLineKind } from "./business-tax-lines";
import { crosswalkTaxLineCode, findTaxLineDef, taxFormLabel } from "./business-tax-lines";
import type { TaxTreatment } from "./business-types";
import { businessTaxLineOptions, loadExpenseTaxLineLookup } from "./business-tax";
import { listCategoryBusiness } from "./business-finance";
import { getBusiness } from "./businesses";
import type { LedgerAccount } from "../entities";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { localToday } from "../local-date";
import type { BusinessTaxLineRow } from "../repositories/category-move";

export type CategoryPurpose =
  { kind: "business"; business_id: number } | { kind: "personal" } | { kind: "review" };

/** The line a category shows for its purpose. */
export interface CategoryTaxLine {
  /** Business form line key (`schedule_c.supplies`), for a business purpose. */
  line_key: string | null;
  /** `tax_lines.code`, for a personal or review purpose. */
  code: string | null;
  /** The form's line number, or null when the line has none. */
  number: string | null;
  label: string;
  /** The category that carries the line; the category itself when it is its own. */
  from_account_id: number;
}

/** A tax line row stored on the category itself, whether or not its present purpose uses it. */
export interface StoredCategoryLine {
  /** The business a form line was chosen for; null for a line from `tax_lines`. */
  business_id: number | null;
  line_key: string | null;
  code: string | null;
  number: string | null;
  label: string;
}

export interface CategoryPurposeRow {
  account_id: number;
  parent_id: number | null;
  name: string;
  path: string;
  depth: number;
  /** Closed. */
  archived: boolean;
  purpose: CategoryPurpose;
  /** The purpose comes from a category above (or from nothing: review). */
  inherited: boolean;
  inherited_from: number | null;
  tax_line: CategoryTaxLine | null;
  stored_lines: StoredCategoryLine[];
}

export interface CategoryForm {
  name: string;
  purpose: CategoryPurpose;
  /**
   * A business form line key for a business purpose; a `tax_lines.code` of a non-Schedule-C
   * deduction line for a personal or review one; null for none.
   */
  taxLine: string | null;
  /** The category it is inside; null = top level. Left out: a new one is top level, else it stays. */
  parent_id?: number | null;
}

export interface CategoryWriteResult {
  account: LedgerAccount;
  /** When None was chosen but a category above still gives a line: that line. */
  tax_line_from_parent: CategoryTaxLine | null;
}

export interface PersonalTaxLineOption {
  code: string;
  line: string | null;
  label: string;
  form: string;
}

const isScheduleC = (code: string | undefined): boolean => code?.startsWith("SCH_C_") === true;

function purposeOf(effective: "auto" | "never" | number): CategoryPurpose {
  if (typeof effective === "number") return { kind: "business", business_id: effective };
  return effective === "never" ? { kind: "personal" } : { kind: "review" };
}

const sameKind = (kind: BusinessTaxLineKind): boolean => kind === "expense" || kind === "cogs";

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** The non-Schedule-C deduction lines a personal category may use. */
export async function listPersonalTaxLineOptions(
  repos: Repositories,
): Promise<PersonalTaxLineOption[]> {
  const lines = await repos.taxLines.list();
  return lines
    .filter((l) => l.kind === "deduction" && !isScheduleC(l.code))
    .map((l) => ({ code: l.code, line: l.line, label: l.label, form: l.form }));
}

/**
 * Every expense category except Uncategorized, in tree order, with its purpose (the existing
 * category rule, `auto` shown as review) and the tax line it shows for that purpose.
 * A business category's line is the one the business tax report uses.
 */
export async function listCategoryPurposes(
  repos: Repositories,
  options: { year?: number } = {},
): Promise<CategoryPurposeRow[]> {
  const year = options.year ?? Number(localToday().slice(0, 4));
  const [rows, accounts, taxLines, mappings, businessLines] = await Promise.all([
    listCategoryBusiness(repos),
    repos.ledger.listAccounts(),
    repos.taxLines.list({ includeArchived: true }),
    repos.taxLines.listMappings(),
    repos.categoryMove.listBusinessTaxLines(),
  ]);
  const parentOf = new Map(accounts.map((a) => [a.id, a.parent_id]));
  const lineById = new Map(taxLines.map((l) => [l.id, l]));
  const mapped = new Map(mappings.map((m) => [m.accountId, m.taxLineId]));
  const lookups = new Map<number, Awaited<ReturnType<typeof loadExpenseTaxLineLookup>>>();
  const ownBusinessRows = new Map<string, string>();
  for (const r of businessLines)
    ownBusinessRows.set(`${r.business_id}|${r.account_id}`, r.line_key);

  /** The nearest category at or above `id` for which `has` is true. */
  const nearest = (id: number, has: (candidate: number) => boolean): number | null => {
    const seen = new Set<number>();
    let current: number | null = id;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      if (has(current)) return current;
      current = parentOf.get(current) ?? null;
    }
    return null;
  };

  const storedLines = (id: number): StoredCategoryLine[] => {
    const out: StoredCategoryLine[] = businessLines
      .filter((l) => l.account_id === id)
      .map((l) => {
        const def = findTaxLineDef(l.line_key.split(".")[0] as TaxTreatment, l.line_key);
        return {
          business_id: l.business_id,
          line_key: l.line_key,
          code: null,
          number: def?.lineNumber(year) ?? null,
          label: def?.label ?? l.line_key,
        };
      });
    const line = lineById.get(mapped.get(id) ?? -1);
    if (line !== undefined) {
      out.push({
        business_id: null,
        line_key: null,
        code: line.code,
        number: line.line,
        label: line.label,
      });
    }
    return out;
  };

  // The Expenses root is the heading above every category, not a category: drop it, so the
  // top-level categories are depth 0 with no parent.
  const rootAccount = accounts.find((a) => a.system_role === "root_expense");
  const rootId = rootAccount?.id ?? null;
  const rootPrefix = rootAccount === undefined ? "" : `${rootAccount.name}:`;
  const out: CategoryPurposeRow[] = [];
  for (const r of rows) {
    if (r.account_id === rootId) continue;
    const purpose = purposeOf(r.effective);
    let taxLine: CategoryTaxLine | null = null;
    if (purpose.kind === "business") {
      if (!lookups.has(purpose.business_id)) {
        lookups.set(
          purpose.business_id,
          await loadExpenseTaxLineLookup(repos, purpose.business_id),
        );
      }
      const lookup = lookups.get(purpose.business_id) ?? null;
      const def = lookup?.line(r.account_id) ?? null;
      const number = def?.lineNumber(year) ?? null;
      if (def !== null && number !== null) {
        const businessId = purpose.business_id;
        const own = nearest(r.account_id, (id) => {
          const key = ownBusinessRows.get(`${businessId}|${id}`);
          return key === def.key;
        });
        taxLine = {
          line_key: def.key,
          code: null,
          number,
          label: def.label,
          from_account_id: own ?? nearest(r.account_id, (id) => mapped.has(id)) ?? r.account_id,
        };
      }
    } else {
      const from = nearest(r.account_id, (id) => mapped.has(id));
      const line = from === null ? undefined : lineById.get(mapped.get(from) as number);
      if (from !== null && line !== undefined) {
        taxLine = {
          line_key: null,
          code: line.code,
          number: line.line,
          label: line.label,
          from_account_id: from,
        };
      }
    }
    out.push({
      account_id: r.account_id,
      parent_id: r.parent_id === rootId ? null : r.parent_id,
      name: r.name,
      path: r.path.startsWith(rootPrefix) ? r.path.slice(rootPrefix.length) : r.path,
      depth: Math.max(0, r.depth - 1),
      archived: r.archived,
      purpose,
      inherited: r.inherited_from !== null,
      inherited_from: r.inherited_from,
      tax_line: taxLine,
      stored_lines: storedLines(r.account_id),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Create and update
// ---------------------------------------------------------------------------

interface PreparedLine {
  /** The business form line key to store, or null. */
  business_key: string | null;
  /** The `tax_lines.id` to store, or null. */
  tax_line_id: number | null;
  /** The business has no tax form, so no line could be chosen: every stored line stays. */
  keeps_stored?: boolean;
  /** The Schedule C `tax_lines` row to keep: the one that lands on the chosen form line. */
  keeps_line_id?: number;
}

async function prepareForm(repos: Repositories, form: CategoryForm): Promise<PreparedLine> {
  const { purpose, taxLine } = form;
  if (purpose.kind === "business") {
    const business = await getBusiness(repos, purpose.business_id);
    if (!business) throw new ValidationError(`Business ${purpose.business_id} does not exist.`);
    if (taxLine === null) {
      return { business_key: null, tax_line_id: null, keeps_stored: !business.tax_treatment };
    }
    if (!business.tax_treatment) {
      throw new ValidationError(
        `${business.name} has no tax treatment set, so a tax line cannot be chosen.`,
      );
    }
    const def = findTaxLineDef(business.tax_treatment, taxLine);
    if (def === null) {
      throw new ValidationError(
        `Line ${taxLine} is not on ${taxFormLabel(business.tax_treatment)}.`,
      );
    }
    if (!sameKind(def.kind)) {
      throw new ValidationError(
        `"${def.label}" is an income line; an expense category needs an expense or cost of goods line.`,
      );
    }
    return { business_key: taxLine, tax_line_id: null };
  }
  if (taxLine === null) return { business_key: null, tax_line_id: null };
  const line = (await repos.taxLines.list()).find((l) => l.code === taxLine);
  if (line === undefined || line.kind !== "deduction" || isScheduleC(line.code)) {
    throw new ValidationError(`Line ${taxLine} is not a personal deduction line on the form.`);
  }
  return { business_key: null, tax_line_id: line.id };
}

function openSiblingNames(
  accounts: readonly LedgerAccount[],
  parentId: number | null,
  exceptId: number | null,
): Set<string> {
  const names = new Set<string>();
  for (const a of accounts) {
    if (a.type !== "EXPENSE" || a.parent_id !== parentId || a.archived || a.id === exceptId) {
      continue;
    }
    if (a.system_role !== null) continue;
    names.add(a.name.trim().toLowerCase());
  }
  return names;
}

async function expenseRootId(repos: Repositories): Promise<number> {
  const root = await repos.ledger.getSystemAccount("root_expense");
  if (root === null) throw new ValidationError("The Expenses root account is missing.");
  return root.id;
}

function requireName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new ValidationError("A category needs a name.");
  return trimmed;
}

/** The account id of a chosen parent (the Expenses root for null). */
function resolveParentId(
  accounts: readonly LedgerAccount[],
  rootId: number,
  parentId: number | null,
  child: LedgerAccount | null,
): number {
  if (parentId === null) return rootId;
  if (child !== null && parentId === child.parent_id) return parentId;
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const parent = byId.get(parentId);
  if (parent === undefined || parent.type !== "EXPENSE" || parent.system_role !== null) {
    throw new ValidationError("A category's parent must be another expense category.");
  }
  if (parent.archived) {
    throw new ValidationError(`"${parent.name}" is closed, so a category cannot be put inside it.`);
  }
  const seen = new Set<number>();
  for (let a: LedgerAccount | undefined = parent; a !== undefined && !seen.has(a.id);) {
    if (a.id === child?.id) {
      throw new ValidationError("A category cannot be inside itself or its own subcategories.");
    }
    seen.add(a.id);
    a = a.parent_id === null ? undefined : byId.get(a.parent_id);
  }
  return parentId;
}

/**
 * Change only a category's name and parent, in one atomic write. Its own purpose and lines stay;
 * what it takes from a parent then comes from the new one.
 */
export async function moveOrRenameCategory(
  repos: Repositories,
  id: number,
  change: { name: string; parent_id?: number | null },
): Promise<LedgerAccount> {
  const statements = await placeStatements(repos, id, change);
  if (statements.length > 0) await repos.batch(statements);
  const account = await repos.ledger.getAccount(id);
  if (account === null) throw new Error("Category update did not persist.");
  return account;
}

/** Statements for a changed name or parent, checked against the names already there. */
async function placeStatements(
  repos: Repositories,
  id: number,
  change: { name: string; parent_id?: number | null },
): Promise<BatchStatement[]> {
  const [accounts, rootId] = await Promise.all([repos.ledger.listAccounts(), expenseRootId(repos)]);
  const existing = accounts.find((a) => a.id === id);
  if (existing === undefined || existing.type !== "EXPENSE" || existing.system_role !== null) {
    throw new ValidationError(`Category ${id} does not exist.`);
  }
  const name = requireName(change.name);
  const parentId =
    change.parent_id === undefined
      ? existing.parent_id
      : resolveParentId(accounts, rootId, change.parent_id, existing);
  const renamed = name !== existing.name;
  const moved = parentId !== existing.parent_id;
  if (
    (renamed || moved) &&
    openSiblingNames(accounts, parentId, id).has(name.trim().toLowerCase())
  ) {
    throw new ValidationError(`A category named "${name}" already exists.`);
  }
  const out: BatchStatement[] = [];
  if (renamed) out.push(repos.categoryMove.renameAccount(id, name));
  if (moved) {
    out.push(repos.categoryMove.setCategoryParent(id, parentId === rootId ? null : parentId));
  }
  return out;
}

/** Statements that make the stored rule and lines say what the form says. */
function formStatements(
  repos: Repositories,
  account: number | "new",
  form: CategoryForm,
  line: PreparedLine,
): BatchStatement[] {
  const move = repos.categoryMove;
  const { purpose } = form;
  const out: BatchStatement[] = [];
  if (purpose.kind === "business") out.push(move.setRule(account, purpose.business_id));
  else if (purpose.kind === "personal") out.push(move.setRule(account, null));
  else out.push(move.clearRule(account));
  if (line.keeps_stored) return out;
  // The form replaces the whole line: the old purpose's line, the Schedule C row and the old line.
  out.push(move.deleteBusinessLines(account), move.deleteAccountLine(account));
  if (line.keeps_line_id !== undefined) out.push(move.setAccountLine(account, line.keeps_line_id));
  if (purpose.kind === "business" && line.business_key !== null) {
    out.push(move.setBusinessLine(purpose.business_id, account, line.business_key));
  }
  if (purpose.kind !== "business" && line.tax_line_id !== null) {
    out.push(move.setAccountLine(account, line.tax_line_id));
  }
  return out;
}

/**
 * Create an expense category with its purpose and line, in one atomic write.
 * @throws ValidationError for a blank or duplicate open name, an unusable parent, a line not on the form,
 *   or a line given for a business with no tax treatment (nothing is written)
 */
export async function createCategory(
  repos: Repositories,
  form: CategoryForm,
): Promise<CategoryWriteResult> {
  const name = requireName(form.name);
  const line = await prepareForm(repos, form);
  const [accounts, rootId] = await Promise.all([repos.ledger.listAccounts(), expenseRootId(repos)]);
  const parentId = resolveParentId(accounts, rootId, form.parent_id ?? null, null);
  if (openSiblingNames(accounts, parentId, null).has(name.toLowerCase())) {
    throw new ValidationError(`A category named "${name}" already exists.`);
  }
  const results = await repos.batch([
    repos.categoryMove.insertCategory(name, form.parent_id ?? null),
    ...formStatements(repos, "new", form, line),
  ]);
  const account = await repos.ledger.getAccount(results[0].lastInsertId);
  if (account === null) throw new Error("Category insert did not persist.");
  return { account, tax_line_from_parent: null };
}

/**
 * Change a category's name, parent, purpose and line in one atomic write. The name is checked only
 * when it or the parent changes.
 */
export async function updateCategory(
  repos: Repositories,
  id: number,
  form: CategoryForm,
): Promise<CategoryWriteResult> {
  const existing = await repos.ledger.getAccount(id);
  if (existing === null || existing.type !== "EXPENSE" || existing.system_role !== null) {
    throw new ValidationError(`Category ${id} does not exist.`);
  }
  const name = requireName(form.name);
  const line = await prepareForm(repos, form);
  if (line.business_key !== null) {
    // "Deductible meals" on a form without that line stays known for the report and other forms.
    const [mappings, taxLines] = await Promise.all([
      repos.taxLines.listMappings(),
      repos.taxLines.list({ includeArchived: true }),
    ]);
    const stored = mappings.find((m) => m.accountId === id);
    const code = taxLines.find((l) => l.id === stored?.taxLineId)?.code;
    const treatment = line.business_key.split(".")[0] as TaxTreatment;
    if (
      stored !== undefined &&
      code !== undefined &&
      isScheduleC(code) &&
      crosswalkTaxLineCode(treatment, code)?.key === line.business_key
    ) {
      line.keeps_line_id = stored.taxLineId;
    }
  }
  const statements = await placeStatements(repos, id, { name, parent_id: form.parent_id });
  statements.push(...formStatements(repos, id, form, line));
  const before = (await listCategoryPurposes(repos)).find((r) => r.account_id === id)?.purpose;
  const business = form.purpose.kind === "business" ? form.purpose.business_id : null;
  const businessBefore = before?.kind === "business" ? before.business_id : null;
  if (
    form.purpose.kind !== "personal" &&
    before?.kind === form.purpose.kind &&
    businessBefore === business
  ) {
    // The purpose did not change: lines other businesses set on this category stay.
    for (const l of await repos.categoryMove.listBusinessTaxLines()) {
      if (l.account_id === id && l.business_id !== business) {
        statements.push(repos.categoryMove.setBusinessLine(l.business_id, id, l.line_key));
      }
    }
  }
  await repos.batch(statements);
  const account = await repos.ledger.getAccount(id);
  if (account === null) throw new Error("Category update did not persist.");
  let fromParent: CategoryTaxLine | null = null;
  if (form.taxLine === null) {
    const row = (await listCategoryPurposes(repos)).find((r) => r.account_id === id);
    fromParent = row?.tax_line ?? null;
  }
  return { account, tax_line_from_parent: fromParent };
}

// ---------------------------------------------------------------------------
// Change many purposes
// ---------------------------------------------------------------------------

interface PurposeUndoEntry {
  account_id: number;
  /** The own rule before: null = none, else its business (null business = personal). */
  rule_before: { business_id: number | null } | null;
  business_lines_removed: BusinessTaxLineRow[];
  account_line_removed: { tax_line_id: number } | null;
}

export interface CategoriesPurposeUndo {
  purpose: CategoryPurpose;
  entries: PurposeUndoEntry[];
}

/**
 * Set the purpose of many categories in one atomic write. The line of the old purpose goes:
 * a business keeps only a Schedule C row that has no line of its own on the form (and loses a
 * personal line); personal loses its business lines and its Schedule C row; review loses its
 * business lines.
 */
export async function setCategoriesPurpose(
  repos: Repositories,
  ids: readonly number[],
  purpose: CategoryPurpose,
): Promise<{ changed: number; undo: CategoriesPurposeUndo }> {
  const unique = [...new Set(ids)];
  const accounts = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a]));
  for (const id of unique) {
    const a = accounts.get(id);
    if (a === undefined || a.type !== "EXPENSE" || a.system_role !== null) {
      throw new ValidationError(`Category ${id} does not exist.`);
    }
  }
  if (purpose.kind === "business" && !(await getBusiness(repos, purpose.business_id))) {
    throw new ValidationError(`Business ${purpose.business_id} does not exist.`);
  }
  const [rules, businessLines, mappings, taxLines] = await Promise.all([
    repos.businessFinance.listCategoryRules(),
    repos.categoryMove.listBusinessTaxLines(),
    repos.taxLines.listMappings(),
    repos.taxLines.list({ includeArchived: true }),
  ]);
  const ruleOf = new Map(rules.map((r) => [r.account_id, r.business_id]));
  const codeById = new Map(taxLines.map((l) => [l.id, l.code]));
  const move = repos.categoryMove;
  const statements: BatchStatement[] = [];
  const entries: PurposeUndoEntry[] = [];
  for (const id of unique) {
    const ownLines = businessLines.filter((l) => l.account_id === id);
    const mapping = mappings.find((m) => m.accountId === id) ?? null;
    const sched = mapping !== null && isScheduleC(codeById.get(mapping.taxLineId));
    const removedBusiness =
      purpose.kind === "business"
        ? ownLines.filter((l) => l.business_id !== purpose.business_id)
        : ownLines;
    let removeAccountLine = false;
    if (purpose.kind === "business") removeAccountLine = mapping !== null && !sched;
    else if (purpose.kind === "personal") removeAccountLine = mapping !== null && sched;
    entries.push({
      account_id: id,
      rule_before: ruleOf.has(id) ? { business_id: ruleOf.get(id) ?? null } : null,
      business_lines_removed: removedBusiness,
      account_line_removed:
        removeAccountLine && mapping !== null ? { tax_line_id: mapping.taxLineId } : null,
    });
    if (purpose.kind === "business") statements.push(move.setRule(id, purpose.business_id));
    else if (purpose.kind === "personal") statements.push(move.setRule(id, null));
    else statements.push(move.clearRule(id));
    if (purpose.kind === "business") {
      statements.push(move.deleteBusinessLines(id, purpose.business_id));
    } else if (ownLines.length > 0) {
      statements.push(move.deleteBusinessLines(id));
    }
    if (removeAccountLine) statements.push(move.deleteAccountLine(id));
  }
  if (statements.length > 0) await repos.batch(statements);
  return { changed: unique.length, undo: { purpose, entries } };
}

/**
 * Undo `setCategoriesPurpose` atomically, for each category whose own rule is still the one
 * that was set; the others are counted as `changed_since`.
 */
export async function undoCategoriesPurpose(
  repos: Repositories,
  undo: CategoriesPurposeUndo,
): Promise<{ restored: number; changed_since: number }> {
  const rules = new Map(
    (await repos.businessFinance.listCategoryRules()).map((r) => [r.account_id, r.business_id]),
  );
  const accounts = new Set((await repos.ledger.listAccounts()).map((a) => a.id));
  const move = repos.categoryMove;
  const statements: BatchStatement[] = [];
  let restored = 0;
  let changed = 0;
  for (const entry of undo.entries) {
    const current = rules.has(entry.account_id) ? (rules.get(entry.account_id) ?? null) : undefined;
    const stillSet =
      undo.purpose.kind === "business"
        ? current === undo.purpose.business_id
        : undo.purpose.kind === "personal"
          ? current === null
          : current === undefined;
    if (!stillSet || !accounts.has(entry.account_id)) {
      changed += 1;
      continue;
    }
    restored += 1;
    if (entry.rule_before === null) statements.push(move.clearRule(entry.account_id));
    else statements.push(move.setRule(entry.account_id, entry.rule_before.business_id));
    for (const l of entry.business_lines_removed) {
      statements.push(move.setBusinessLine(l.business_id, entry.account_id, l.line_key));
    }
    if (entry.account_line_removed !== null) {
      statements.push(
        move.setAccountLine(entry.account_id, entry.account_line_removed.tax_line_id),
      );
    }
  }
  if (statements.length > 0) await repos.batch(statements);
  return { restored, changed_since: changed };
}

// ---------------------------------------------------------------------------
// Starter set for a business
// ---------------------------------------------------------------------------

export interface StarterTaxCategory {
  line_key: string;
  line: string;
  label: string;
  /** The open category of this business already on the line, if any. */
  already: { account_id: number; name: string; path: string } | null;
}

async function alreadyOnLines(
  repos: Repositories,
  businessId: number,
): Promise<Map<string, { account_id: number; name: string; path: string }>> {
  const lookup = await loadExpenseTaxLineLookup(repos, businessId);
  const out = new Map<string, { account_id: number; name: string; path: string }>();
  if (lookup === null) return out;
  const root = await repos.ledger.getSystemAccount("root_expense");
  const prefix = root === null ? "" : `${root.name}:`;
  for (const row of await listCategoryBusiness(repos)) {
    if (row.archived || row.effective !== businessId || row.account_id === root?.id) continue;
    const key = lookup.line(row.account_id)?.key;
    if (key !== undefined && !out.has(key)) {
      out.set(key, {
        account_id: row.account_id,
        name: row.name,
        path: row.path.startsWith(prefix) ? row.path.slice(prefix.length) : row.path,
      });
    }
  }
  return out;
}

async function starterContext(repos: Repositories, businessId: number) {
  const business = await getBusiness(repos, businessId);
  if (!business) throw new ValidationError(`Business ${businessId} does not exist.`);
  if (!business.tax_treatment) {
    throw new ValidationError(`${business.name} has no tax treatment set.`);
  }
  return { business, treatment: business.tax_treatment };
}

/** The form's expense lines for the year, each with the category already on it (if any). */
export async function listStarterTaxCategories(
  repos: Repositories,
  businessId: number,
  year: number,
): Promise<StarterTaxCategory[]> {
  const { treatment } = await starterContext(repos, businessId);
  const already = await alreadyOnLines(repos, businessId);
  return businessTaxLineOptions(treatment, year)
    .filter((o) => o.kind === "expense")
    .map((o) => ({
      line_key: o.key,
      line: o.line,
      label: o.label,
      already: already.get(o.key) ?? null,
    }));
}

export interface CreateTaxCategoriesResult {
  created: { account_id: number; name: string; line_key: string }[];
  skipped: {
    line_key: string;
    label: string;
    existing_account_id: number;
    existing_name: string;
  }[];
}

/**
 * One top-level category per chosen line, named after the line label and set to the business with
 * that line, in one atomic write. Lines that already have a category are skipped and reported; a
 * name already used becomes `Label (Business name)`, then `Label (Business name) 2` and so on.
 */
export async function createTaxCategories(
  repos: Repositories,
  businessId: number,
  lineKeys: readonly string[],
): Promise<CreateTaxCategoriesResult> {
  const { business, treatment } = await starterContext(repos, businessId);
  const keys = [...new Set(lineKeys)];
  for (const key of keys) {
    const def = findTaxLineDef(treatment, key);
    if (def === null) {
      throw new ValidationError(`Line ${key} is not on ${taxFormLabel(treatment)}.`);
    }
    if (def.kind !== "expense") {
      throw new ValidationError(`"${def.label}" is not an expense line.`);
    }
  }
  const already = await alreadyOnLines(repos, businessId);
  const [accounts, rootId] = await Promise.all([repos.ledger.listAccounts(), expenseRootId(repos)]);
  const used = openSiblingNames(accounts, rootId, null);
  const created: CreateTaxCategoriesResult["created"] = [];
  const skipped: CreateTaxCategoriesResult["skipped"] = [];
  const statements: BatchStatement[] = [];
  const insertIndexes: number[] = [];
  for (const key of keys) {
    const def = findTaxLineDef(treatment, key);
    if (def === null) continue;
    const existing = already.get(key);
    if (existing !== undefined) {
      skipped.push({
        line_key: key,
        label: def.label,
        existing_account_id: existing.account_id,
        existing_name: existing.name,
      });
      continue;
    }
    let name = def.label;
    if (used.has(name.toLowerCase())) {
      name = `${def.label} (${business.name})`;
      for (let n = 2; used.has(name.toLowerCase()); n += 1) {
        name = `${def.label} (${business.name}) ${n}`;
      }
    }
    used.add(name.toLowerCase());
    insertIndexes.push(statements.length);
    statements.push(
      repos.categoryMove.insertCategory(name),
      repos.categoryMove.setRule("new", businessId),
      repos.categoryMove.setBusinessLine(businessId, "new", key),
    );
    created.push({ account_id: 0, name, line_key: key });
  }
  if (statements.length > 0) {
    const results = await repos.batch(statements);
    insertIndexes.forEach((at, i) => {
      created[i].account_id = results[at].lastInsertId;
    });
  }
  return { created, skipped };
}
