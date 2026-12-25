/**
 * Business profit and loss and expense reports built from attributed splits and invoice
 * totals, plus validated wrappers for attribution settings. Money is integer cents; no SQL
 * here (see `repositories/business-finance.ts`).
 */
import type { BusinessReportTable } from "./business-reports";
import type {
  AccountingBasis,
  AttributedSplitRow,
  CategoryBusinessChoice,
  CategoryBusinessRow,
  TransactionBusinessInfo,
} from "./business-finance-types";
import { getBusiness } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";

export interface FinanceMonth {
  month: string; // "YYYY-MM"
  income_cents: number;
  expense_cents: number;
  profit_cents: number;
}
export interface FinanceGroup {
  key: string;
  label: string;
  total_cents: number;
  transaction_count: number;
}
export interface IncomeLine {
  key: "invoices" | "unapplied_deposits" | `account:${number}` | "uncategorized_income";
  label: string;
  account_id: number | null;
  total_cents: number;
}
export interface ExpenseCategory {
  account_id: number;
  label: string;
  is_uncategorized: boolean;
  total_cents: number;
  transaction_count: number;
}
export interface ProfitLossReport {
  business_id: number;
  year: number;
  basis: AccountingBasis;
  months: FinanceMonth[]; // always 12
  income: IncomeLine[];
  expenses: ExpenseCategory[]; // sorted by total desc, then label
  income_cents: number;
  expense_cents: number;
  profit_cents: number;
  sales_tax_cents: number; // included in income, informational
  unlinked_payments: { count: number; total_cents: number };
  has_business_accounts: boolean;
  /** A category rule points to this business. */
  has_business_categories: boolean;
}
export interface BusinessExpenseRow {
  transaction_id: number;
  date: string;
  payee_label: string;
  category_label: string;
  memo: string | null;
  check_number: string | null;
  amount_cents: number;
  source: "override" | "category" | "account";
}
export interface BusinessExpenseReport {
  year: number;
  by_category: ExpenseCategory[];
  by_payee: FinanceGroup[];
  rows: BusinessExpenseRow[];
  total_cents: number;
}

function assertYear(year: number): void {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) {
    throw new ValidationError("year must be an integer between 1900 and 2200");
  }
}

async function requireBusiness(repos: Repositories, businessId: number): Promise<void> {
  if (!(await getBusiness(repos, businessId))) {
    throw new ValidationError(`business ${businessId} does not exist`);
  }
}

const sum = (values: number[]): number => values.reduce((acc, v) => acc + v, 0);

const byTotalThenLabel = (
  a: { total_cents: number; label: string },
  b: { total_cents: number; label: string },
): number => b.total_cents - a.total_cents || a.label.localeCompare(b.label);

/** Full account path ("Root:Parent:Name") for every account id. */
/**
 * Account labels for the business reports and category lists: the path from the top category
 * down, without the system root ("Expenses", "Income"), which every row would repeat; the
 * report's own section already says which side a row is on. A root account itself keeps its name.
 */
async function accountPaths(repos: Repositories): Promise<Map<number, string>> {
  const accounts = await repos.ledger.listAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const paths = new Map<number, string>();
  for (const account of accounts) {
    const names: string[] = [];
    const seen = new Set<number>();
    let current: typeof account | undefined = account;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (current !== account && current.system_role?.startsWith("root_")) break;
      names.unshift(current.name);
      current = current.parent_id === null ? undefined : byId.get(current.parent_id);
    }
    paths.set(account.id, names.join(":"));
  }
  return paths;
}

function expenseSplits(rows: AttributedSplitRow[]): AttributedSplitRow[] {
  // Expenses are debit-positive splits on EXPENSE accounts; credits on Uncategorized are money in.
  return rows.filter(
    (r) => r.account_type === "EXPENSE" && !(r.is_uncategorized && r.amount_cents < 0),
  );
}

function categories(rows: AttributedSplitRow[], paths: Map<number, string>): ExpenseCategory[] {
  const map = new Map<number, ExpenseCategory & { txns: Set<number> }>();
  for (const r of expenseSplits(rows)) {
    let c = map.get(r.account_id);
    if (!c) {
      c = {
        account_id: r.account_id,
        label: paths.get(r.account_id) ?? `Account ${r.account_id}`,
        is_uncategorized: r.is_uncategorized,
        total_cents: 0,
        transaction_count: 0,
        txns: new Set(),
      };
      map.set(r.account_id, c);
    }
    c.total_cents += r.amount_cents;
    c.txns.add(r.transaction_id);
  }
  return [...map.values()]
    .map(({ txns, ...c }) => ({ ...c, transaction_count: txns.size }))
    .sort(byTotalThenLabel);
}

export async function businessProfitLoss(
  repos: Repositories,
  businessId: number,
  opts: { year: number; basis: AccountingBasis },
): Promise<ProfitLossReport> {
  const { year, basis } = opts;
  assertYear(year);
  await requireBusiness(repos, businessId);
  const f = repos.businessFinance;
  const [rows, invoiceRows, unlinked, accounts, paths, hasCategories] = await Promise.all([
    f.listAttributedSplits(businessId, year),
    basis === "cash"
      ? f.listCollectedByMonth(businessId, year)
      : f.listInvoicedByMonth(businessId, year),
    f.countUnlinkedPayments(businessId, year),
    f.listBusinessAccounts(businessId),
    accountPaths(repos),
    f.hasCategoryRules(businessId),
  ]);

  const months: FinanceMonth[] = [];
  for (let m = 1; m <= 12; m += 1) {
    months.push({
      month: `${year}-${String(m).padStart(2, "0")}`,
      income_cents: 0,
      expense_cents: 0,
      profit_cents: 0,
    });
  }
  const monthOf = (key: string): FinanceMonth | undefined => months.find((x) => x.month === key);

  const lines = new Map<IncomeLine["key"], IncomeLine>();
  const addLine = (
    key: IncomeLine["key"],
    label: string,
    accountId: number | null,
    cents: number,
    month: string,
  ): void => {
    let line = lines.get(key);
    if (!line) {
      line = { key, label, account_id: accountId, total_cents: 0 };
      lines.set(key, line);
    }
    line.total_cents += cents;
    const target = monthOf(month);
    if (target) target.income_cents += cents;
  };

  let salesTax = 0;
  for (const r of invoiceRows) {
    addLine("invoices", "Invoices", null, r.total_cents, r.month);
    salesTax += r.tax_cents;
  }

  // Money in, per transaction: credits on income accounts and on Uncategorized.
  const byTxn = new Map<number, AttributedSplitRow[]>();
  for (const r of rows) {
    if (r.account_type === "INCOME" || (r.account_type === "EXPENSE" && r.is_uncategorized)) {
      byTxn.set(r.transaction_id, [...(byTxn.get(r.transaction_id) ?? []), r]);
    }
  }
  for (const splits of byTxn.values()) {
    const linked = splits[0].linked_invoice_cents;
    const month = splits[0].date.slice(0, 7);
    let credits = 0;
    for (const s of splits) {
      const incomeCents = -s.amount_cents; // credit-positive
      if (s.account_type === "INCOME") {
        if (incomeCents < 0 || linked === 0) {
          // Debits always reduce the line; unlinked credits count on their own account.
          addLine(
            `account:${s.account_id}`,
            paths.get(s.account_id) ?? `Account ${s.account_id}`,
            s.account_id,
            incomeCents,
            month,
          );
        }
        if (incomeCents > 0) credits += incomeCents;
      } else if (incomeCents > 0) {
        if (linked === 0) {
          addLine("uncategorized_income", "Uncategorized income", null, incomeCents, month);
        }
        credits += incomeCents;
      }
    }
    if (linked > 0 && credits > linked) {
      addLine("unapplied_deposits", "Unapplied deposits", null, credits - linked, month);
    }
  }

  const expenses = categories(rows, paths);
  for (const r of expenseSplits(rows)) {
    const target = monthOf(r.date.slice(0, 7));
    if (target) target.expense_cents += r.amount_cents;
  }
  for (const m of months) m.profit_cents = m.income_cents - m.expense_cents;

  const income = [...lines.values()].sort(byTotalThenLabel);
  const incomeCents = sum(income.map((l) => l.total_cents));
  const expenseCents = sum(expenses.map((c) => c.total_cents));
  return {
    business_id: businessId,
    year,
    basis,
    months,
    income,
    expenses,
    income_cents: incomeCents,
    expense_cents: expenseCents,
    profit_cents: incomeCents - expenseCents,
    sales_tax_cents: salesTax,
    unlinked_payments: { count: unlinked.count, total_cents: unlinked.total_cents },
    has_business_accounts: accounts.length > 0,
    has_business_categories: hasCategories,
  };
}

export async function businessExpenseReport(
  repos: Repositories,
  businessId: number,
  year: number,
): Promise<BusinessExpenseReport> {
  assertYear(year);
  await requireBusiness(repos, businessId);
  const [all, paths] = await Promise.all([
    repos.businessFinance.listAttributedSplits(businessId, year),
    accountPaths(repos),
  ]);
  const splits = expenseSplits(all);
  const rows: BusinessExpenseRow[] = splits.map((r) => ({
    transaction_id: r.transaction_id,
    date: r.date,
    payee_label: r.payee_name ?? "No payee",
    category_label: paths.get(r.account_id) ?? `Account ${r.account_id}`,
    memo: r.memo,
    check_number: r.check_number,
    amount_cents: r.amount_cents,
    source: r.source,
  }));

  const groups = new Map<string, FinanceGroup & { txns: Set<number> }>();
  for (const r of splits) {
    const key = r.payee_id === null ? "none" : `payee:${r.payee_id}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        label: r.payee_name ?? "No payee",
        total_cents: 0,
        transaction_count: 0,
        txns: new Set(),
      };
      groups.set(key, g);
    }
    g.total_cents += r.amount_cents;
    g.txns.add(r.transaction_id);
  }
  const by_payee = [...groups.values()]
    .map(({ txns, ...g }) => ({ ...g, transaction_count: txns.size }))
    .sort(byTotalThenLabel);

  return {
    year,
    by_category: categories(all, paths),
    by_payee,
    rows,
    total_cents: sum(rows.map((r) => r.amount_cents)),
  };
}

export async function getTransactionBusiness(
  repos: Repositories,
  transactionId: number,
): Promise<TransactionBusinessInfo> {
  const info = await repos.businessFinance.getTransactionBusiness(transactionId);
  if (!info) throw new ValidationError(`transaction ${transactionId} does not exist`);
  return info;
}

export async function setTransactionBusiness(
  repos: Repositories,
  transactionId: number,
  choice: "auto" | "none" | number,
): Promise<void> {
  await getTransactionBusiness(repos, transactionId);
  if (typeof choice === "number") await requireBusiness(repos, choice);
  const value = choice === "auto" ? undefined : choice === "none" ? null : choice;
  await repos.businessFinance.setTransactionOverride(transactionId, value);
}

export async function listBusinessAccounts(
  repos: Repositories,
  businessId: number,
): Promise<number[]> {
  await requireBusiness(repos, businessId);
  return repos.businessFinance.listBusinessAccounts(businessId);
}

export async function setBusinessAccounts(
  repos: Repositories,
  businessId: number,
  accountIds: number[],
): Promise<void> {
  await requireBusiness(repos, businessId);
  for (const id of new Set(accountIds)) {
    const account = await repos.ledger.getAccount(id);
    if (!account) throw new ValidationError(`account ${id} does not exist`);
    if (account.type !== "ASSET" && account.type !== "LIABILITY") {
      throw new ValidationError(`account "${account.name}" must be an asset or liability account`);
    }
    if (account.placeholder) {
      throw new ValidationError(`account "${account.name}" is a placeholder`);
    }
  }
  await repos.businessFinance.setBusinessAccounts(businessId, accountIds);
}

const WHOLE_WORD_BUSINESS = /\bbusiness\b/i;

/** Every expense category (Uncategorized excluded) in tree order with its business setting. */
export async function listCategoryBusiness(repos: Repositories): Promise<CategoryBusinessRow[]> {
  const [accounts, rules, paths] = await Promise.all([
    repos.ledger.listAccounts(),
    repos.businessFinance.listCategoryRules(),
    accountPaths(repos),
  ]);
  const ruleOf = new Map(rules.map((r) => [r.account_id, r.business_id]));
  const children = new Map<number | null, typeof accounts>();
  for (const a of accounts) {
    const list = children.get(a.parent_id) ?? [];
    list.push(a);
    children.set(a.parent_id, list);
  }
  const toChoice = (businessId: number | null): CategoryBusinessChoice =>
    businessId === null ? "never" : businessId;
  const out: CategoryBusinessRow[] = [];
  const visit = (
    parent: number | null,
    depth: number,
    inherited: { effective: CategoryBusinessChoice; from: number } | null,
    suggestedAbove: boolean,
  ): void => {
    const list = [...(children.get(parent) ?? [])].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id - b.id,
    );
    for (const a of list) {
      if (a.type !== "EXPENSE") continue;
      if (a.system_role === "uncategorized") {
        // Not a row itself, but its sub-categories are.
        visit(a.id, depth, inherited, suggestedAbove);
        continue;
      }
      const hasRule = ruleOf.has(a.id);
      const choice: CategoryBusinessChoice = hasRule ? toChoice(ruleOf.get(a.id) ?? null) : "auto";
      const next = hasRule ? { effective: choice, from: a.id } : inherited;
      const effective = next ? next.effective : "auto";
      const suggested = !suggestedAbove && effective === "auto" && WHOLE_WORD_BUSINESS.test(a.name);
      out.push({
        account_id: a.id,
        parent_id: a.parent_id,
        name: a.name,
        path: paths.get(a.id) ?? a.name,
        depth,
        archived: a.archived,
        choice,
        effective,
        inherited_from: !hasRule && inherited ? inherited.from : null,
        suggested,
      });
      visit(a.id, depth + 1, next, suggestedAbove || suggested);
    }
  };
  visit(null, 0, null, false);
  return out;
}

/** Set the business choice of expense categories; validates all, then writes in one batch. */
export async function setCategoryBusiness(
  repos: Repositories,
  changes: readonly { account_id: number; choice: CategoryBusinessChoice }[],
): Promise<void> {
  const seen = new Set<number>();
  const writes: { account_id: number; business_id: number | null | undefined }[] = [];
  for (const c of changes) {
    if (seen.has(c.account_id)) {
      throw new ValidationError(`account ${c.account_id} is set twice`);
    }
    seen.add(c.account_id);
    const account = await repos.ledger.getAccount(c.account_id);
    if (!account) throw new ValidationError(`account ${c.account_id} does not exist`);
    if (account.type !== "EXPENSE") {
      throw new ValidationError(`account "${account.name}" is not an expense category`);
    }
    if (account.system_role === "uncategorized") {
      throw new ValidationError(`account "${account.name}" cannot have a business setting`);
    }
    if (typeof c.choice === "number") await requireBusiness(repos, c.choice);
    writes.push({
      account_id: c.account_id,
      business_id: c.choice === "auto" ? undefined : c.choice === "never" ? null : c.choice,
    });
  }
  await repos.businessFinance.setCategoryRules(writes);
}

export async function businessActivityYears(
  repos: Repositories,
  businessId: number,
): Promise<number[]> {
  await requireBusiness(repos, businessId);
  return repos.businessFinance.listActivityYears(businessId);
}

const text = (value: string) => ({ kind: "text", value }) as const;
const cents = (amountCents: number) => ({ kind: "cents", amountCents }) as const;

export function profitLossTable(report: ProfitLossReport): BusinessReportTable {
  const rows: BusinessReportTable["rows"] = [];
  for (const l of report.income)
    rows.push({ cells: [text("Income"), text(l.label), cents(l.total_cents)] });
  rows.push({ cells: [text("Income"), text("Total income"), cents(report.income_cents)] });
  for (const c of report.expenses)
    rows.push({ cells: [text("Expense"), text(c.label), cents(c.total_cents)] });
  rows.push({ cells: [text("Expense"), text("Total expenses"), cents(report.expense_cents)] });
  rows.push({ cells: [text("Profit"), text("Profit"), cents(report.profit_cents)] });
  return {
    sheetName: `Profit and loss ${report.year}`,
    headers: ["Section", "Line", "Amount"],
    rows,
  };
}

export function businessExpensesTable(report: BusinessExpenseReport): BusinessReportTable {
  const rows: BusinessReportTable["rows"] = report.rows.map((r) => ({
    cells: [
      { kind: "date", iso: r.date },
      text(r.payee_label),
      text(r.category_label),
      text(r.memo ?? ""),
      text(r.check_number ?? ""),
      cents(r.amount_cents),
    ],
  }));
  rows.push({
    cells: [text(""), text("Total"), text(""), text(""), text(""), cents(report.total_cents)],
  });
  return {
    sheetName: `Expenses ${report.year}`,
    headers: ["Date", "Payee", "Category", "Memo", "Check number", "Amount"],
    rows,
  };
}
