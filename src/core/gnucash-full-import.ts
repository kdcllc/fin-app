/**
 * Full GnuCash book import (goal gnucash-full-import): `planFullGnucashImport`
 * builds a complete, reviewable plan of the whole book against the current
 * ledger; `commitFullGnucashImport` applies it in one atomic batch.
 * All SQL lives in `repositories/ledger.ts`.
 */
import { loadMergeRedirects, mergeRedirectReason } from "./category-move";
import { isStorableDigitCheckNumber } from "./check-number";
import type {
  AccountSubtype,
  AccountSystemRole,
  AccountType,
  LedgerAccount,
  Payment,
  ReconcileState,
} from "./entities";
import { ValidationError } from "./errors";
import { suggestAccountMappings, suggestCategoryMappings } from "./gnucash-mapping";
import type { MappingSuggestion } from "./gnucash-mapping";
import type {
  GnucashAccount,
  GnucashAccountType,
  GnucashBook,
  GnucashBookAccount,
  GnucashBookTransaction,
  GnucashSkippedItem,
} from "./gnucash-types";
import type { Repositories } from "./index";
import { bookCurrencyOf } from "./import-detect";
import { normalizePayeeLabel } from "./payee-normalization";
import type {
  GnucashBookImportInput,
  GnucashBookImportResult,
  TransactionRefRow,
} from "./repositories/ledger";

export interface FullImportOptions {
  /** Overlap date window in days; absent = 3. */
  dateWindowDays?: number;
  /** GnuCash guid -> fin-app account id or "create"; absent key = keep the suggested match if any, else create. */
  accountMatches?: Record<string, number | "create">;
  /** Test-only atomicity hook; absent = no injected failure. */
  fail_after_statement_count?: number;
}

export interface FullImportAccountPlan {
  guid: string;
  full_path: string;
  gnucash_type: string;
  action: "create" | "reuse" | "match" | "map" | "skip";
  ledger_type: AccountType | null;
  subtype: string | null;
  ledger_account_id: number | null;
  /**
   * The account new splits and new subcategories post to when it differs from
   * `ledger_account_id`: the merge target of a closed, merged category. The GUID link is still
   * written to `ledger_account_id`.
   */
  posting_account_id?: number | null;
  parent_guid: string | null;
  reparented: boolean;
  archived: boolean;
  placeholder: boolean;
  reason: string | null;
  /** For `create`: the parent's GnuCash full path, or the fin-app root account name; else `""`. */
  parent_label: string;
  match: {
    account_id: number;
    account_name: string;
    source: "suggested" | "chosen";
    reason: string;
  } | null;
  match_candidates: {
    account_id: number;
    name: string;
    archived: boolean;
    last4: string | null;
  }[];
}

export interface FullImportPayeePlan {
  name: string;
  action: "reuse" | "create";
  payee_id: number | null;
}

export interface FullImportTxnPlan {
  txn_guid: string;
  date: string;
  payee_name: string | null;
  memo: string | null;
  /** All-digit `num` (1-20 digits) of a transaction with a bank or savings split; else null. */
  check_number?: string | null;
  splits: {
    account_guid: string;
    amount_cents: number;
    memo: string | null;
    reconcile_state: ReconcileState;
  }[];
}

export interface FullImportOverlap {
  txn: FullImportTxnPlan;
  existing_transaction_id: number;
  existing_source: "manual" | "xlsx";
  existing_date: string;
  amount_cents: number;
  funding_account_id: number;
}

export interface FullImportNotImported {
  kind: "account" | GnucashSkippedItem["kind"];
  guid: string | null;
  label: string;
  reason: string;
}

export interface FullImportAlreadyImported {
  txn_guid: string;
  transaction_id: number;
  via: "external_ref" | "link";
}

export interface FullImportPlan {
  book_format: GnucashBook["format"];
  accounts: FullImportAccountPlan[];
  payees: FullImportPayeePlan[];
  new: FullImportTxnPlan[];
  already_imported: FullImportAlreadyImported[];
  overlaps: FullImportOverlap[];
  not_imported: FullImportNotImported[];
}

export interface FullImportDecisions {
  /** Keyed by GnuCash txn guid; a missing key means "link". */
  overlapActions: Record<string, "link" | "import">;
}

export type FullImportResult = GnucashBookImportResult;

/** What a commit with the given decisions will write. */
export interface FullImportSummary {
  transactions_to_insert: number;
  payees_to_create: string[];
  accounts_to_create: number;
  accounts_to_match: number;
  overlaps_to_link: number;
  overlaps_to_import: number;
  nothing_to_write: boolean;
}

/** Raised when the book changed between preview and commit. */
export class FullImportConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FullImportConflictError";
  }
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

const DEFAULT_DATE_WINDOW_DAYS = 3;

/** Stock and mutual-fund accounts are never part of the ledger import; transactions touching them stay listed as not imported. */
const INVESTMENT_ACCOUNT_TYPES: ReadonlySet<string> = new Set(["STOCK", "MUTUAL"]);
/** Core text only: the Investments module is not imported here. */
const INVESTMENT_SKIP_REASON =
  "investment account — import it from the Import page with Investments (needs the Investments module)";

/** Core text only: the Investments module is not imported here. */
const BROKERAGE_CASH_SKIP_REASON =
  "brokerage cash — import it from the Import page with Investments so all of the brokerage's cash lands in one account";

/** Account types whose splits are brokerage cash (the cash child or the brokerage parent itself). */
const CASH_TYPES: ReadonlySet<string> = new Set(["BANK", "CASH", "ASSET"]);

/**
 * Brokerage parent guids: the parent of every STOCK or MUTUAL account, when that parent is not a
 * top-level category of the book.
 */
export function brokerageParents(book: GnucashBook): Set<string> {
  const accounts = new Map(book.accounts.map((account) => [account.guid, account]));
  const parents = new Set<string>();
  for (const account of book.accounts) {
    if (!isInvestmentAccount(account) || account.parent_guid === null) continue;
    const parent = accounts.get(account.parent_guid);
    // A top-level category such as "Assets" is not a brokerage: its other children are the
    // user's ordinary accounts, not brokerage cash.
    if (
      parent !== undefined &&
      parent.account_type !== "ROOT" &&
      parent.parent_guid !== null &&
      parent.parent_guid !== book.root_guid
    ) {
      parents.add(parent.guid);
    }
  }
  return parents;
}

/** The brokerage parent an account's cash belongs to, or null (not a brokerage cash account). */
export function cashParentOf(
  account: GnucashBookAccount | undefined,
  parents: ReadonlySet<string>,
): string | null {
  if (account === undefined || !CASH_TYPES.has(account.account_type)) return null;
  if (parents.has(account.guid)) return account.guid;
  return account.parent_guid !== null && parents.has(account.parent_guid)
    ? account.parent_guid
    : null;
}

/**
 * Transactions with no stock or fund split that move the cash of a brokerage (its parent account
 * or a cash child): txn guid to the brokerage parent guid. The investments review stages these
 * as cash lines; the full import skips them, so every such transaction is handled once.
 */
export function brokerageCashTransactions(book: GnucashBook): Map<string, string> {
  const accounts = new Map(book.accounts.map((account) => [account.guid, account]));
  const parents = brokerageParents(book);
  const found = new Map<string, string>();
  if (parents.size === 0) return found;
  for (const txn of book.transactions) {
    if (txn.splits.some((split) => isInvestmentAccount(accounts.get(split.account_guid)))) continue;
    const owners = new Set<string>();
    for (const split of txn.splits) {
      const owner = cashParentOf(accounts.get(split.account_guid), parents);
      if (owner !== null) owners.add(owner);
    }
    if (owners.size > 0) found.set(txn.txn_guid, [...owners].sort()[0]);
  }
  return found;
}

function isInvestmentAccount(account: GnucashBookAccount | undefined): boolean {
  return account !== undefined && INVESTMENT_ACCOUNT_TYPES.has(account.account_type);
}

/** GnuCash account type -> ledger type/subtype (R1). */
const LEDGER_TYPE_MAP: Record<string, { type: AccountType; subtype: AccountSubtype | null }> = {
  BANK: { type: "ASSET", subtype: "bank" },
  CASH: { type: "ASSET", subtype: "cash" },
  ASSET: { type: "ASSET", subtype: null },
  RECEIVABLE: { type: "ASSET", subtype: null },
  CREDIT: { type: "LIABILITY", subtype: "credit_card" },
  LIABILITY: { type: "LIABILITY", subtype: null },
  PAYABLE: { type: "LIABILITY", subtype: null },
  INCOME: { type: "INCOME", subtype: null },
  EXPENSE: { type: "EXPENSE", subtype: null },
  EQUITY: { type: "EQUITY", subtype: null },
};

const ROOT_ROLE: Record<AccountType, AccountSystemRole> = {
  ASSET: "root_asset",
  LIABILITY: "root_liability",
  INCOME: "root_income",
  EXPENSE: "root_expense",
  EQUITY: "root_equity",
};

/** GnuCash types the account-matching step (R3c) applies to. */
const MATCHABLE_ACCOUNT_TYPES = new Set(["BANK", "CASH", "CREDIT", "LIABILITY"]);

const RECONCILE_MAP: Record<string, ReconcileState> = { n: "n", c: "c", y: "y", f: "y", v: "n" };

const GNUCASH_ACCOUNT_TYPES: ReadonlySet<string> = new Set([
  "BANK",
  "CASH",
  "CREDIT",
  "LIABILITY",
  "INCOME",
  "EXPENSE",
  "EQUITY",
  "ROOT",
]);

function isGnucashAccountType(value: string): value is GnucashAccountType {
  return GNUCASH_ACCOUNT_TYPES.has(value);
}

/** Narrow a whole-book account to the legacy mapping shape; `null` for types it cannot represent. */
function toGnucashAccount(account: GnucashBookAccount): GnucashAccount | null {
  if (!isGnucashAccountType(account.account_type)) return null;
  return {
    guid: account.guid,
    name: account.name,
    account_type: account.account_type,
    parent_guid: account.parent_guid,
    placeholder: account.placeholder,
    commodity_mnemonic: account.commodity_mnemonic,
    commodity_fraction: account.commodity_fraction,
    full_path: account.full_path,
  };
}

function payeeKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function isRealIsoDate(date: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function addCalendarDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function calendarDaysApart(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.abs(Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000));
}

/** Transaction memo: description plus ` (#<num>)` when a number exists; empty -> null. */
function transactionMemo(description: string, num: string): string | null {
  const memo =
    num === "" ? description : description === "" ? `(#${num})` : `${description} (#${num})`;
  return memo === "" ? null : memo;
}

function splitMemo(action: string, memo: string): string | null {
  const composed = action === "" ? memo : `${action}: ${memo}`;
  return composed === "" ? null : composed;
}

function newAccountPlan(account: GnucashBookAccount): FullImportAccountPlan {
  return {
    guid: account.guid,
    full_path: account.full_path,
    gnucash_type: account.account_type,
    action: "create",
    ledger_type: null,
    subtype: null,
    ledger_account_id: null,
    parent_guid: null,
    reparented: false,
    archived: account.hidden,
    placeholder: account.placeholder,
    reason: null,
    parent_label: "",
    match: null,
    match_candidates: [],
  };
}

function applyLedgerAccount(plan: FullImportAccountPlan, account: LedgerAccount): void {
  plan.ledger_type = account.type;
  plan.subtype = account.subtype;
  plan.ledger_account_id = account.id;
  plan.archived = account.archived;
  plan.placeholder = account.placeholder;
}

/**
 * Build the whole import plan for `book` against the current ledger. Pure with
 * respect to the ledger: nothing is written.
 * @throws FullImportConflictError when two ledger accounts hold the same GnuCash guid
 * @throws ValidationError for an invalid `accountMatches` choice
 */
export async function planFullGnucashImport(
  repos: Repositories,
  book: GnucashBook,
  options: FullImportOptions = {},
): Promise<FullImportPlan> {
  const windowDays = options.dateWindowDays ?? DEFAULT_DATE_WINDOW_DAYS;
  if (!Number.isInteger(windowDays) || windowDays < 0) {
    throw new ValidationError("dateWindowDays must be a non-negative integer.");
  }

  const ledgerAccounts = await repos.ledger.listAccounts();
  const rootGuids = new Set<string>([book.root_guid]);
  for (const account of book.accounts) {
    if (account.account_type === "ROOT") rootGuids.add(account.guid);
  }
  const bookAccounts = book.accounts.filter((account) => !rootGuids.has(account.guid));
  const bookGuids = new Set(bookAccounts.map((account) => account.guid));

  // --- R3 conflicts -------------------------------------------------------
  const holdersByGuid = new Map<string, LedgerAccount[]>();
  for (const account of ledgerAccounts) {
    if (account.gnucash_guid === null || !bookGuids.has(account.gnucash_guid)) continue;
    const holders = holdersByGuid.get(account.gnucash_guid) ?? [];
    holders.push(account);
    holdersByGuid.set(account.gnucash_guid, holders);
  }
  for (const [guid, holders] of holdersByGuid) {
    if (holders.length > 1) {
      throw new FullImportConflictError(
        `GnuCash account ${guid} is held by ${holders.length} ledger accounts (ids ${holders
          .map((holder) => holder.id)
          .join(", ")}).`,
      );
    }
  }

  const systemByRole = new Map<AccountSystemRole, LedgerAccount>();
  for (const account of ledgerAccounts) {
    if (account.system_role !== null) systemByRole.set(account.system_role, account);
  }
  function systemAccount(role: AccountSystemRole): LedgerAccount {
    const account = systemByRole.get(role);
    if (account === undefined) throw new ValidationError(`The ${role} system account is missing.`);
    return account;
  }

  // --- Accounts: skip / reuse / map ----------------------------------------
  const bookCurrency = bookCurrencyOf(bookAccounts);
  const brokerageCash = brokerageCashTransactions(book);
  const plans = new Map<string, FullImportAccountPlan>();
  const sourceByGuid = new Map(book.accounts.map((account) => [account.guid, account]));
  const matchEligible: GnucashBookAccount[] = [];

  for (const account of bookAccounts) {
    const plan = newAccountPlan(account);
    plans.set(account.guid, plan);
    if (INVESTMENT_ACCOUNT_TYPES.has(account.account_type)) {
      plan.action = "skip";
      plan.reason = INVESTMENT_SKIP_REASON;
      continue;
    }
    const mapped = LEDGER_TYPE_MAP[account.account_type];
    if (mapped === undefined) {
      plan.action = "skip";
      plan.reason = `unsupported account type ${account.account_type}`;
      continue;
    }
    if (account.commodity_namespace !== "CURRENCY" || account.commodity_mnemonic !== bookCurrency) {
      plan.action = "skip";
      plan.reason = `commodity ${account.commodity_namespace}:${account.commodity_mnemonic} not supported`;
      continue;
    }
    plan.ledger_type = mapped.type;
    plan.subtype = mapped.subtype;

    const holder = holdersByGuid.get(account.guid)?.[0];
    if (holder !== undefined) {
      plan.action = holder.system_role !== null ? "map" : "reuse";
      applyLedgerAccount(plan, holder);
      continue;
    }

    const isOpeningBalances =
      account.account_type === "EQUITY" && account.name.trim().toLowerCase() === "opening balances";
    if (isOpeningBalances) {
      plan.action = "map";
      const target = systemAccount("opening_balances");
      applyLedgerAccount(plan, target);
      plan.reason = `maps to fin-app ${target.name}`;
      continue;
    }
    if (account.placeholder && account.parent_guid !== null && rootGuids.has(account.parent_guid)) {
      plan.action = "map";
      const target = systemAccount(ROOT_ROLE[mapped.type]);
      applyLedgerAccount(plan, target);
      plan.reason = `maps to fin-app ${target.name}`;
      continue;
    }

    if (MATCHABLE_ACCOUNT_TYPES.has(account.account_type) || account.account_type === "EXPENSE") {
      matchEligible.push(account);
    }
  }

  // --- R3c account matching ---------------------------------------------------
  const candidatesByGuid = new Map<string, LedgerAccount[]>();
  for (const account of matchEligible) {
    const type = plans.get(account.guid)?.ledger_type;
    // Archived accounts are explicit choices only (never suggested), listed after live ones.
    const eligible = ledgerAccounts.filter(
      (ledgerAccount) =>
        ledgerAccount.system_role === null &&
        !ledgerAccount.placeholder &&
        ledgerAccount.gnucash_guid === null &&
        ledgerAccount.type === type,
    );
    const candidates = [
      ...eligible.filter((ledgerAccount) => !ledgerAccount.archived),
      ...eligible.filter((ledgerAccount) => ledgerAccount.archived),
    ];
    candidatesByGuid.set(account.guid, candidates);
    const plan = plans.get(account.guid);
    if (plan !== undefined) {
      plan.match_candidates = candidates.map((candidate) => ({
        account_id: candidate.id,
        name: candidate.name,
        archived: candidate.archived,
        last4: candidate.last4,
      }));
    }
  }

  const narrow = (accounts: GnucashBookAccount[]): GnucashAccount[] =>
    accounts.flatMap((account) => {
      const narrowed = toGnucashAccount(account);
      return narrowed === null ? [] : [narrowed];
    });
  const suggestions = [
    ...suggestAccountMappings(
      await repos.accounts.list(),
      narrow(matchEligible.filter((account) => MATCHABLE_ACCOUNT_TYPES.has(account.account_type))),
    ),
    ...suggestCategoryMappings(
      await repos.categories.list(),
      narrow(matchEligible.filter((account) => account.account_type === "EXPENSE")),
    ),
  ];
  const suggestionByGuid = new Map<string, MappingSuggestion>();
  for (const suggestion of suggestions) {
    const allowed = candidatesByGuid.get(suggestion.gnucashGuid) ?? [];
    if (
      !allowed.some((candidate) => candidate.id === suggestion.finEntityId && !candidate.archived)
    )
      continue;
    const current = suggestionByGuid.get(suggestion.gnucashGuid);
    if (current === undefined || suggestion.finEntityId < current.finEntityId) {
      suggestionByGuid.set(suggestion.gnucashGuid, suggestion);
    }
  }

  const ledgerById = new Map(ledgerAccounts.map((account) => [account.id, account]));
  const claimed = new Map<number, string>();
  const decided = new Set<string>();
  const matchRequests = options.accountMatches ?? {};
  function applyMatch(
    guid: string,
    accountId: number,
    source: "suggested" | "chosen",
    reason: string,
  ): void {
    const target = ledgerById.get(accountId);
    const plan = plans.get(guid);
    if (target === undefined || plan === undefined) return;
    claimed.set(accountId, guid);
    plan.action = "match";
    applyLedgerAccount(plan, target);
    plan.match = { account_id: target.id, account_name: target.name, source, reason };
  }

  // Explicit choices first.
  for (const account of matchEligible) {
    const choice = matchRequests[account.guid];
    if (choice === undefined) continue;
    decided.add(account.guid);
    if (choice === "create") continue;
    const candidates = candidatesByGuid.get(account.guid) ?? [];
    if (!candidates.some((candidate) => candidate.id === choice)) {
      throw new ValidationError(
        `Account match for GnuCash account ${account.guid} (${account.full_path}) names ${String(choice)}, which is not an available fin-app account.`,
      );
    }
    const other = claimed.get(choice);
    if (other !== undefined) {
      throw new ValidationError(
        `Fin-app account ${choice} is chosen for both GnuCash account ${other} and ${account.guid}.`,
      );
    }
    applyMatch(account.guid, choice, "chosen", "Chosen by you");
  }
  // Then suggestions, in full_path order; a claimed fin-app account is dropped (-> create).
  const byPath = [...matchEligible].sort(
    (a, b) => a.full_path.localeCompare(b.full_path) || a.guid.localeCompare(b.guid),
  );
  for (const account of byPath) {
    if (decided.has(account.guid)) continue;
    const suggestion = suggestionByGuid.get(account.guid);
    if (suggestion === undefined || claimed.has(suggestion.finEntityId)) continue;
    applyMatch(account.guid, suggestion.finEntityId, "suggested", suggestion.reason);
  }

  // --- Merged categories: a closed, merged category posts to its target -------------------
  const redirects = await loadMergeRedirects(repos);
  for (const plan of plans.values()) {
    if (
      (plan.action !== "reuse" && plan.action !== "match") ||
      plan.ledger_type !== "EXPENSE" ||
      plan.ledger_account_id === null
    ) {
      continue;
    }
    const target = redirects.get(plan.ledger_account_id);
    if (target === undefined) continue;
    plan.posting_account_id = target.id;
    plan.reason = mergeRedirectReason(target);
  }

  // --- R4 parents ---------------------------------------------------------------
  for (const account of bookAccounts) {
    const plan = plans.get(account.guid);
    if (plan === undefined || plan.action !== "create") continue;
    const seen = new Set<string>([account.guid]);
    let current = account.parent_guid;
    let chosen: string | null = null;
    while (current !== null && !rootGuids.has(current) && !seen.has(current)) {
      seen.add(current);
      const candidate = plans.get(current);
      if (
        candidate !== undefined &&
        candidate.action !== "skip" &&
        candidate.ledger_type === plan.ledger_type
      ) {
        chosen = current;
        break;
      }
      current = sourceByGuid.get(current)?.parent_guid ?? null;
    }
    plan.parent_guid = chosen;
    const chosenPlan = chosen === null ? undefined : plans.get(chosen);
    plan.parent_label =
      chosenPlan !== undefined
        ? chosenPlan.full_path
        : plan.ledger_type === null
          ? ""
          : (systemByRole.get(ROOT_ROLE[plan.ledger_type])?.name ?? "");
    plan.reparented =
      chosen === null
        ? account.parent_guid !== null && !rootGuids.has(account.parent_guid)
        : chosen !== account.parent_guid;
  }

  // --- Transactions -------------------------------------------------------------
  const allGuids = book.transactions.map((txn) => txn.txn_guid);
  const refRows = await repos.ledger.listTransactionsByExternalRef("gnucash", allGuids);
  const byRef = new Map<string, TransactionRefRow>();
  for (const row of refRows) {
    const current = byRef.get(row.external_ref);
    if (current === undefined || (row.payment_shaped && !current.payment_shaped)) {
      byRef.set(row.external_ref, row);
    }
  }
  const linkRows = await repos.ledger.listGnucashImportLinks(allGuids);
  const linkByGuid = new Map(linkRows.map((row) => [row.txn_guid, row.transaction_id]));
  const linkedTransactionIds = new Set(linkRows.map((row) => row.transaction_id));

  const alreadyImported: FullImportAlreadyImported[] = [];
  const notImported: FullImportNotImported[] = [];
  const importable: { source: GnucashBookTransaction; txn: FullImportTxnPlan }[] = [];

  for (const [guid, plan] of plans) {
    if (plan.action === "skip") {
      notImported.push({
        kind: "account",
        guid,
        label: plan.full_path,
        reason: plan.reason ?? "skipped",
      });
    }
  }

  function notImportedReason(txn: GnucashBookTransaction): string | null {
    // Cash-only brokerage transactions are staged by the investments review with the trade
    // cash, so all of a brokerage's cash lands in one account (never imported twice).
    if (brokerageCash.has(txn.txn_guid)) return BROKERAGE_CASH_SKIP_REASON;
    for (const split of txn.splits) {
      const plan = plans.get(split.account_guid);
      if (plan !== undefined && plan.action === "skip") {
        return `split on not-imported account ${plan.full_path}`;
      }
    }
    if (txn.currency_mnemonic !== bookCurrency) {
      return `currency ${txn.currency_mnemonic} not supported`;
    }
    for (const split of txn.splits) {
      const plan = plans.get(split.account_guid);
      if (plan !== undefined && plan.action !== "create" && plan.placeholder) {
        return `split on placeholder account ${plan.full_path}`;
      }
    }
    let sum = 0;
    let exact = true;
    for (const split of txn.splits) {
      if (!Number.isSafeInteger(split.value_cents)) exact = false;
      sum += split.value_cents;
    }
    if (!exact || sum !== 0) return "unbalanced";
    if (!isRealIsoDate(txn.post_date)) return `invalid date ${txn.post_date}`;
    for (const split of txn.splits) {
      if (!plans.has(split.account_guid)) return `split on unknown account ${split.account_guid}`;
    }
    if (txn.splits.length < 2) return "fewer than two splits";
    for (const split of txn.splits) {
      if (RECONCILE_MAP[split.reconcile_state] === undefined) {
        return `unknown reconcile state ${split.reconcile_state}`;
      }
    }
    return null;
  }

  for (const txn of book.transactions) {
    const ref = byRef.get(txn.txn_guid);
    if (ref !== undefined) {
      alreadyImported.push({ txn_guid: txn.txn_guid, transaction_id: ref.id, via: "external_ref" });
      continue;
    }
    const linked = linkByGuid.get(txn.txn_guid);
    if (linked !== undefined) {
      alreadyImported.push({ txn_guid: txn.txn_guid, transaction_id: linked, via: "link" });
      continue;
    }
    const reason = notImportedReason(txn);
    if (reason !== null) {
      notImported.push({
        kind: "transaction",
        guid: txn.txn_guid,
        label: txn.description,
        reason,
      });
      continue;
    }
    const payee = normalizePayeeLabel(txn.description).payee.trim();
    const num = txn.num.trim();
    const onBank = txn.splits.some((split) => {
      const p = plans.get(split.account_guid);
      return (
        p !== undefined &&
        p.ledger_type === "ASSET" &&
        (p.subtype === "bank" || p.subtype === "savings")
      );
    });
    const asCheck = onBank && isStorableDigitCheckNumber(num);
    const memo = transactionMemo(txn.description, asCheck ? "" : txn.num);
    importable.push({
      source: txn,
      txn: {
        txn_guid: txn.txn_guid,
        date: txn.post_date,
        payee_name: payee === "" ? null : payee,
        memo,
        check_number: asCheck ? num : null,
        splits: txn.splits.map((split) => ({
          account_guid: split.account_guid,
          amount_cents: split.value_cents,
          memo: splitMemo(split.action, split.memo),
          reconcile_state: RECONCILE_MAP[split.reconcile_state],
        })),
      },
    });
  }

  for (const item of book.skipped) {
    notImported.push({
      kind: item.kind,
      guid: item.guid,
      label: item.description,
      reason: item.reason,
    });
  }
  const priceCount = book.prices?.length ?? 0;
  // `book.prices` holds the valid rows only; malformed rows arrive as skipped "price" items and
  // are listed one by one above, so the count of valid prices is always reported too.
  if (priceCount > 0) {
    notImported.push({
      kind: "price",
      guid: null,
      label: `${priceCount} price(s)`,
      reason:
        "prices are not imported by the full import — investment prices come with the Investments import",
    });
  }

  // --- R9 overlaps --------------------------------------------------------------
  interface OverlapShape {
    funding_account_id: number;
    amount_cents: number;
  }
  function overlapShape(txn: FullImportTxnPlan): OverlapShape | null {
    if (txn.splits.length !== 2) return null;
    const [first, second] = txn.splits;
    for (const [expense, funding] of [
      [first, second],
      [second, first],
    ]) {
      const expensePlan = plans.get(expense.account_guid);
      const fundingPlan = plans.get(funding.account_guid);
      if (
        expensePlan?.ledger_type === "EXPENSE" &&
        fundingPlan !== undefined &&
        (fundingPlan.action === "reuse" || fundingPlan.action === "match") &&
        (fundingPlan.ledger_type === "ASSET" || fundingPlan.ledger_type === "LIABILITY") &&
        fundingPlan.ledger_account_id !== null
      ) {
        return {
          funding_account_id: fundingPlan.ledger_account_id,
          amount_cents: expense.amount_cents,
        };
      }
    }
    return null;
  }

  const shaped = importable.map((entry) => ({ entry, shape: overlapShape(entry.txn) }));
  const overlapShaped = shaped.filter((item) => item.shape !== null);
  const overlapIds = new Set<string>();
  const overlaps: FullImportOverlap[] = [];
  if (overlapShaped.length > 0) {
    const dates = overlapShaped.map((item) => item.entry.txn.date).sort();
    const payments = await repos.payments.list({
      from: addCalendarDays(dates[0], -windowDays),
      to: addCalendarDays(dates[dates.length - 1], windowDays),
    });
    const takenIds = new Set<number>(linkedTransactionIds);
    for (const { entry, shape } of overlapShaped) {
      if (shape === null) continue;
      let best: { payment: Payment; distance: number } | null = null;
      for (const payment of payments) {
        if (payment.source !== "manual" && payment.source !== "xlsx") continue;
        if (takenIds.has(payment.id)) continue;
        if (payment.account_id !== shape.funding_account_id) continue;
        if (payment.amount_cents !== shape.amount_cents) continue;
        const distance = calendarDaysApart(payment.date, entry.txn.date);
        if (distance > windowDays) continue;
        if (
          best === null ||
          distance < best.distance ||
          (distance === best.distance && payment.id < best.payment.id)
        ) {
          best = { payment, distance };
        }
      }
      if (best === null) continue;
      takenIds.add(best.payment.id);
      overlapIds.add(entry.txn.txn_guid);
      overlaps.push({
        txn: entry.txn,
        existing_transaction_id: best.payment.id,
        existing_source: best.payment.source === "xlsx" ? "xlsx" : "manual",
        existing_date: best.payment.date,
        amount_cents: shape.amount_cents,
        funding_account_id: shape.funding_account_id,
      });
    }
  }
  const newTxns = importable
    .filter((entry) => !overlapIds.has(entry.txn.txn_guid))
    .map((e) => e.txn);

  // --- R5 created placeholders that carry splits ----------------------------------
  for (const entry of importable) {
    for (const split of entry.txn.splits) {
      const plan = plans.get(split.account_guid);
      if (plan !== undefined && plan.action === "create" && plan.placeholder) {
        plan.placeholder = false;
        plan.reason = "placeholder has splits";
      }
    }
  }

  // --- R8 payees ----------------------------------------------------------------------
  const existingPayees = await repos.payees.list({ includeArchived: true });
  const payees: FullImportPayeePlan[] = [];
  const payeeByKey = new Map<string, FullImportPayeePlan>();
  for (const entry of importable) {
    const name = entry.txn.payee_name;
    if (name === null || payeeByKey.has(payeeKey(name))) continue;
    const existing = existingPayees.find(
      (payee) => payee.name === name || payeeKey(payee.name) === payeeKey(name),
    );
    const plan: FullImportPayeePlan =
      existing === undefined
        ? { name, action: "create", payee_id: null }
        : { name: existing.name, action: "reuse", payee_id: existing.id };
    payeeByKey.set(payeeKey(name), plan);
    payees.push(plan);
  }

  return {
    book_format: book.format,
    accounts: bookAccounts.map((account) => plans.get(account.guid) as FullImportAccountPlan),
    payees,
    new: newTxns,
    already_imported: alreadyImported,
    overlaps,
    not_imported: notImported,
  };
}

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

/** The `postTransaction` rules, applied to a planned transaction before anything is written. */
function assertPostable(txn: FullImportTxnPlan, plans: Map<string, FullImportAccountPlan>): void {
  if (!isRealIsoDate(txn.date)) {
    throw new ValidationError(`Transaction ${txn.txn_guid} has an invalid date ${txn.date}.`);
  }
  if (txn.splits.length < 2) {
    throw new ValidationError(`Transaction ${txn.txn_guid} needs at least two splits.`);
  }
  let sum = 0;
  for (const split of txn.splits) {
    if (!Number.isSafeInteger(split.amount_cents)) {
      throw new ValidationError(`Transaction ${txn.txn_guid} has a non-integer split amount.`);
    }
    sum += split.amount_cents;
    const plan = plans.get(split.account_guid);
    if (plan === undefined || plan.action === "skip") {
      throw new ValidationError(
        `Transaction ${txn.txn_guid} has a split on an account that is not imported.`,
      );
    }
    if (plan.placeholder) {
      throw new ValidationError(
        `Transaction ${txn.txn_guid} has a split on placeholder account ${plan.full_path}.`,
      );
    }
  }
  if (!Number.isSafeInteger(sum) || sum !== 0) {
    throw new ValidationError(`Transaction ${txn.txn_guid} is unbalanced by ${sum} cents.`);
  }
}

/** Shared selection rules: which transactions are inserted, which overlaps are linked, which payees are created. */
function selectWrites(plan: FullImportPlan, decisions: FullImportDecisions) {
  const overlapImports = plan.overlaps.filter(
    (overlap) => decisions.overlapActions[overlap.txn.txn_guid] === "import",
  );
  const overlapLinks = plan.overlaps.filter(
    (overlap) => decisions.overlapActions[overlap.txn.txn_guid] !== "import",
  );
  const inserting = [...plan.new, ...overlapImports.map((overlap) => overlap.txn)];
  const usedKeys = new Set<string>();
  for (const txn of inserting) {
    if (txn.payee_name !== null) usedKeys.add(payeeKey(txn.payee_name));
  }
  const payeesToCreate = plan.payees
    .filter((payee) => payee.action === "create" && usedKeys.has(payeeKey(payee.name)))
    .map((payee) => payee.name);
  return { overlapImports, overlapLinks, inserting, payeesToCreate };
}

/** Pure summary of what committing `plan` with `decisions` writes. */
export function summarizeFullImport(
  plan: FullImportPlan,
  decisions: FullImportDecisions,
): FullImportSummary {
  const { overlapImports, overlapLinks, inserting, payeesToCreate } = selectWrites(plan, decisions);
  const accountsToCreate = plan.accounts.filter((a) => a.action === "create").length;
  const accountsToMatch = plan.accounts.filter(
    (a) => a.action === "match" && a.ledger_account_id !== null,
  ).length;
  return {
    transactions_to_insert: inserting.length,
    payees_to_create: payeesToCreate,
    accounts_to_create: accountsToCreate,
    accounts_to_match: accountsToMatch,
    overlaps_to_link: overlapLinks.length,
    overlaps_to_import: overlapImports.length,
    nothing_to_write:
      inserting.length === 0 &&
      payeesToCreate.length === 0 &&
      accountsToCreate === 0 &&
      accountsToMatch === 0 &&
      overlapLinks.length === 0 &&
      overlapImports.length === 0,
  };
}

/**
 * Apply a full import in ONE atomic batch. The book is re-planned first (a
 * stale preview is never trusted); overlaps decided `"import"` are inserted,
 * every other overlap is linked to its existing transaction.
 * @throws ValidationError when a planned transaction fails the `postTransaction` rules (nothing written)
 */
export async function commitFullGnucashImport(
  repos: Repositories,
  book: GnucashBook,
  decisions: FullImportDecisions,
  options: FullImportOptions = {},
): Promise<FullImportResult> {
  const plan = await planFullGnucashImport(repos, book, options);
  const plans = new Map(plan.accounts.map((account) => [account.guid, account]));
  const names = new Map(book.accounts.map((account) => [account.guid, account.name]));

  const { overlapLinks, inserting, payeesToCreate } = selectWrites(plan, decisions);
  for (const txn of inserting) assertPostable(txn, plans);

  // A created GnuCash placeholder keeps its flag unless an inserted transaction posts to it
  // (the plan flips every candidate, including overlaps that end up linked only).
  const touched = new Set(
    inserting.flatMap((txn) => txn.splits.map((split) => split.account_guid)),
  );
  const sourcePlaceholder = new Map(
    book.accounts.map((account) => [account.guid, account.placeholder]),
  );
  for (const account of plan.accounts) {
    if (
      account.action === "create" &&
      sourcePlaceholder.get(account.guid) === true &&
      !touched.has(account.guid)
    ) {
      account.placeholder = true;
      account.reason = null;
    }
  }

  // Accounts to create, parents before children.
  const ordered: FullImportAccountPlan[] = [];
  const visited = new Set<string>();
  function visit(account: FullImportAccountPlan): void {
    if (visited.has(account.guid)) return;
    visited.add(account.guid);
    const parent = account.parent_guid === null ? undefined : plans.get(account.parent_guid);
    if (parent !== undefined && parent.action === "create") visit(parent);
    ordered.push(account);
  }
  for (const account of plan.accounts) {
    if (account.action === "create") visit(account);
  }

  const rootIds = new Map<AccountType, number>();
  async function rootId(type: AccountType): Promise<number> {
    const cached = rootIds.get(type);
    if (cached !== undefined) return cached;
    const root = await repos.ledger.getSystemAccount(ROOT_ROLE[type]);
    if (root === null)
      throw new ValidationError(`The ${ROOT_ROLE[type]} system account is missing.`);
    rootIds.set(type, root.id);
    return root.id;
  }
  function accountRef(
    account: FullImportAccountPlan,
  ): { gnucash_guid: string } | { account_id: number } {
    if (account.action === "create") return { gnucash_guid: account.guid };
    if (account.ledger_account_id === null) {
      throw new ValidationError(`Account ${account.full_path} has no fin-app account.`);
    }
    return { account_id: account.posting_account_id ?? account.ledger_account_id };
  }

  const accounts: GnucashBookImportInput["accounts"] = [];
  for (const account of ordered) {
    if (account.ledger_type === null) {
      throw new ValidationError(`Account ${account.full_path} has no ledger type.`);
    }
    const parent =
      account.parent_guid === null
        ? { account_id: await rootId(account.ledger_type) }
        : accountRef(plans.get(account.parent_guid) as FullImportAccountPlan);
    accounts.push({
      gnucash_guid: account.guid,
      name: names.get(account.guid) ?? account.full_path,
      type: account.ledger_type,
      subtype: account.subtype as AccountSubtype | null,
      parent,
      placeholder: account.placeholder,
      archived: account.archived,
    });
  }

  const payeePlans = new Map(plan.payees.map((payee) => [payeeKey(payee.name), payee]));
  const transactions: GnucashBookImportInput["transactions"] = inserting.map((txn) => {
    let payee: GnucashBookImportInput["transactions"][number]["payee"] = null;
    if (txn.payee_name !== null) {
      const payeePlan = payeePlans.get(payeeKey(txn.payee_name));
      if (payeePlan === undefined) {
        throw new ValidationError(`Payee ${txn.payee_name} is missing from the plan.`);
      }
      if (payeePlan.action === "reuse" && payeePlan.payee_id !== null) {
        payee = { payee_id: payeePlan.payee_id };
      } else {
        payee = { name: payeePlan.name };
      }
    }
    return {
      txn_guid: txn.txn_guid,
      date: txn.date,
      payee,
      memo: txn.memo,
      check_number: txn.check_number ?? null,
      splits: txn.splits.map((split) => ({
        account: accountRef(plans.get(split.account_guid) as FullImportAccountPlan),
        amount_cents: split.amount_cents,
        memo: split.memo,
        reconcile_state: split.reconcile_state,
      })),
    };
  });

  const accountLinks: GnucashBookImportInput["account_links"] = [];
  for (const account of plan.accounts) {
    if (account.action === "match" && account.ledger_account_id !== null) {
      accountLinks.push({ account_id: account.ledger_account_id, gnucash_guid: account.guid });
    }
  }

  const input: GnucashBookImportInput = {
    accounts,
    payees: payeesToCreate.map((name) => ({ name })),
    transactions,
    account_links: accountLinks,
    links: overlapLinks.map((overlap) => ({
      txn_guid: overlap.txn.txn_guid,
      transaction_id: overlap.existing_transaction_id,
    })),
    ...(options.fail_after_statement_count === undefined
      ? {}
      : { fail_after_statement_count: options.fail_after_statement_count }),
  };
  return repos.ledger.importGnucashBook(input);
}
