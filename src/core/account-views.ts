/** Account-view logic (pure, no SQL): presets, validation, matching, resolution, report scope. */
import {
  ACCOUNT_VIEW_PRESETS,
  EMPTY_ACCOUNT_VIEW_CRITERIA,
  type AccountViewCriteria,
  type AccountViewRow,
  type AccountViewTotals,
  type AccountViewPreset,
  type AccountViewPresetId,
  type AccountViewSort,
  type ReportAccountScope,
  type ResolvedAccountView,
} from "./account-view-types";
import type { AccountSubtype, AccountType, LedgerAccount } from "./entities";
import { ValidationError } from "./errors";
import { naturalBalance, type AccountTreeNode } from "./ledger";

const ACCOUNT_TYPES: readonly AccountType[] = ["ASSET", "LIABILITY", "INCOME", "EXPENSE", "EQUITY"];
const SUBTYPES: readonly string[] = ["bank", "cash", "savings", "credit_card", "loan", "none"];
const SORT_KEYS: readonly string[] = ["tree", "name", "balance", "type"];
const CRITERIA_FIELDS = [
  "types",
  "subtypes",
  "search",
  "accountIds",
  "hideZero",
  "includeArchived",
] as const;
const MAX_SEARCH_LENGTH = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function presetById(id: AccountViewPresetId): AccountViewPreset {
  const found = ACCOUNT_VIEW_PRESETS.find((p) => p.id === id);
  if (!found) throw new ValidationError(`Unknown account view preset: ${String(id)}.`);
  return found;
}

function stringEnumArray<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly string[],
): T[] {
  if (!Array.isArray(value)) throw new ValidationError(`${field} must be an array.`);
  for (const item of value) {
    if (typeof item !== "string" || !allowed.includes(item)) {
      throw new ValidationError(`${field} contains an invalid value.`);
    }
  }
  return [...new Set(value as T[])].sort();
}

/** Strict validation of untrusted input (e.g. parsed JSON); returns a normalized copy (search trimmed, ids deduped and sorted). Throws ValidationError naming the bad field. */
export function validateAccountViewCriteria(value: unknown): AccountViewCriteria {
  if (!isPlainObject(value)) throw new ValidationError("criteria must be an object.");
  for (const field of CRITERIA_FIELDS) {
    if (!(field in value)) throw new ValidationError(`criteria.${field} is missing.`);
  }
  for (const key of Object.keys(value)) {
    if (!(CRITERIA_FIELDS as readonly string[]).includes(key)) {
      throw new ValidationError(`criteria.${key} is not a known field.`);
    }
  }
  const types = stringEnumArray<AccountType>(value.types, "criteria.types", ACCOUNT_TYPES);
  const subtypes = stringEnumArray<AccountSubtype | "none">(
    value.subtypes,
    "criteria.subtypes",
    SUBTYPES,
  );
  if (typeof value.search !== "string")
    throw new ValidationError("criteria.search must be a string.");
  const search = value.search.trim();
  if (search.length > MAX_SEARCH_LENGTH) {
    throw new ValidationError(`criteria.search must be at most ${MAX_SEARCH_LENGTH} characters.`);
  }
  if (!Array.isArray(value.accountIds)) {
    throw new ValidationError("criteria.accountIds must be an array.");
  }
  for (const id of value.accountIds) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new ValidationError("criteria.accountIds must contain positive integers.");
    }
  }
  const accountIds = [...new Set(value.accountIds as number[])].sort((a, b) => a - b);
  if (typeof value.hideZero !== "boolean") {
    throw new ValidationError("criteria.hideZero must be a boolean.");
  }
  if (typeof value.includeArchived !== "boolean") {
    throw new ValidationError("criteria.includeArchived must be a boolean.");
  }
  return {
    types,
    subtypes,
    search,
    accountIds,
    hideZero: value.hideZero,
    includeArchived: value.includeArchived,
  };
}

export function validateAccountViewSort(value: unknown): AccountViewSort {
  if (!isPlainObject(value)) throw new ValidationError("sort must be an object.");
  if (typeof value.key !== "string" || !SORT_KEYS.includes(value.key)) {
    throw new ValidationError("sort.key must be one of tree, name, balance, type.");
  }
  if (value.direction !== "asc" && value.direction !== "desc") {
    throw new ValidationError("sort.direction must be asc or desc.");
  }
  return { key: value.key as AccountViewSort["key"], direction: value.direction };
}

function pathMap(accounts: LedgerAccount[]): Map<number, string> {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const paths = new Map<number, string>();
  for (const account of accounts) {
    const names: string[] = [];
    const seen = new Set<number>();
    let cur: LedgerAccount | undefined = account;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      names.push(cur.name);
      cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
    }
    paths.set(account.id, names.reverse().join(":"));
  }
  return paths;
}

/** Ids of accounts matching criteria (AND across non-empty dimensions). rolledNaturalById is required only when hideZero is true. */
export function matchAccountView(
  criteria: AccountViewCriteria,
  accounts: LedgerAccount[],
  rolledNaturalById?: Map<number, number>,
): number[] {
  if (criteria.hideZero && !rolledNaturalById) {
    throw new ValidationError("hideZero requires rolled-up balances.");
  }
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const paths = pathMap(accounts);
  const needle = criteria.search.trim().toLowerCase();
  const picked = new Set(criteria.accountIds);
  const inPicked = (account: LedgerAccount): boolean => {
    const seen = new Set<number>();
    let cur: LedgerAccount | undefined = account;
    while (cur && !seen.has(cur.id)) {
      if (picked.has(cur.id)) return true;
      seen.add(cur.id);
      cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
    }
    return false;
  };
  const result: number[] = [];
  for (const account of accounts) {
    if (criteria.types.length > 0 && !criteria.types.includes(account.type)) continue;
    if (criteria.subtypes.length > 0 && !criteria.subtypes.includes(account.subtype ?? "none")) {
      continue;
    }
    if (needle && !(paths.get(account.id) ?? "").toLowerCase().includes(needle)) continue;
    if (picked.size > 0 && !inPicked(account)) continue;
    if (account.archived && !criteria.includeArchived) continue;
    if (criteria.hideZero && (rolledNaturalById?.get(account.id) ?? 0) === 0) continue;
    result.push(account.id);
  }
  return result;
}

const TYPE_ORDER: readonly AccountType[] = ["ASSET", "LIABILITY", "INCOME", "EXPENSE", "EQUITY"];

/** tree = getAccountTree(..., { includeArchived: true }) output. */
export function resolveAccountView(
  tree: AccountTreeNode[],
  criteria: AccountViewCriteria,
  sort: AccountViewSort,
): ResolvedAccountView {
  const flat: Array<{ node: AccountTreeNode; depth: number }> = [];
  const walk = (nodes: AccountTreeNode[], depth: number) => {
    for (const node of nodes) {
      flat.push({ node, depth });
      walk(node.children, depth + 1);
    }
  };
  walk(tree, 0);
  const accounts = flat.map((f) => f.node.account);
  const paths = pathMap(accounts);
  const rolled = new Map(
    flat.map((f) => [
      f.node.account.id,
      naturalBalance(f.node.account.type, f.node.rolled_up_balance_cents),
    ]),
  );
  const matchedIds = matchAccountView(criteria, accounts, rolled);
  const matchedSet = new Set(matchedIds);
  const toRow = (node: AccountTreeNode, depth: number): AccountViewRow => ({
    account: node.account,
    path: paths.get(node.account.id) ?? node.account.name,
    depth,
    own_balance_cents: naturalBalance(node.account.type, node.own_balance_cents),
    rolled_up_balance_cents: rolled.get(node.account.id) ?? 0,
    matched: matchedSet.has(node.account.id),
  });

  let rows: AccountViewRow[];
  if (sort.key === "tree") {
    rows = [];
    const visit = (nodes: AccountTreeNode[], depth: number): boolean => {
      let any = false;
      for (const node of nodes) {
        const at = rows.length;
        rows.push(toRow(node, depth));
        const childAny = visit(node.children, depth + 1);
        if (matchedSet.has(node.account.id) || childAny) any = true;
        else rows.splice(at, 1);
      }
      return any;
    };
    visit(tree, 0);
  } else {
    rows = flat.filter((f) => matchedSet.has(f.node.account.id)).map((f) => toRow(f.node, 0));
    const dir = sort.direction === "desc" ? -1 : 1;
    const byPath = (a: AccountViewRow, b: AccountViewRow) => a.path.localeCompare(b.path);
    rows.sort((a, b) => {
      let primary: number;
      if (sort.key === "balance") {
        primary = a.rolled_up_balance_cents - b.rolled_up_balance_cents;
      } else if (sort.key === "type") {
        primary = TYPE_ORDER.indexOf(a.account.type) - TYPE_ORDER.indexOf(b.account.type);
      } else {
        primary = byPath(a, b);
      }
      return primary !== 0 ? primary * dir : byPath(a, b);
    });
  }

  const matchedRows = rows.filter((r) => r.matched);
  const byType = TYPE_ORDER.flatMap((type) => {
    const of = matchedRows.filter((r) => r.account.type === type);
    return of.length === 0
      ? []
      : [{ type, total_cents: of.reduce((n, r) => n + r.own_balance_cents, 0), count: of.length }];
  });
  const totalOf = (type: AccountType) => byType.find((t) => t.type === type)?.total_cents ?? 0;
  const onlyAL =
    matchedRows.length > 0 &&
    matchedRows.every((r) => r.account.type === "ASSET" || r.account.type === "LIABILITY");
  const totals: AccountViewTotals = {
    byType,
    net_cents: onlyAL ? totalOf("ASSET") - totalOf("LIABILITY") : null,
  };
  return { rows, matchedIds: matchedRows.map((r) => r.account.id), totals };
}

function isEmptyCriteria(c: AccountViewCriteria): boolean {
  const e = EMPTY_ACCOUNT_VIEW_CRITERIA;
  return (
    c.types.length === 0 &&
    c.subtypes.length === 0 &&
    c.search.trim() === e.search &&
    c.accountIds.length === 0 &&
    c.hideZero === e.hideZero &&
    c.includeArchived === e.includeArchived
  );
}

/** Role split of matchAccountView(criteria with hideZero ignored and includeArchived treated as true): ASSET/LIABILITY → accountIds, EXPENSE → categoryIds (uncategorized id removed and mapped to includeUncategorized). */
export function reportScopeForView(
  criteria: AccountViewCriteria,
  accounts: LedgerAccount[],
  uncategorizedAccountId: number | null,
): ReportAccountScope {
  if (isEmptyCriteria(criteria)) return { includeUncategorized: false, scoped: false };
  const ids = matchAccountView({ ...criteria, hideZero: false, includeArchived: true }, accounts);
  if (ids.length === 0) return { accountIds: [], includeUncategorized: false, scoped: true };
  const typeById = new Map(accounts.map((a) => [a.id, a.type]));
  const accountIds = ids.filter((id) => {
    const t = typeById.get(id);
    return t === "ASSET" || t === "LIABILITY";
  });
  const expenseIds = ids.filter((id) => typeById.get(id) === "EXPENSE");
  const includeUncategorized =
    uncategorizedAccountId !== null && expenseIds.includes(uncategorizedAccountId);
  const categoryIds = expenseIds.filter((id) => id !== uncategorizedAccountId);
  const scope: ReportAccountScope = {
    includeUncategorized,
    scoped: accountIds.length > 0 || expenseIds.length > 0,
  };
  if (accountIds.length > 0) scope.accountIds = accountIds;
  if (expenseIds.length > 0) scope.categoryIds = categoryIds;
  return scope;
}
