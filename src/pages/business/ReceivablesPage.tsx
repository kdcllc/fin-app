/**
 * Receivables: open and overdue totals, aging buckets, overdue invoices and per-customer
 * balances for the active business. Read-only; all data comes from `src/core`.
 */
import { useEffect, useMemo, useState } from "react";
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
} from "../../components";
import {
  agingReport,
  customerBalances,
  diffDaysIso,
  formatLocalIsoDate,
  listInvoices,
  receivablesSummary,
  type AgingBucket,
  type AgingReport,
  type CustomerBalance,
  type InvoiceWithBalance,
  type ReceivablesSummary,
} from "../../core";
import type { BusinessPageProps } from "../../shell/pages";
import { BusinessPicker } from "./BusinessPicker";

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
}

export function ReceivablesPage({ repos, onOpenPage }: BusinessPageProps) {
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [data, setData] = useState<ReceivablesData | null>(null);
  const [error, setError] = useState<string | null>(null);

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
          .filter((i) => i.kind === "invoice" && i.status === "sent" && i.balance_cents > 0)
          .map((invoice) => {
            const due = invoice.due_date ?? invoice.issue_date;
            return { invoice, daysOverdue: due === null ? 0 : diffDaysIso(due, today) };
          })
          .filter((row) => row.daysOverdue > 0)
          .sort((a, b) => b.daysOverdue - a.daysOverdue || a.invoice.id - b.invoice.id);
        setData({ summary, aging, overdue, balances });
        setError(null);
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId]);

  const agingRows = useMemo<AgingRow[]>(() => {
    if (data === null) return [];
    const total = BUCKETS.reduce((sum, b) => sum + data.aging.totals[b], 0);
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
  ];

  const s = data?.summary;
  return (
    <section className="page">
      <PageHeader title="Receivables" />
      <BusinessPicker repos={repos} value={businessId} onChange={setBusinessId} />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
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
              emptyState={<EmptyState title="Nothing outstanding" />}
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
    </section>
  );
}
