/** Payments, deposit matching and receivables reporting (cash basis: ledger is only linked). */
import type {
  AgingBucket,
  AgingReport,
  CustomerBalance,
  DepositCandidate,
  DepositContext,
  InvoicePayment,
  InvoiceWithBalance,
  MatchOptions,
  MatchSuggestion,
  OpenInvoiceForMatch,
  PaymentRecordSource,
  ReceivablesSummary,
  UnlinkedPayment,
} from "./business-types";
import { listBusinesses, listCustomers } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { suggestMatches } from "./invoice-matching";
import { addDaysIso, diffDaysIso } from "./invoice-math";
import { issueWriteOffInTransaction, listInvoices } from "./invoices";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BUCKETS: AgingBucket[] = ["current", "1-30", "31-60", "61-90", "90+"];

function assertCents(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`${label} must be a positive integer number of cents`);
  }
}

function assertIsoDate(value: string, label: string): void {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) {
    throw new ValidationError(`${label} must be a YYYY-MM-DD date`);
  }
  addDaysIso(value, 0); // rejects impossible calendar dates
}

function emptyBuckets(): Record<AgingBucket, number> {
  return { current: 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
}

/** Issued, non-void invoices (not credit notes) that still owe money. */
export function isOpenInvoice(inv: InvoiceWithBalance): boolean {
  return inv.kind === "invoice" && inv.status === "sent" && inv.balance_cents > 0;
}

export function daysPastDue(inv: InvoiceWithBalance, today: string): number {
  const due = inv.due_date ?? inv.issue_date;
  return due === null ? 0 : diffDaysIso(due, today);
}

function bucketOf(days: number): AgingBucket {
  if (days <= 0) return "current";
  if (days <= 30) return "1-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  return "90+";
}

async function loadInvoices(repos: Repositories, businessId: number) {
  return listInvoices(repos, { business_id: businessId });
}

// ---------------------------------------------------------------- deposits

export async function listDepositCandidates(
  repos: Repositories,
  businessId: number,
  opts?: { from?: string; to?: string; includeIgnored?: boolean },
): Promise<DepositCandidate[]> {
  const rows = await repos.invoicePayments.listDeposits(businessId, {
    from: opts?.from,
    to: opts?.to,
  });
  return opts?.includeIgnored ? rows : rows.filter((row) => !row.ignored);
}

export async function suggestDepositMatches(
  repos: Repositories,
  businessId: number,
  opts?: MatchOptions,
): Promise<MatchSuggestion[]> {
  const [deposits, invoices, customers] = await Promise.all([
    listDepositCandidates(repos, businessId),
    loadInvoices(repos, businessId),
    listCustomers(repos, businessId, { includeArchived: true }),
  ]);
  const open: OpenInvoiceForMatch[] = invoices.filter(isOpenInvoice).map((inv) => ({
    invoice_id: inv.id,
    customer_id: inv.customer_id,
    number: inv.number,
    issue_date: inv.issue_date,
    due_date: inv.due_date,
    balance_cents: inv.balance_cents,
  }));
  return suggestMatches(deposits, open, customers, opts);
}

/**
 * The businesses a transaction is a deposit of: one entry per business from
 * `listDepositBusinesses`, each with that business's deposit row (ignored and fully spent deposits
 * included); `[]` when the transaction is not a business deposit.
 */
export async function findDepositContexts(
  repos: Repositories,
  transactionId: number,
): Promise<DepositContext[]> {
  const businesses = await repos.invoicePayments.listDepositBusinesses(transactionId);
  const contexts: DepositContext[] = [];
  for (const { business_id, business_name } of businesses) {
    const [deposit] = await repos.invoicePayments.listDeposits(business_id, {
      transactionId,
      includeSpent: true,
    });
    if (deposit) contexts.push({ business_id, business_name, deposit });
  }
  return contexts;
}

// ---------------------------------------------------------------- payments

interface Allocation {
  invoice_id: number;
  amount_cents: number;
}

/**
 * Validates `allocations` against one deposit (when given) and each invoice balance, summing
 * repeated invoices. Runs inside the caller's transaction.
 */
async function validateAllocations(
  tx: Repositories,
  transactionId: number | null,
  allocations: Allocation[],
): Promise<Map<number, number>> {
  if (allocations.length === 0) throw new ValidationError("at least one allocation is required");
  const perInvoice = new Map<number, number>();
  let total = 0;
  for (const allocation of allocations) {
    assertCents(allocation.amount_cents, "allocation amount");
    perInvoice.set(
      allocation.invoice_id,
      (perInvoice.get(allocation.invoice_id) ?? 0) + allocation.amount_cents,
    );
    total += allocation.amount_cents;
  }

  let businessId: number | null = null;
  for (const [invoiceId, amount] of perInvoice) {
    const inv = await tx.invoices.getInvoiceRow(invoiceId);
    if (!inv) throw new ValidationError(`invoice ${invoiceId} does not exist`);
    if (inv.kind !== "invoice") throw new ValidationError("credit notes cannot receive payments");
    if (inv.status === "void") throw new ValidationError(`invoice ${inv.number} is void`);
    if (inv.status !== "sent") throw new ValidationError("only issued invoices can be paid");
    if (businessId !== null && businessId !== inv.business_id) {
      throw new ValidationError("one deposit cannot pay invoices of different businesses");
    }
    businessId = inv.business_id;
    const balance = inv.total_cents - inv.paid_cents - inv.credited_cents;
    if (amount > balance) {
      throw new ValidationError(`allocation exceeds the balance of invoice ${inv.number}`);
    }
    if (
      transactionId !== null &&
      (await tx.invoicePayments.paymentExists(invoiceId, transactionId))
    ) {
      throw new ValidationError(`invoice ${inv.number} is already linked to this deposit`);
    }
  }

  if (transactionId !== null && businessId !== null) {
    const remaining = await depositRemaining(tx, businessId, transactionId);
    if (total > remaining) throw new ValidationError("allocations exceed the deposit remaining");
  }
  return perInvoice;
}

async function depositRemaining(
  tx: Repositories,
  businessId: number,
  transactionId: number,
): Promise<number> {
  const [deposit] = await tx.invoicePayments.listDeposits(businessId, {
    transactionId,
    includeSpent: true,
  });
  if (!deposit) {
    throw new ValidationError(`transaction ${transactionId} is not a deposit of this business`);
  }
  return deposit.remaining_cents;
}

async function insertAndLoad(
  tx: Repositories,
  row: {
    invoice_id: number;
    transaction_id: number | null;
    amount_cents: number;
    paid_date: string;
    source: PaymentRecordSource;
    note: string | null;
  },
): Promise<InvoicePayment> {
  const id = await tx.invoicePayments.insertPayment(row);
  const payment = await tx.invoicePayments.getPayment(id);
  if (!payment) throw new ValidationError("payment was not stored");
  return payment;
}

async function depositDate(tx: Repositories, businessId: number, transactionId: number) {
  const [deposit] = await tx.invoicePayments.listDeposits(businessId, {
    transactionId,
    includeSpent: true,
  });
  return deposit.date;
}

/**
 * Checks a suggestion's `fee_write_off` before anything is written: it targets an allocated
 * invoice, is a positive integer number of cents, and with that invoice's allocation exactly
 * closes its current balance.
 */
async function validateFeeWriteOff(
  tx: Repositories,
  perInvoice: Map<number, number>,
  fee: { invoice_id: number; amount_cents: number },
): Promise<void> {
  const allocated = perInvoice.get(fee.invoice_id);
  if (allocated === undefined) {
    throw new ValidationError("the fee write-off must be on one of the allocated invoices");
  }
  assertCents(fee.amount_cents, "fee write-off amount");
  const inv = await tx.invoices.getInvoiceRow(fee.invoice_id);
  if (!inv) throw new ValidationError(`invoice ${fee.invoice_id} does not exist`);
  const balance = inv.total_cents - inv.paid_cents - inv.credited_cents;
  if (allocated + fee.amount_cents !== balance) {
    throw new ValidationError(
      `allocation plus fee write-off must equal the balance of invoice ${inv.number}`,
    );
  }
}

/**
 * Links the suggestion's deposit to its invoices in one transaction, dated the deposit date. When
 * `suggestion.fee_write_off` is set, the shortfall is also written off on that invoice as a
 * "Processing fee" write-off credit note dated the deposit date, in the same transaction; any
 * failure rolls back the payments and the credit note.
 */
export function confirmMatch(
  repos: Repositories,
  suggestion: MatchSuggestion,
  opts?: { source?: "match" | "manual" },
): Promise<void> {
  const source = opts?.source ?? "match";
  if (source !== "match" && source !== "manual") {
    return Promise.reject(new ValidationError(`unsupported payment source: ${String(source)}`));
  }
  const fee = suggestion.fee_write_off;
  return repos.withTransaction(async (tx) => {
    const perInvoice = await validateAllocations(
      tx,
      suggestion.transaction_id,
      suggestion.allocations,
    );
    if (fee !== undefined) await validateFeeWriteOff(tx, perInvoice, fee);
    const first = await tx.invoices.getInvoiceRow([...perInvoice.keys()][0]);
    const paidDate = await depositDate(tx, first?.business_id as number, suggestion.transaction_id);
    for (const [invoiceId, amount] of perInvoice) {
      await tx.invoicePayments.insertPayment({
        invoice_id: invoiceId,
        transaction_id: suggestion.transaction_id,
        amount_cents: amount,
        paid_date: paidDate,
        source,
        note: null,
      });
    }
    if (fee !== undefined) {
      await issueWriteOffInTransaction(
        tx,
        fee.invoice_id,
        fee.amount_cents,
        "Processing fee",
        paidDate,
      );
    }
  });
}

export function linkPaymentToDeposit(
  repos: Repositories,
  invoiceId: number,
  transactionId: number,
  amountCents: number,
): Promise<InvoicePayment> {
  return repos.withTransaction(async (tx) => {
    await validateAllocations(tx, transactionId, [
      { invoice_id: invoiceId, amount_cents: amountCents },
    ]);
    const inv = await tx.invoices.getInvoiceRow(invoiceId);
    const paidDate = await depositDate(tx, inv?.business_id as number, transactionId);
    return insertAndLoad(tx, {
      invoice_id: invoiceId,
      transaction_id: transactionId,
      amount_cents: amountCents,
      paid_date: paidDate,
      source: "match",
      note: null,
    });
  });
}

export function recordManualPayment(
  repos: Repositories,
  invoiceId: number,
  input: { amount_cents: number; paid_date: string; note?: string },
): Promise<InvoicePayment> {
  return repos.withTransaction(async (tx) => {
    assertIsoDate(input.paid_date, "paid date");
    await validateAllocations(tx, null, [
      { invoice_id: invoiceId, amount_cents: input.amount_cents },
    ]);
    return insertAndLoad(tx, {
      invoice_id: invoiceId,
      transaction_id: null,
      amount_cents: input.amount_cents,
      paid_date: input.paid_date,
      source: "manual",
      note: input.note ?? null,
    });
  });
}

export function recordImportedPayment(
  repos: Repositories,
  invoiceId: number,
  input: { amount_cents: number; paid_date: string; transaction_id: number | null },
): Promise<InvoicePayment> {
  return repos.withTransaction(async (tx) => {
    assertIsoDate(input.paid_date, "paid date");
    await validateAllocations(tx, input.transaction_id, [
      { invoice_id: invoiceId, amount_cents: input.amount_cents },
    ]);
    return insertAndLoad(tx, {
      invoice_id: invoiceId,
      transaction_id: input.transaction_id,
      amount_cents: input.amount_cents,
      paid_date: input.paid_date,
      source: "tracker_import",
      note: null,
    });
  });
}

async function requirePayment(tx: Repositories, paymentId: number): Promise<InvoicePayment> {
  const payment = await tx.invoicePayments.getPayment(paymentId);
  if (!payment) throw new ValidationError(`payment ${paymentId} does not exist`);
  return payment;
}

export function linkExistingPayment(
  repos: Repositories,
  paymentId: number,
  transactionId: number,
): Promise<InvoicePayment> {
  return repos.withTransaction(async (tx) => {
    const payment = await requirePayment(tx, paymentId);
    if (payment.transaction_id !== null) {
      throw new ValidationError("payment is already linked to a deposit");
    }
    const inv = await tx.invoices.getInvoiceRow(payment.invoice_id);
    if (!inv) throw new ValidationError(`invoice ${payment.invoice_id} does not exist`);
    if (await tx.invoicePayments.paymentExists(inv.id, transactionId)) {
      throw new ValidationError(`invoice ${inv.number} is already linked to this deposit`);
    }
    const remaining = await depositRemaining(tx, inv.business_id, transactionId);
    if (payment.amount_cents > remaining) {
      throw new ValidationError("payment exceeds the deposit remaining");
    }
    await tx.invoicePayments.setPaymentTransaction(paymentId, transactionId);
    return requirePayment(tx, paymentId);
  });
}

/** Sets transaction_id NULL and keeps the payment. */
export function unlinkPayment(repos: Repositories, paymentId: number): Promise<void> {
  return repos.withTransaction(async (tx) => {
    await requirePayment(tx, paymentId);
    await tx.invoicePayments.setPaymentTransaction(paymentId, null);
  });
}

export function deleteInvoicePayment(repos: Repositories, paymentId: number): Promise<void> {
  return repos.withTransaction(async (tx) => {
    await requirePayment(tx, paymentId);
    await tx.invoicePayments.deletePayment(paymentId);
  });
}

export function listUnlinkedPayments(
  repos: Repositories,
  businessId: number,
): Promise<UnlinkedPayment[]> {
  return repos.invoicePayments.listUnlinkedPayments(businessId);
}

export function ignoreDeposit(
  repos: Repositories,
  transactionId: number,
  reason?: string,
): Promise<void> {
  return repos.withTransaction(async (tx) => {
    if (!(await tx.invoicePayments.transactionExists(transactionId))) {
      throw new ValidationError(`transaction ${transactionId} does not exist`);
    }
    await tx.invoicePayments.upsertIgnore(transactionId, reason?.trim() || null);
  });
}

export function unignoreDeposit(repos: Repositories, transactionId: number): Promise<void> {
  return repos.invoicePayments.deleteIgnore(transactionId);
}

// ---------------------------------------------------------------- reports

export async function agingReport(
  repos: Repositories,
  businessId: number,
  today: string,
): Promise<AgingReport> {
  const open = (await loadInvoices(repos, businessId)).filter(isOpenInvoice);
  const totals = emptyBuckets();
  const byCustomer = new Map<number, AgingReport["customers"][number]>();
  for (const inv of open) {
    const bucket = bucketOf(daysPastDue(inv, today));
    totals[bucket] += inv.balance_cents;
    const row = byCustomer.get(inv.customer_id) ?? {
      customer_id: inv.customer_id,
      customer_name: inv.customer_name,
      buckets: emptyBuckets(),
      total_cents: 0,
    };
    row.buckets[bucket] += inv.balance_cents;
    row.total_cents += inv.balance_cents;
    byCustomer.set(inv.customer_id, row);
  }
  const customers = [...byCustomer.values()].sort((a, b) =>
    a.customer_name.localeCompare(b.customer_name),
  );
  return {
    totals: Object.fromEntries(BUCKETS.map((b) => [b, totals[b]])) as AgingReport["totals"],
    customers,
  };
}

export async function customerBalances(
  repos: Repositories,
  businessId: number,
  today: string,
): Promise<CustomerBalance[]> {
  const issued = (await loadInvoices(repos, businessId)).filter(
    (inv) => inv.kind === "invoice" && inv.status === "sent",
  );
  const rows = new Map<number, CustomerBalance>();
  for (const inv of issued) {
    const row = rows.get(inv.customer_id) ?? {
      customer_id: inv.customer_id,
      customer_name: inv.customer_name,
      invoiced_cents: 0,
      credited_cents: 0,
      paid_cents: 0,
      open_cents: 0,
      overdue_cents: 0,
      oldest_open_issue_date: null,
    };
    row.invoiced_cents += inv.total_cents;
    row.credited_cents += inv.credited_cents;
    row.paid_cents += inv.paid_cents;
    if (inv.balance_cents > 0) {
      row.open_cents += inv.balance_cents;
      if (daysPastDue(inv, today) > 0) row.overdue_cents += inv.balance_cents;
      if (
        inv.issue_date !== null &&
        (row.oldest_open_issue_date === null || inv.issue_date < row.oldest_open_issue_date)
      ) {
        row.oldest_open_issue_date = inv.issue_date;
      }
    }
    rows.set(inv.customer_id, row);
  }
  return [...rows.values()].sort((a, b) => a.customer_name.localeCompare(b.customer_name));
}

/**
 * Receivables totals for one business, or for every non-archived business when `businessId` is
 * null. An explicit id is summarized whether or not that business is archived.
 */
export async function receivablesSummary(
  repos: Repositories,
  businessId: number | null,
  today: string,
): Promise<ReceivablesSummary> {
  const businessIds =
    businessId === null ? (await listBusinesses(repos)).map((b) => b.id) : [businessId];
  const summary: ReceivablesSummary = {
    open_count: 0,
    open_cents: 0,
    overdue_count: 0,
    overdue_cents: 0,
    unmatched_deposit_count: 0,
    unmatched_deposit_cents: 0,
    unlinked_payment_count: 0,
    unlinked_payment_cents: 0,
  };
  const seenDeposits = new Set<number>();
  for (const id of businessIds) {
    const invoices = await loadInvoices(repos, id);
    for (const inv of invoices.filter(isOpenInvoice)) {
      summary.open_count += 1;
      summary.open_cents += inv.balance_cents;
      if (daysPastDue(inv, today) > 0) {
        summary.overdue_count += 1;
        summary.overdue_cents += inv.balance_cents;
      }
    }
    // An account shared by two businesses must count its deposits once.
    // Deposits long before the first issued invoice are noise; allow 180 days for prepayments.
    const dates = invoices
      .filter((inv) => inv.status !== "draft" && inv.issue_date !== null)
      .map((inv) => inv.issue_date as string);
    const earliest = dates.length === 0 ? null : dates.reduce((a, b) => (b < a ? b : a));
    const from = earliest === null ? undefined : addDaysIso(earliest, -180);
    for (const dep of await listDepositCandidates(repos, id, { from })) {
      if (seenDeposits.has(dep.transaction_id)) continue;
      seenDeposits.add(dep.transaction_id);
      summary.unmatched_deposit_count += 1;
      summary.unmatched_deposit_cents += dep.remaining_cents;
    }
    for (const payment of await repos.invoicePayments.listUnlinkedPayments(id)) {
      summary.unlinked_payment_count += 1;
      summary.unlinked_payment_cents += payment.amount_cents;
    }
  }
  return summary;
}
