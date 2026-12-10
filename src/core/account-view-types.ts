/**
 * Account-view types and constants: saved/preset filters over the account tree.
 * No SQL, no logic beyond frozen constants.
 */
import type { AccountSubtype, AccountType, LedgerAccount } from "./entities";

/** `balance` = rolled-up total column; `own` = own balance; `reconciled` needs resolveAccountView opts.reconciledCents. */
export type AccountViewSortKey =
  "tree" | "name" | "type" | "subtype" | "last4" | "own" | "balance" | "reconciled";
export interface AccountViewSort {
  key: AccountViewSortKey;
  direction: "asc" | "desc";
}
export const DEFAULT_ACCOUNT_VIEW_SORT: AccountViewSort = Object.freeze({
  key: "tree",
  direction: "asc",
});

export interface AccountViewCriteria {
  /** [] = any type. */
  types: AccountType[];
  /** [] = any subtype; "none" matches accounts whose subtype is null. */
  subtypes: Array<AccountSubtype | "none">;
  /** "" = no search; otherwise trimmed, case-insensitive substring match on the full path ("Assets:Bank:Chase"). Max 200 chars. */
  search: string;
  /** [] = no hand-pick restriction; otherwise only these accounts and all their descendants. */
  accountIds: number[];
  /** Default false. Hides accounts whose rolled-up natural balance as of the page date is 0. */
  hideZero: boolean;
  /** Default false. Archived accounts are excluded unless true. */
  includeArchived: boolean;
}

function freezeCriteria(criteria: AccountViewCriteria): AccountViewCriteria {
  return Object.freeze({
    ...criteria,
    types: Object.freeze([...criteria.types]) as AccountType[],
    subtypes: Object.freeze([...criteria.subtypes]) as Array<AccountSubtype | "none">,
    accountIds: Object.freeze([...criteria.accountIds]) as number[],
  });
}

export const EMPTY_ACCOUNT_VIEW_CRITERIA: AccountViewCriteria = freezeCriteria({
  types: [],
  subtypes: [],
  search: "",
  accountIds: [],
  hideZero: false,
  includeArchived: false,
});

export type AccountViewPresetId =
  "all" | "bank-cash" | "credit-cards" | "loans" | "income" | "expenses";
export interface AccountViewPreset {
  id: AccountViewPresetId;
  name: string;
  criteria: AccountViewCriteria;
}

function preset(
  id: AccountViewPresetId,
  name: string,
  overrides: Partial<AccountViewCriteria>,
): AccountViewPreset {
  return Object.freeze({
    id,
    name,
    criteria: freezeCriteria({ ...EMPTY_ACCOUNT_VIEW_CRITERIA, ...overrides }),
  });
}

/** In this order, names exactly: "All accounts", "Bank & cash", "Credit cards", "Loans", "Income", "Expenses".
 *  Criteria: all = EMPTY; bank-cash = types [ASSET], subtypes [bank,cash,savings];
 *  credit-cards = [LIABILITY]/[credit_card]; loans = [LIABILITY]/[loan]; income = [INCOME]; expenses = [EXPENSE];
 *  all other fields as EMPTY. */
export const ACCOUNT_VIEW_PRESETS: readonly AccountViewPreset[] = Object.freeze([
  preset("all", "All accounts", {}),
  preset("bank-cash", "Bank & cash", {
    types: ["ASSET"],
    subtypes: ["bank", "cash", "savings"],
  }),
  preset("credit-cards", "Credit cards", { types: ["LIABILITY"], subtypes: ["credit_card"] }),
  preset("loans", "Loans", { types: ["LIABILITY"], subtypes: ["loan"] }),
  preset("income", "Income", { types: ["INCOME"] }),
  preset("expenses", "Expenses", { types: ["EXPENSE"] }),
]);

export type AccountViewRef =
  { kind: "preset"; id: AccountViewPresetId } | { kind: "saved"; id: number };

export interface SavedAccountView {
  id: number;
  name: string;
  criteria: AccountViewCriteria;
  sort: AccountViewSort;
  created_at: string;
  updated_at: string;
}
export interface AccountViewInput {
  name: string;
  criteria: AccountViewCriteria;
  sort: AccountViewSort;
}

export interface AccountViewState {
  ref: AccountViewRef;
  sort: AccountViewSort;
  /**
   * Last sort chosen in each view, keyed by `accountViewRefKey(ref)`. Omitted when none
   * is stored; switching to a view without an entry uses the view definition's sort.
   */
  viewSorts?: Readonly<Record<string, AccountViewSort>>;
}

/** Stable key for a view ref: `preset:<id>` or `saved:<id>`. */
export function accountViewRefKey(ref: AccountViewRef): string {
  return `${ref.kind}:${ref.id}`;
}
export const DEFAULT_ACCOUNT_VIEW_STATE: AccountViewState = Object.freeze({
  ref: Object.freeze({ kind: "preset", id: "all" }) as AccountViewRef,
  sort: DEFAULT_ACCOUNT_VIEW_SORT,
});

export interface AccountViewsRepo {
  /** Saved views ordered by name (case-insensitive), then id. */
  list(): Promise<SavedAccountView[]>;
  get(id: number): Promise<SavedAccountView | null>;
  /** ValidationError: name blank after trim, > 80 chars, equal (case-insensitive) to a preset name or an existing view; invalid criteria/sort. Name is stored trimmed. */
  create(input: AccountViewInput): Promise<SavedAccountView>;
  /** Same validation (a view may keep its own name); returns null when id is unknown. Sets updated_at. */
  update(id: number, input: AccountViewInput): Promise<SavedAccountView | null>;
  /** true when a row was deleted. */
  delete(id: number): Promise<boolean>;
  /** Stored accounts_page state; DEFAULT_ACCOUNT_VIEW_STATE when none, unparsable, or the referenced saved view no longer exists. */
  getState(): Promise<AccountViewState>;
  /** Upsert accounts_page state; ValidationError for an invalid ref or sort. */
  setState(state: AccountViewState): Promise<void>;
}

/** One displayed row. Balances are NATURAL-sign integer cents (naturalBalance). */
export interface AccountViewRow {
  account: LedgerAccount;
  /** Full path, names joined by ":" from the root. */
  path: string;
  /** Tree depth (0 for roots) in tree mode; always 0 in flat mode. */
  depth: number;
  own_balance_cents: number;
  rolled_up_balance_cents: number;
  /** false = ancestor shown only for context in tree mode; never counted in totals. */
  matched: boolean;
}
export interface AccountViewTypeTotal {
  type: AccountType;
  total_cents: number;
  count: number;
}
export interface AccountViewTotals {
  /** Only types with ≥ 1 matched row, in order ASSET, LIABILITY, INCOME, EXPENSE, EQUITY; total = Σ natural own balance of matched rows. */
  byType: AccountViewTypeTotal[];
  /** ASSET total − LIABILITY total when every matched row is ASSET or LIABILITY and ≥ 1 matched; otherwise null. */
  net_cents: number | null;
}
export interface ResolvedAccountView {
  rows: AccountViewRow[];
  matchedIds: number[];
  totals: AccountViewTotals;
}

/** Report filter scope derived from a view. undefined = no restriction; [] = matches nothing. */
export interface ReportAccountScope {
  accountIds?: number[];
  categoryIds?: number[];
  /** Meaningful only when categoryIds is defined: also include Uncategorized (category_id IS NULL). Default false. */
  includeUncategorized: boolean;
  /** false when the view restricts neither role (e.g. "All accounts", or an Income-only view). */
  scoped: boolean;
}
