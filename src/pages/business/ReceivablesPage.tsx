/**
 * Receivables: open and overdue totals, aging buckets, overdue invoices and per-customer
 * balances for the active business. Read-only; all data comes from `src/core`.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  Button,
  Card,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  PageHeader,
  StatCard,
  type DataTableColumn,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import {
  agingReport,
  buildReminderEmail,
  createLateFeeInvoice,
  customerBalances,
  daysPastDue,
  formatLocalIsoDate,
  isOpenInvoice,
  lastReminderByInvoice,
  listInvoices,
  receivablesSummary,
  recordReminder,
  suggestLateFees,
  type AgingBucket,
  type AgingReport,
  type CustomerBalance,
  type InvoiceReminder,
  type InvoiceWithBalance,
  type LateFeeSuggestion,
  type ReceivablesSummary,
} from "../../core";
import type { BusinessPageProps } from "../../modules/business/page-props";
import { BusinessPicker } from "./BusinessPicker";
import {
  archiveCustomerStatement,
  generateInvoiceDocuments,
  useEmailReview,
} from "./use-email-review";

const BUCKETS: AgingBucket[] = ["current", "1-30", "31-60", "61-90", "90+"];
const BUCKET_LABELS: Record<AgingBucket, string> = {
  current: "Current",
  "1-30": "1-30",
  "31-60": "31-60",
  "61-90": "61-90",
  "90+": "90+",
};

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface OverdueRow {
  invoice: InvoiceWithBalance;
  daysOverdue: number;
}

interface AgingRow {
  key: string;
  name: string;
  buckets: Record<AgingBucket, number>;
  total: number;
}

interface ReceivablesData {
  summary: ReceivablesSummary;
  aging: AgingReport;
  overdue: OverdueRow[];
  balances: CustomerBalance[];
  reminders: Map<number, InvoiceReminder>;
  suggestions: LateFeeSuggestion[];
}

interface PageNotice {
  text: string;
  path?: string;
}

export function ReceivablesPage({ repos, onOpenPage }: BusinessPageProps) {
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [data, setData] = useState<ReceivablesData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  /** A success notice waits here until the reload that follows the action commits. */
  const pendingNotice = useRef<PageNotice | null>(null);

  const emailReview = useEmailReview({
    onDone: (text) => {
      setError(null);
      setNotice(null);
      pendingNotice.current = { text };
      setTick((n) => n + 1);
    },
    onChanged: () => setTick((n) => n + 1),
    onError: (message) => {
      setNotice(null);
      setError(message);
    },
    onOpenSettings: () =>
      onOpenPage("business-settings", {
        businessTab: "email",
        businessId: businessId ?? undefined,
      }),
  });

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const today = formatLocalIsoDate(new Date());
        const [summary, aging, balances, invoices] = await Promise.all([
          receivablesSummary(repos, businessId, today),
          agingReport(repos, businessId, today),
          customerBalances(repos, businessId, today),
          listInvoices(repos, { business_id: businessId }),
        ]);
        if (cancelled) return;
        const overdue = invoices
          .filter(isOpenInvoice)
          .map((invoice) => ({ invoice, daysOverdue: daysPastDue(invoice, today) }))
          .filter((row) => row.daysOverdue > 0)
          .sort((a, b) => b.daysOverdue - a.daysOverdue || a.invoice.id - b.invoice.id);
        const [reminders, suggestions] = await Promise.all([
          lastReminderByInvoice(
            repos,
            overdue.map((r) => r.invoice.id),
          ),
          suggestLateFees(repos, businessId, today),
        ]);
        if (cancelled) return;
        setData({ summary, aging, overdue, balances, reminders, suggestions });
        setError(null);
        setNotice(pendingNotice.current);
        pendingNotice.current = null;
      } catch (e) {
        if (cancelled) return;
        pendingNotice.current = null;
        setNotice(null);
        setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, tick]);

  /** Runs an action; success reloads and the notice follows the reload, failure shows the error. */
  async function run(action: () => Promise<PageNotice>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      pendingNotice.current = await action();
      setTick((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function remind(invoice: InvoiceWithBalance) {
    const today = formatLocalIsoDate(new Date());
    const label = invoice.number ?? `draft #${invoice.id}`;
    void emailReview.start({
      businessId: invoice.business_id,
      title: `Send reminder for ${label}`,
      load: () => buildReminderEmail(repos, invoice.id, today),
      prepare: async () => {
        const { pdf } = await generateInvoiceDocuments(repos, invoice.id, today);
        if (!pdf) throw new Error("The PDF could not be made, so nothing was sent.");
        return [pdf];
      },
      record: () => recordReminder(repos, invoice.id, today).then(() => undefined),
      notices: {
        sent: (to) => `Reminder sent with Outlook to ${to} for ${label}.`,
        mail: () => `Reminder email opened for ${label}.`,
      },
    });
  }

  function createFee(suggestion: LateFeeSuggestion) {
    void run(async () => {
      const today = formatLocalIsoDate(new Date());
      const fee = await createLateFeeInvoice(repos, suggestion.invoice_id, today);
      return { text: `Created late-fee invoice ${fee.number ?? `draft #${fee.id}`}.` };
    });
  }

  function statement(customerId: number, customerName: string) {
    void run(async () => {
      const today = formatLocalIsoDate(new Date());
      const file = await archiveCustomerStatement(repos, customerId, customerName, today);
      if (file.deduplicated)
        return { text: "Statement already archived.", path: file.archivedPath };
      return { text: `Statement archived: ${file.archivedPath}`, path: file.archivedPath };
    });
  }

  async function reveal(path: string) {
    try {
      await revealItemInDir(path);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const agingRows = useMemo<AgingRow[]>(() => {
    if (data === null) return [];
    const total = BUCKETS.reduce((sum, b) => sum + data.aging.totals[b], 0);
    if (total === 0 && data.aging.customers.length === 0) return [];
    return [
      ...data.aging.customers.map((c) => ({
        key: `c${c.customer_id}`,
        name: c.customer_name,
        buckets: c.buckets,
        total: c.total_cents,
      })),
      { key: "total", name: "Total", buckets: data.aging.totals, total },
    ];
  }, [data]);

  function invoiceLink(inv: InvoiceWithBalance) {
    const label = inv.number ?? `Invoice ${inv.id}`;
    return (
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Open invoice ${label}`}
        onClick={() => onOpenPage("invoices", { invoiceId: inv.id })}
      >
        {label}
      </Button>
    );
  }

  const agingColumns: Array<DataTableColumn<AgingRow>> = [
    { id: "customer", header: "Customer", cell: (r) => r.name },
    ...BUCKETS.map<DataTableColumn<AgingRow>>((b) => ({
      id: b,
      header: BUCKET_LABELS[b],
      align: "end",
      cell: (r) => <Money cents={r.buckets[b]} tone="none" />,
    })),
    {
      id: "total",
      header: "Total",
      align: "end",
      cell: (r) => <Money cents={r.total} tone="none" />,
    },
  ];

  const overdueColumns: Array<DataTableColumn<OverdueRow>> = [
    { id: "number", header: "Invoice", cell: (r) => invoiceLink(r.invoice) },
    { id: "customer", header: "Customer", cell: (r) => r.invoice.customer_name },
    {
      id: "due",
      header: "Due date",
      cell: (r) => r.invoice.due_date ?? r.invoice.issue_date ?? "",
    },
    { id: "days", header: "Days overdue", align: "end", cell: (r) => r.daysOverdue },
    {
      id: "balance",
      header: "Balance",
      align: "end",
      cell: (r) => <Money cents={r.invoice.balance_cents} tone="none" />,
    },
    {
      id: "reminded",
      header: "Last reminded",
      cell: (r) => data?.reminders.get(r.invoice.id)?.reminded_at ?? "Never",
    },
    {
      id: "actions",
      header: "Actions",
      cell: (r) =>
        isOpenInvoice(r.invoice) ? (
          <Button
            size="sm"
            disabled={busy || emailReview.starting}
            aria-label={`Remind ${r.invoice.number ?? `draft #${r.invoice.id}`}`}
            onClick={() => remind(r.invoice)}
          >
            Remind
          </Button>
        ) : null,
    },
  ];

  const balanceColumns: Array<DataTableColumn<CustomerBalance>> = [
    { id: "customer", header: "Customer", cell: (b) => b.customer_name },
    {
      id: "invoiced",
      header: "Invoiced",
      align: "end",
      cell: (b) => <Money cents={b.invoiced_cents} tone="none" />,
    },
    {
      id: "credited",
      header: "Credited",
      align: "end",
      cell: (b) => <Money cents={b.credited_cents} tone="none" />,
    },
    {
      id: "paid",
      header: "Paid",
      align: "end",
      cell: (b) => <Money cents={b.paid_cents} tone="none" />,
    },
    {
      id: "open",
      header: "Open",
      align: "end",
      cell: (b) => <Money cents={b.open_cents} tone="none" />,
    },
    {
      id: "overdue",
      header: "Overdue",
      align: "end",
      cell: (b) => <Money cents={b.overdue_cents} tone="none" />,
    },
    { id: "oldest", header: "Oldest open", cell: (b) => b.oldest_open_issue_date ?? "" },
    {
      id: "actions",
      header: "Actions",
      cell: (b) => (
        <Button
          size="sm"
          disabled={busy}
          aria-label={`Statement for ${b.customer_name}`}
          onClick={() => statement(b.customer_id, b.customer_name)}
        >
          Statement
        </Button>
      ),
    },
  ];

  const suggestionColumns: Array<DataTableColumn<LateFeeSuggestion>> = [
    {
      id: "number",
      header: "Invoice",
      cell: (r) => r.invoice_number ?? `draft #${r.invoice_id}`,
    },
    { id: "customer", header: "Customer", cell: (r) => r.customer_name },
    { id: "days", header: "Days overdue", align: "end", cell: (r) => r.days_overdue },
    {
      id: "balance",
      header: "Balance",
      align: "end",
      cell: (r) => <Money cents={r.balance_cents} tone="none" />,
    },
    {
      id: "fee",
      header: "Late fee",
      align: "end",
      cell: (r) => <Money cents={r.fee_cents} tone="none" />,
    },
    {
      id: "actions",
      header: "Actions",
      cell: (r) => (
        <Button
          size="sm"
          disabled={busy}
          aria-label={`Create fee invoice for ${r.invoice_number ?? `draft #${r.invoice_id}`}`}
          onClick={() => createFee(r)}
        >
          Create fee invoice
        </Button>
      ),
    },
  ];

  const s = data?.summary;
  return (
    <section className="page">
      <PageHeader title="Receivables" />
      <BusinessPicker
        repos={repos}
        value={businessId}
        onChange={setBusinessId}
        emptyState={
          <EmptyState
            title="No active business"
            description="Receivables shows invoices for active businesses. Add a business, or unarchive one, in Business settings."
            action={
              <Button onClick={() => onOpenPage("business-settings")}>
                Open Business settings
              </Button>
            }
          />
        }
      />
      <Toast
        message={notice?.text ?? null}
        durationMs={TOAST_LONG_DURATION_MS}
        action={
          notice?.path !== undefined
            ? { label: "Reveal in folder", onClick: () => void reveal(notice.path as string) }
            : undefined
        }
        onDismiss={() => setNotice(null)}
      />
      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {data !== null && s !== undefined && (
        <>
          <section className="dashboard-kpis" aria-label="Receivables summary">
            <StatCard
              label="Open invoices"
              value={s.open_count}
              delta={<Money cents={s.open_cents} tone="none" />}
            />
            <StatCard
              label="Overdue invoices"
              value={s.overdue_count}
              tone={s.overdue_count > 0 ? "negative" : "neutral"}
              delta={<Money cents={s.overdue_cents} tone="none" />}
            />
            <StatCard
              label="Unmatched deposits"
              value={s.unmatched_deposit_count}
              delta={<Money cents={s.unmatched_deposit_cents} tone="none" />}
            />
            <StatCard
              label="Unlinked payments"
              value={s.unlinked_payment_count}
              delta={<Money cents={s.unlinked_payment_cents} tone="none" />}
            />
          </section>

          <Card title="Aging">
            <DataTable
              aria-label="Aging"
              columns={agingColumns}
              rows={agingRows}
              getRowId={(r) => r.key}
              zebra
              emptyState={<EmptyState title="No open invoices" />}
            />
          </Card>

          <Card title="Overdue invoices">
            <DataTable
              aria-label="Overdue invoices"
              columns={overdueColumns}
              rows={data.overdue}
              getRowId={(r) => String(r.invoice.id)}
              zebra
              emptyState={<EmptyState title="No overdue invoices" />}
            />
          </Card>

          {data.suggestions.length > 0 && (
            <Card title="Suggested late fees">
              <DataTable
                aria-label="Suggested late fees"
                columns={suggestionColumns}
                rows={data.suggestions}
                getRowId={(r) => String(r.invoice_id)}
                zebra
              />
            </Card>
          )}

          <Card title="Customer balances">
            <DataTable
              aria-label="Customer balances"
              columns={balanceColumns}
              rows={data.balances}
              getRowId={(b) => String(b.customer_id)}
              zebra
              emptyState={<EmptyState title="No invoiced customers" />}
            />
          </Card>
        </>
      )}
      {emailReview.dialog}
    </section>
  );
}
