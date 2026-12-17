/**
 * QuickBooks import planner and committer (goal quickbooks-import). Plans a
 * `QuickbooksBook` against the ledger, summarizes the user's decisions and commits them
 * in one atomic batch through `repos.quickbooks`. No SQL here — it lives in
 * `repositories/quickbooks.ts`. Money is integer cents throughout.
 */
import { loadMergeRedirects, mergeRedirectReason } from "./category-move";
import { isStorableDigitCheckNumber } from "./check-number";
import type { AccountSubtype, AccountSystemRole, AccountType, LedgerAccount } from "./entities";
import { ValidationError } from "./errors";
import type { Repositories } from "./index";
import { normalizePayeeLabel } from "./payee-normalization";
import {
  QUICKBOOKS_TYPE_MAP,
  type QuickbooksAccount,
  type QuickbooksAccountPlan,
  type QuickbooksBook,
  type QuickbooksDecisions,
  type QuickbooksImportOptions,
  type QuickbooksImportSummary,
  type QuickbooksPlan,
  type QuickbooksSkippedTransaction,
  type QuickbooksTransaction,
  type QuickbooksTxnPlan,
} from "./quickbooks-types";
import type { QuickbooksAccountRef, QuickbooksCommitInput } from "./repositories/quickbooks";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const DEFAULT_DATE_WINDOW_DAYS = 3;

/** Line account key of the fin-app opening-balances system account. */
const OPENING_BALANCES_KEY = "system:opening_balances";
const OPENING_BALANCE_DESCRIPTION = "Opening balance from QuickBooks";
const INACTIVE_REASON = "inactive in QuickBooks";

const ROOT_ROLE: Record<AccountType, AccountSystemRole> = {
  ASSET: "root_asset",
  LIABILITY: "root_liability",
  INCOME: "root_income",
  EXPENSE: "root_expense",
  EQUITY: "root_equity",
};

/** Mirrors `VALID_SUBTYPES` in repositories/ledger.ts (not exported there). */
const VALID_SUBTYPES: Record<AccountType, readonly AccountSubtype[]> = {
  ASSET: ["bank", "cash", "savings"],
  LIABILITY: ["credit_card", "loan"],
  INCOME: [],
  EXPENSE: [],
  EQUITY: [],
};

const ACCOUNT_TYPES: readonly AccountType[] = ["ASSET", "LIABILITY", "INCOME", "EXPENSE", "EQUITY"];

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

function nameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function payeeMatchKey(name: string): string {
  return nameKey(normalizePayeeLabel(name).payee);
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** Normal-side sign of a ledger type: +1 for debit-normal (ASSET/EXPENSE), −1 otherwise. */
function normalSign(type: AccountType): 1 | -1 {
  return type === "ASSET" || type === "EXPENSE" ? 1 : -1;
}

function bankSubtype(detailType: string | null): AccountSubtype {
  const detail = (detailType ?? "").toLocaleLowerCase();
  if (detail.includes("saving") || detail.includes("money market")) return "savings";
  if (detail.includes("cash")) return "cash";
  return "bank";
}

function withInactive(reason: string | null, hidden: boolean): string | null {
  if (!hidden) return reason;
  return reason === null ? INACTIVE_REASON : `${reason}; ${INACTIVE_REASON}`;
}

const CHECK_TXN_TYPES = new Set([
  "check",
  "bill payment (check)",
  "bill pmt -check",
  "billpmt",
  "paycheck",
]);

/** The all-digit check number of a check-type transaction, else null. */
function txnCheckNumber(txn: QuickbooksTransaction): string | null {
  const num = txn.num.trim();
  if (!CHECK_TXN_TYPES.has(txn.txn_type.trim().toLowerCase())) return null;
  return isStorableDigitCheckNumber(num) ? num : null;
}

function txnDescription(txn: QuickbooksTransaction, withNumber = false): string {
  const type = txn.txn_type.trim();
  const num = !withNumber && txnCheckNumber(txn) !== null ? "" : txn.num.trim();
  const memo = txn.memo.trim();
  return `${type}${num === "" ? "" : ` #${num}`}${memo === "" ? "" : `: ${memo}`}`.trim();
}

function positiveTotal(lines: { amount_cents: number }[]): number {
  return lines.reduce((sum, line) => (line.amount_cents > 0 ? sum + line.amount_cents : sum), 0);
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** Build the import plan for `book` against the current ledger. Nothing is written. */
export async function planQuickbooksImport(
  repos: Repositories,
  book: QuickbooksBook,
  options: QuickbooksImportOptions,
): Promise<QuickbooksPlan> {
  const mode = options.mode;
  if (mode !== "full_history" && mode !== "opening_balances") {
    throw new ValidationError(`Unknown QuickBooks import mode ${String(mode)}.`);
  }
  const windowDays = options.dateWindowDays ?? DEFAULT_DATE_WINDOW_DAYS;
  if (!Number.isInteger(windowDays) || windowDays < 0) {
    throw new ValidationError("dateWindowDays must be a non-negative integer.");
  }
  let openingDate: string | null = null;
  if (mode === "opening_balances") {
    const date = options.openingBalanceDate;
    if (date === undefined || !isRealIsoDate(date)) {
      throw new ValidationError(
        "Opening balances mode needs an opening balance date (YYYY-MM-DD).",
      );
    }
    openingDate = date;
  }

  const ledgerAccounts = await repos.ledger.listAccounts();
  const ledgerById = new Map(ledgerAccounts.map((account) => [account.id, account]));
  const accountLinks = new Map(
    (await repos.quickbooks.listAccountLinks()).map((link) => [link.qb_key, link.account_id]),
  );
  const redirects = await loadMergeRedirects(repos);

  // --- Accounts ---------------------------------------------------------------
  const plans = new Map<string, QuickbooksAccountPlan>();
  const accountPlans: QuickbooksAccountPlan[] = [];
  for (const account of book.accounts) {
    const plan = planAccount(account, ledgerAccounts, ledgerById, accountLinks, redirects);
    plans.set(account.key, plan);
    accountPlans.push(plan);
  }

  // Computed balances (full history only): the book's own lines, shown normal-side.
  if (mode === "full_history") {
    const sums = new Map<string, number>();
    for (const txn of book.transactions) {
      for (const line of txn.lines) {
        sums.set(line.account_key, (sums.get(line.account_key) ?? 0) + line.amount_cents);
      }
    }
    for (const account of book.accounts) {
      const plan = plans.get(account.key) as QuickbooksAccountPlan;
      const mapped = QUICKBOOKS_TYPE_MAP[account.qb_type];
      plan.computed_balance_cents =
        mapped === null ? null : normalSign(mapped.type) * (sums.get(account.key) ?? 0) || 0;
    }
  }

  // --- Candidate transactions ---------------------------------------------------
  const notImportable: QuickbooksSkippedTransaction[] = [];
  const candidates: QuickbooksTxnPlan[] = [];
  if (mode === "full_history") {
    for (const skipped of book.skipped_transactions) notImportable.push(skipped);
    for (const txn of book.transactions) {
      const description = txnDescription(txn);
      const reason = notImportableReason(txn, plans);
      if (reason !== null) {
        notImportable.push({
          key: txn.key,
          source: txn.source,
          date: txn.date,
          description: txnDescription(txn, true),
          reason,
        });
        continue;
      }
      const name = txn.name.trim();
      const lines = txn.lines.map((line) => ({
        account_key: line.account_key,
        amount_cents: line.amount_cents,
        memo: line.memo,
      }));
      candidates.push({
        key: txn.key,
        date: txn.date,
        description,
        check_number: txnCheckNumber(txn),
        payee_name: name === "" ? null : name,
        total_cents: positiveTotal(lines),
        lines,
        source: txn.source,
      });
    }
  } else if (openingDate !== null) {
    for (const account of book.accounts) {
      const mapped = QUICKBOOKS_TYPE_MAP[account.qb_type];
      if (mapped === null || (mapped.type !== "ASSET" && mapped.type !== "LIABILITY")) continue;
      const balance = account.balance_cents;
      if (balance === null || balance === 0) continue;
      const raw = mapped.type === "ASSET" ? balance : -balance;
      const lines = [
        { account_key: account.key, amount_cents: raw, memo: "" },
        { account_key: OPENING_BALANCES_KEY, amount_cents: -raw, memo: "" },
      ];
      candidates.push({
        key: `ob:${account.key}:${openingDate}`,
        date: openingDate,
        description: OPENING_BALANCE_DESCRIPTION,
        payee_name: null,
        total_cents: positiveTotal(lines),
        lines,
        source: account.source,
      });
    }
  }

  // --- Already imported ------------------------------------------------------------
  const txnLinks = new Map(
    (await repos.quickbooks.listTxnLinks(candidates.map((txn) => txn.key))).map((link) => [
      link.txn_key,
      link.transaction_id,
    ]),
  );
  const alreadyImported: QuickbooksPlan["already_imported"] = [];
  const fresh: QuickbooksTxnPlan[] = [];
  for (const txn of candidates) {
    const linked = txnLinks.get(txn.key);
    if (linked !== undefined) {
      alreadyImported.push({ key: txn.key, transaction_id: linked });
    } else {
      fresh.push(txn);
    }
  }

  // --- Possible duplicates -------------------------------------------------------------
  const possibleDuplicates = await findDuplicates(repos, fresh, plans, ledgerById, windowDays);
  const duplicateKeys = new Set(possibleDuplicates.map((dup) => dup.txn.key));
  const newTransactions = fresh.filter((txn) => !duplicateKeys.has(txn.key));

  // --- Payees -------------------------------------------------------------------------------
  const existingPayees = await repos.payees.list({ includeArchived: true });
  const payees: QuickbooksPlan["payees"] = [];
  const seenPayees = new Set<string>();
  for (const txn of [...newTransactions, ...possibleDuplicates.map((dup) => dup.txn)]) {
    const name = txn.payee_name;
    if (name === null || name.trim() === "" || seenPayees.has(nameKey(name))) continue;
    seenPayees.add(nameKey(name));
    const matchKey = payeeMatchKey(name);
    const existing =
      existingPayees.find((payee) => nameKey(payee.name) === nameKey(name)) ??
      existingPayees.find((payee) => matchKey !== "" && payeeMatchKey(payee.name) === matchKey);
    payees.push(
      existing === undefined
        ? { name, action: "create", payee_id: null }
        : { name, action: "reuse", payee_id: existing.id },
    );
  }

  return {
    mode,
    opening_balance_date: openingDate,
    accounts: accountPlans,
    new_transactions: newTransactions,
    already_imported: alreadyImported,
    possible_duplicates: possibleDuplicates,
    not_importable: notImportable,
    unparsed: [...book.unparsed],
    payees,
    file_names: book.files.map((file) => baseName(file.name)),
  };
}

function planAccount(
  account: QuickbooksAccount,
  ledgerAccounts: LedgerAccount[],
  ledgerById: Map<number, LedgerAccount>,
  accountLinks: Map<string, number>,
  redirects: Map<number, LedgerAccount>,
): QuickbooksAccountPlan {
  const mapped = QUICKBOOKS_TYPE_MAP[account.qb_type];
  const plan: QuickbooksAccountPlan = {
    key: account.key,
    full_name: account.full_name,
    qb_type: account.qb_type,
    qb_type_label: account.qb_type_label,
    detail_type: account.detail_type,
    action: "create",
    ledger_type: null,
    subtype: null,
    ledger_account_id: null,
    parent_key: account.parent_key,
    reason: null,
    match_candidates: [],
    qb_balance_cents: account.qb_type === "unknown" ? null : account.balance_cents,
    computed_balance_cents: null,
    archived: account.hidden,
  };

  const linkedId = accountLinks.get(account.key);
  const linked = linkedId === undefined ? undefined : ledgerById.get(linkedId);
  if (linked !== undefined) {
    plan.action = "already_imported";
    plan.ledger_type = linked.type;
    plan.subtype = linked.subtype;
    plan.ledger_account_id = linked.id;
    // A closed, merged category: new transactions post to its target, the link stays here.
    const merged = redirects.get(linked.id);
    plan.reason = withInactive(
      merged === undefined ? null : mergeRedirectReason(merged),
      account.hidden,
    );
    return plan;
  }
  if (account.qb_type === "non_posting") {
    plan.action = "skip";
    plan.reason = withInactive("non-posting accounts hold no balance", account.hidden);
    return plan;
  }

  const type = mapped?.type ?? null;
  plan.ledger_type = type;
  plan.subtype =
    mapped === null
      ? null
      : account.qb_type === "bank"
        ? bankSubtype(account.detail_type)
        : mapped.subtype;
  plan.match_candidates = ledgerAccounts
    .filter(
      (ledger) =>
        ledger.system_role === null &&
        !ledger.placeholder &&
        (type === null || ledger.type === type),
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
    .map((ledger) => ({
      account_id: ledger.id,
      name: ledger.name,
      type: ledger.type,
      archived: ledger.archived,
    }));

  let reason: string | null = null;
  if (type === null) {
    reason = "choose a type";
  } else {
    // Archived accounts are offered as candidates but never suggested.
    const sameName = plan.match_candidates.filter(
      (candidate) => !candidate.archived && nameKey(candidate.name) === nameKey(account.name),
    );
    if (sameName.length === 1) {
      const target = ledgerById.get(sameName[0].account_id) as LedgerAccount;
      plan.action = "match";
      plan.ledger_account_id = target.id;
      plan.ledger_type = target.type;
      plan.subtype = target.subtype;
      reason = "same name and type";
    }
  }
  plan.reason = withInactive(reason, account.hidden);
  return plan;
}

function notImportableReason(
  txn: QuickbooksTransaction,
  plans: Map<string, QuickbooksAccountPlan>,
): string | null {
  for (const line of txn.lines) {
    const plan = plans.get(line.account_key);
    if (plan !== undefined && plan.action === "skip") {
      return `uses non-posting account ${plan.full_name}`;
    }
  }
  for (const line of txn.lines) {
    if (!plans.has(line.account_key)) return `uses unknown account ${line.account_key}`;
  }
  if (!isRealIsoDate(txn.date)) return `invalid date ${txn.date}`;
  if (txn.lines.length < 2) return "fewer than two lines";
  let sum = 0;
  for (const line of txn.lines) {
    if (!Number.isSafeInteger(line.amount_cents)) return "non-integer amount";
    sum += line.amount_cents;
  }
  if (sum !== 0) return `unbalanced by ${sum} cents`;
  return null;
}

async function findDuplicates(
  repos: Repositories,
  fresh: QuickbooksTxnPlan[],
  plans: Map<string, QuickbooksAccountPlan>,
  ledgerById: Map<number, LedgerAccount>,
  windowDays: number,
): Promise<QuickbooksPlan["possible_duplicates"]> {
  /** Existing ASSET/LIABILITY fin-app account behind a line, when matched or already imported. */
  function eligibleAccount(accountKey: string): LedgerAccount | null {
    const plan = plans.get(accountKey);
    if (plan === undefined || (plan.action !== "match" && plan.action !== "already_imported")) {
      return null;
    }
    if (plan.ledger_account_id === null) return null;
    const ledger = ledgerById.get(plan.ledger_account_id);
    if (ledger === undefined || (ledger.type !== "ASSET" && ledger.type !== "LIABILITY")) {
      return null;
    }
    return ledger;
  }

  const probes = fresh
    .map((txn) => ({
      txn,
      lines: txn.lines.flatMap((line) => {
        const ledger = eligibleAccount(line.account_key);
        return ledger === null ? [] : [{ ledger, amount_cents: line.amount_cents }];
      }),
    }))
    .filter((probe) => probe.lines.length > 0);
  if (probes.length === 0) return [];

  const dates = probes.map((probe) => probe.txn.date).sort();
  const accountIds = [...new Set(probes.flatMap((probe) => probe.lines.map((l) => l.ledger.id)))];
  const splits = await repos.quickbooks.listSplitsInRange(
    accountIds,
    addCalendarDays(dates[0], -windowDays),
    addCalendarDays(dates[dates.length - 1], windowDays),
  );

  const taken = new Set<number>();
  const duplicates: QuickbooksPlan["possible_duplicates"] = [];
  for (const { txn, lines } of probes) {
    let best: {
      split: (typeof splits)[number];
      ledger: LedgerAccount;
      distance: number;
    } | null = null;
    for (const line of lines) {
      for (const split of splits) {
        if (split.account_id !== line.ledger.id || split.amount_cents !== line.amount_cents) {
          continue;
        }
        if (taken.has(split.transaction_id)) continue;
        const distance = calendarDaysApart(split.date, txn.date);
        if (distance > windowDays) continue;
        if (
          best === null ||
          distance < best.distance ||
          (distance === best.distance && split.transaction_id < best.split.transaction_id)
        ) {
          best = { split, ledger: line.ledger, distance };
        }
      }
    }
    if (best === null) continue;
    taken.add(best.split.transaction_id);
    duplicates.push({
      txn,
      existing_transaction_id: best.split.transaction_id,
      existing_date: best.split.date,
      existing_memo: best.split.memo,
      existing_check_number: best.split.check_number ?? null,
      reason: `same amount in ${best.ledger.name} on ${best.split.date}`,
    });
  }
  return duplicates;
}

// ---------------------------------------------------------------------------
// Decisions → effective accounts
// ---------------------------------------------------------------------------

interface ResolvedAccount {
  plan: QuickbooksAccountPlan;
  action: QuickbooksAccountPlan["action"];
  ledger_type: AccountType | null;
  subtype: AccountSubtype | null;
  ledger_account_id: number | null;
}

/**
 * Apply `decisions` to the plan's accounts. `typeOf` gives an existing account's type
 * (the ledger in the commit; the plan's candidates in the pure summary).
 */
function resolveAccounts(
  plan: QuickbooksPlan,
  decisions: QuickbooksDecisions,
  typeOf: (accountId: number, account: QuickbooksAccountPlan) => AccountType | null,
): Map<string, ResolvedAccount> {
  const resolved = new Map<string, ResolvedAccount>();
  for (const account of plan.accounts) {
    const decision = decisions.accountActions[account.key];
    if (
      decision === undefined ||
      account.action === "skip" ||
      account.action === "already_imported"
    ) {
      resolved.set(account.key, {
        plan: account,
        action: account.action,
        ledger_type: account.ledger_type,
        subtype: account.subtype,
        ledger_account_id: account.ledger_account_id,
      });
    } else if (decision.action === "create") {
      resolved.set(account.key, {
        plan: account,
        action: "create",
        ledger_type: decision.ledger_type,
        subtype: decision.subtype,
        ledger_account_id: null,
      });
    } else {
      resolved.set(account.key, {
        plan: account,
        action: "match",
        ledger_type: typeOf(decision.account_id, account),
        subtype: null,
        ledger_account_id: decision.account_id,
      });
    }
  }
  return resolved;
}

function selectTransactions(plan: QuickbooksPlan, decisions: QuickbooksDecisions) {
  const importedDuplicates = plan.possible_duplicates.filter(
    (dup) => decisions.duplicateActions[dup.txn.key] === "import",
  );
  const linkedDuplicates = plan.possible_duplicates.filter(
    (dup) => decisions.duplicateActions[dup.txn.key] !== "import",
  );
  const inserting = [...plan.new_transactions, ...importedDuplicates.map((dup) => dup.txn)];
  return { inserting, linkedDuplicates };
}

function countAccounts(resolved: Map<string, ResolvedAccount>) {
  let created = 0;
  let matched = 0;
  for (const account of resolved.values()) {
    if (account.action === "create") created += 1;
    else if (account.action === "match" && account.ledger_account_id !== null) matched += 1;
  }
  return { created, matched };
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

/** Counts a commit of `plan` with `decisions` would produce (`import_id` is `null`). Pure. */
export function summarizeQuickbooksImport(
  plan: QuickbooksPlan,
  decisions: QuickbooksDecisions,
): QuickbooksImportSummary {
  const resolved = resolveAccounts(
    plan,
    decisions,
    (accountId, account) =>
      account.match_candidates.find((candidate) => candidate.account_id === accountId)?.type ??
      null,
  );
  const { created, matched } = countAccounts(resolved);
  const { inserting, linkedDuplicates } = selectTransactions(plan, decisions);
  return {
    import_id: null,
    accounts_created: created,
    accounts_matched: matched,
    transactions_imported: inserting.length,
    transactions_linked: linkedDuplicates.length,
    transactions_already_imported: plan.already_imported.length,
    not_importable: plan.not_importable.length,
    unparsed: plan.unparsed.length,
  };
}

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

/**
 * Commit `plan` with `decisions` atomically. `fail_after_statement_count` is a test-only
 * atomicity hook (absent = never fail), passed through to the repository.
 * @throws ValidationError when the decisions or the plan cannot be committed (nothing written)
 */
export async function commitQuickbooksImport(
  repos: Repositories,
  plan: QuickbooksPlan,
  decisions: QuickbooksDecisions,
  options?: { fail_after_statement_count?: number },
): Promise<QuickbooksImportSummary> {
  const ledgerAccounts = await repos.ledger.listAccounts();
  const ledgerById = new Map(ledgerAccounts.map((account) => [account.id, account]));
  const planByKey = new Map(plan.accounts.map((account) => [account.key, account]));

  // --- Decisions name known keys and valid targets ----------------------------------
  for (const [key, decision] of Object.entries(decisions.accountActions)) {
    const account = planByKey.get(key);
    if (account === undefined) {
      throw new ValidationError(`Decision names unknown QuickBooks account ${key}.`);
    }
    if (account.action === "skip" || account.action === "already_imported") {
      throw new ValidationError(
        `QuickBooks account ${account.full_name} is ${account.action === "skip" ? "skipped" : "already imported"} and cannot be changed.`,
      );
    }
    if (decision.action === "create") {
      if (!ACCOUNT_TYPES.includes(decision.ledger_type)) {
        throw new ValidationError(
          `Account type ${String(decision.ledger_type)} for ${account.full_name} is not valid.`,
        );
      }
    } else if (decision.action === "match") {
      const target = ledgerById.get(decision.account_id);
      if (target === undefined || target.system_role !== null || target.placeholder) {
        throw new ValidationError(
          `QuickBooks account ${account.full_name} is matched to fin-app account ${decision.account_id}, which is not an available account.`,
        );
      }
      if (account.ledger_type !== null && target.type !== account.ledger_type) {
        throw new ValidationError(
          `QuickBooks account ${account.full_name} is ${account.ledger_type} but fin-app account ${target.name} is ${target.type}.`,
        );
      }
    } else {
      throw new ValidationError(`Unknown decision for QuickBooks account ${account.full_name}.`);
    }
  }
  const duplicateKeys = new Set(plan.possible_duplicates.map((dup) => dup.txn.key));
  for (const [key, action] of Object.entries(decisions.duplicateActions)) {
    if (!duplicateKeys.has(key)) {
      throw new ValidationError(`Decision names unknown possible duplicate ${key}.`);
    }
    if (action !== "import" && action !== "link") {
      throw new ValidationError(`Duplicate decision for ${key} must be "import" or "link".`);
    }
  }

  const resolved = resolveAccounts(
    plan,
    decisions,
    (accountId) => ledgerById.get(accountId)?.type ?? null,
  );

  // --- Accounts are creatable / linkable ---------------------------------------------
  const untyped = [...resolved.values()].filter(
    (account) => account.action === "create" && account.ledger_type === null,
  );
  if (untyped.length > 0) {
    throw new ValidationError(
      `Choose a type for ${untyped.map((account) => account.plan.full_name).join(", ")}.`,
    );
  }
  for (const account of resolved.values()) {
    if (account.action === "create" && account.ledger_type !== null) {
      if (
        account.subtype !== null &&
        !VALID_SUBTYPES[account.ledger_type].includes(account.subtype)
      ) {
        throw new ValidationError(
          `Subtype "${account.subtype}" is not valid for ${account.ledger_type} account ${account.plan.full_name}.`,
        );
      }
    }
    if (account.action === "match" || account.action === "already_imported") {
      const target =
        account.ledger_account_id === null ? undefined : ledgerById.get(account.ledger_account_id);
      if (target === undefined) {
        throw new ValidationError(
          `QuickBooks account ${account.plan.full_name} points to a fin-app account that no longer exists.`,
        );
      }
      if (
        account.action === "match" &&
        account.ledger_type !== null &&
        target.type !== account.ledger_type
      ) {
        throw new ValidationError(
          `QuickBooks account ${account.plan.full_name} is ${account.ledger_type} but fin-app account ${target.name} is ${target.type}.`,
        );
      }
    }
  }

  // --- Parents ---------------------------------------------------------------------------
  // A closed, merged category posts to its target; links keep naming the category itself.
  const redirects = await loadMergeRedirects(repos);
  const postingId = (account: ResolvedAccount): number =>
    redirects.get(account.ledger_account_id as number)?.id ?? (account.ledger_account_id as number);
  const rootIds = new Map<AccountType, number>();
  for (const type of ACCOUNT_TYPES) {
    const root = await repos.ledger.getSystemAccount(ROOT_ROLE[type]);
    if (root !== null) rootIds.set(type, root.id);
  }
  function resolvedParent(account: ResolvedAccount): QuickbooksAccountRef {
    const type = account.ledger_type as AccountType;
    const seen = new Set<string>([account.plan.key]);
    let current = account.plan.parent_key;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const ancestor = resolved.get(current);
      if (ancestor === undefined) break;
      if (
        (ancestor.action === "create" ||
          ancestor.action === "match" ||
          ancestor.action === "already_imported") &&
        ancestor.ledger_type === type
      ) {
        if (ancestor.action === "create") return { qb_key: ancestor.plan.key };
        return { account_id: postingId(ancestor) };
      }
      current = ancestor.plan.parent_key;
    }
    const rootId = rootIds.get(type);
    if (rootId === undefined)
      throw new ValidationError(`The ${ROOT_ROLE[type]} system account is missing.`);
    return { account_id: rootId };
  }
  function refType(ref: QuickbooksAccountRef): AccountType | null {
    if ("qb_key" in ref) return resolved.get(ref.qb_key)?.ledger_type ?? null;
    return ledgerById.get(ref.account_id)?.type ?? null;
  }

  const ordered: ResolvedAccount[] = [];
  const parentOf = new Map<string, QuickbooksAccountRef>();
  const visited = new Set<string>();
  function visit(account: ResolvedAccount): void {
    if (visited.has(account.plan.key)) return;
    visited.add(account.plan.key);
    const parent = resolvedParent(account);
    if (refType(parent) !== account.ledger_type) {
      throw new ValidationError(
        `Account ${account.plan.full_name} (${String(account.ledger_type)}) cannot be placed under a ${String(refType(parent))} parent.`,
      );
    }
    parentOf.set(account.plan.key, parent);
    if ("qb_key" in parent) visit(resolved.get(parent.qb_key) as ResolvedAccount);
    ordered.push(account);
  }
  for (const account of resolved.values()) {
    if (account.action === "create") visit(account);
  }

  // --- Transactions ------------------------------------------------------------------------
  const { inserting, linkedDuplicates } = selectTransactions(plan, decisions);
  const { created, matched } = countAccounts(resolved);
  if (created + matched === 0 && inserting.length + linkedDuplicates.length === 0) {
    throw new ValidationError("There is nothing to import.");
  }

  let openingBalancesId: number | null = null;
  if (
    inserting.some((txn) => txn.lines.some((line) => line.account_key === OPENING_BALANCES_KEY))
  ) {
    const system = await repos.ledger.getSystemAccount("opening_balances");
    if (system === null) {
      throw new ValidationError("The opening_balances system account is missing.");
    }
    openingBalancesId = system.id;
  }

  function lineAccount(txn: QuickbooksTxnPlan, accountKey: string): QuickbooksAccountRef {
    if (accountKey === OPENING_BALANCES_KEY) return { account_id: openingBalancesId as number };
    const account = resolved.get(accountKey);
    if (account === undefined) {
      throw new ValidationError(`Transaction ${txn.key} uses unknown account ${accountKey}.`);
    }
    if (account.action === "skip") {
      throw new ValidationError(
        `Transaction ${txn.key} uses skipped account ${account.plan.full_name}.`,
      );
    }
    if (account.action === "create") return { qb_key: account.plan.key };
    return { account_id: postingId(account) };
  }

  const isOpeningBalanceTxn = (txn: QuickbooksTxnPlan) =>
    plan.mode === "opening_balances" ||
    txn.lines.some((line) => line.account_key === OPENING_BALANCES_KEY);

  for (const txn of inserting) {
    if (!isRealIsoDate(txn.date)) {
      throw new ValidationError(`Transaction ${txn.key} has an invalid date ${txn.date}.`);
    }
    if (txn.lines.length < 2) {
      throw new ValidationError(`Transaction ${txn.key} needs at least two lines.`);
    }
    let sum = 0;
    for (const line of txn.lines) {
      if (!Number.isSafeInteger(line.amount_cents)) {
        throw new ValidationError(`Transaction ${txn.key} has a non-integer amount.`);
      }
      sum += line.amount_cents;
      lineAccount(txn, line.account_key);
    }
    if (sum !== 0) {
      throw new ValidationError(`Transaction ${txn.key} is unbalanced by ${sum} cents.`);
    }
    if (isOpeningBalanceTxn(txn)) {
      for (const line of txn.lines) {
        if (line.account_key === OPENING_BALANCES_KEY) continue;
        const type = resolved.get(line.account_key)?.ledger_type ?? null;
        if (type !== "ASSET" && type !== "LIABILITY") {
          throw new ValidationError(
            `Opening balance ${txn.key} needs an ASSET or LIABILITY account, not ${String(type)}.`,
          );
        }
      }
    }
  }

  // --- Linked duplicates still touch a chosen existing account -------------------------------
  // A duplicate was found on a matched account; if the user then creates that account (or
  // matches another one), linking would leave the chosen account short this transaction.
  for (const dup of linkedDuplicates) {
    const existingTxn = await repos.ledger.getTransaction(dup.existing_transaction_id);
    const stillMatches =
      existingTxn !== null &&
      dup.txn.lines.some((line) => {
        const account = resolved.get(line.account_key);
        if (
          account === undefined ||
          (account.action !== "match" && account.action !== "already_imported") ||
          account.ledger_account_id === null
        ) {
          return false;
        }
        return existingTxn.splits.some(
          (split) =>
            split.account_id === account.ledger_account_id &&
            split.amount_cents === line.amount_cents,
        );
      });
    if (!stillMatches) {
      const label = `${dup.txn.date} ${dup.txn.description}`.trim();
      throw new ValidationError(
        `Possible duplicate ${label} can no longer be linked: its fin-app transaction is not on any account you chose for it. Choose Import for it.`,
      );
    }
  }

  // --- Payees ---------------------------------------------------------------------------------
  const payeePlans = new Map(plan.payees.map((payee) => [nameKey(payee.name), payee]));
  const payeesToCreate: { name: string }[] = [];
  const createdPayees = new Set<string>();
  function payeeRef(
    txn: QuickbooksTxnPlan,
  ): QuickbooksCommitInput["transactions"][number]["payee"] {
    if (txn.payee_name === null || txn.payee_name.trim() === "") return null;
    const payee = payeePlans.get(nameKey(txn.payee_name));
    if (payee === undefined) {
      throw new ValidationError(`Payee ${txn.payee_name} is missing from the plan.`);
    }
    if (payee.action === "reuse" && payee.payee_id !== null) return { payee_id: payee.payee_id };
    if (!createdPayees.has(nameKey(payee.name))) {
      createdPayees.add(nameKey(payee.name));
      payeesToCreate.push({ name: payee.name });
    }
    return { name: payee.name };
  }

  const transactions: QuickbooksCommitInput["transactions"] = inserting.map((txn) => ({
    txn_key: txn.key,
    date: txn.date,
    memo: txn.description === "" ? null : txn.description,
    check_number: txn.check_number ?? null,
    payee: payeeRef(txn),
    splits: txn.lines.map((line) => ({
      account: lineAccount(txn, line.account_key),
      amount_cents: line.amount_cents,
      memo: line.memo.trim() === "" ? null : line.memo,
    })),
  }));

  const input: QuickbooksCommitInput = {
    import: {
      mode: plan.mode,
      file_names: plan.file_names,
      accounts_created: created,
      accounts_matched: matched,
      transactions_imported: inserting.length,
      transactions_linked: linkedDuplicates.length,
    },
    accounts: ordered.map((account) => ({
      qb_key: account.plan.key,
      name: leafName(account.plan),
      type: account.ledger_type as AccountType,
      subtype: account.subtype,
      archived: account.plan.archived,
      parent: parentOf.get(account.plan.key) as QuickbooksAccountRef,
    })),
    account_links: [...resolved.values()]
      .filter((account) => account.action === "match" && account.ledger_account_id !== null)
      .map((account) => ({
        qb_key: account.plan.key,
        account_id: account.ledger_account_id as number,
      })),
    payees: payeesToCreate,
    transactions,
    duplicate_links: linkedDuplicates.map((dup) => ({
      txn_key: dup.txn.key,
      transaction_id: dup.existing_transaction_id,
    })),
    ...(options?.fail_after_statement_count === undefined
      ? {}
      : { fail_after_statement_count: options.fail_after_statement_count }),
  };

  const { import_id } = await repos.quickbooks.commitImport(input);
  return {
    import_id,
    accounts_created: created,
    accounts_matched: matched,
    transactions_imported: inserting.length,
    transactions_linked: linkedDuplicates.length,
    transactions_already_imported: plan.already_imported.length,
    not_importable: plan.not_importable.length,
    unparsed: plan.unparsed.length,
  };
}

/** The QuickBooks leaf name: the last colon-separated segment of the full name. */
function leafName(account: QuickbooksAccountPlan): string {
  const segments = account.full_name.split(":");
  const leaf = (segments[segments.length - 1] ?? "").trim();
  return leaf === "" ? account.full_name.trim() : leaf;
}
