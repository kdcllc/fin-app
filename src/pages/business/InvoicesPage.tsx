/**
 * Invoices: list with status/customer/year/text filters and totals, the draft editor and the
 * invoice detail with lifecycle actions. Persistence goes through `src/core` only.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileSpreadsheet, Plus, Upload } from "lucide-react";
import {
  Button,
  DataTable,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  TextInput,
  type DataTableColumn,
} from "../../components";
import {
  formatLocalIsoDate,
  generateDueRecurringDrafts,
  listCustomers,
  listInvoices,
  type Customer,
  type InvoiceDisplayStatus,
  type InvoiceWithBalance,
  type RecurringRunResult,
} from "../../core";
import type { BusinessPageProps } from "../../shell/pages";
import { BusinessPicker } from "./BusinessPicker";
import { InvoiceDetail, StatusBadge } from "./InvoiceDetail";
import { InvoiceEditor } from "./InvoiceEditor";
import { InvoiceXlsxImportWizard } from "./InvoiceXlsxImportWizard";
import { TrackerImportWizard } from "./TrackerImportWizard";

const ALL_STATUSES: InvoiceDisplayStatus[] = [
  "draft",
  "sent",
  "partial",
  "paid",
  "overdue",
  "void",
];
const DEFAULT_STATUSES: InvoiceDisplayStatus[] = ALL_STATUSES.filter((s) => s !== "void");
const STATUS_TEXT: Record<InvoiceDisplayStatus, string> = {
  draft: "Draft",
  sent: "Sent",
  partial: "Partial",
  paid: "Paid",
  overdue: "Overdue",
  void: "Void",
};

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Outcome of the once-per-business recurring catch-up; never rejects. */
type GenerationOutcome = { result: RecurringRunResult } | { error: string };

type View =
  { kind: "list" } | { kind: "detail"; id: number } | { kind: "editor"; id: number | null };

export function InvoicesPage({ repos, focusInvoiceId }: BusinessPageProps) {
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [view, setView] = useState<View>({ kind: "list" });
  const [invoices, setInvoices] = useState<InvoiceWithBalance[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [statuses, setStatuses] = useState<Set<InvoiceDisplayStatus>>(
    () => new Set(DEFAULT_STATUSES),
  );
  const [customerFilter, setCustomerFilter] = useState("");
  const [yearText, setYearText] = useState(() => String(new Date().getFullYear()));
  const [text, setText] = useState("");
  const [wizardOpen, setWizardOpen] = useState(false);
  const [xlsxOpen, setXlsxOpen] = useState(false);
  const [generationIssues, setGenerationIssues] = useState<string[]>([]);
  // One catch-up run per business id; StrictMode's second effect pass reuses the same promise.
  const generation = useRef<{ businessId: number; run: Promise<GenerationOutcome> } | null>(null);
  const reported = useRef<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  // Open the focused invoice when the prop changes (adjust state during render, not in an effect).
  const [seenFocus, setSeenFocus] = useState<number | null | undefined>(undefined);
  if (focusInvoiceId !== seenFocus) {
    setSeenFocus(focusInvoiceId);
    if (focusInvoiceId !== null && focusInvoiceId !== undefined) {
      setView({ kind: "detail", id: focusInvoiceId });
    }
  }

  const yearValid = /^\d{4}$/.test(yearText.trim());
  const year = yearValid ? Number(yearText.trim()) : null;

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        if (generation.current?.businessId !== businessId) {
          generation.current = {
            businessId,
            run: generateDueRecurringDrafts(repos, formatLocalIsoDate(new Date()), {
              businessId,
            }).then(
              (result): GenerationOutcome => ({ result }),
              (e: unknown): GenerationOutcome => ({ error: errorMessage(e) }),
            ),
          };
        }
        const outcome = await generation.current.run;
        if (cancelled) return;
        const filter = {
          business_id: businessId,
          customer_id: customerFilter === "" ? undefined : Number(customerFilter),
          text: text.trim() === "" ? undefined : text.trim(),
        };
        const [list, custs, undated] = await Promise.all([
          listInvoices(repos, { ...filter, year }),
          listCustomers(repos, businessId, { includeArchived: true }),
          // The year filter excludes undated drafts; keep them visible.
          year === null ? Promise.resolve([]) : listInvoices(repos, { ...filter, year: null }),
        ]);
        if (cancelled) return;
        const seen = new Set(list.map((i) => i.id));
        const drafts = undated.filter((i) => i.issue_date === null && !seen.has(i.id));
        setInvoices([...drafts, ...list]);
        setCustomers(custs);
        setLoaded(true);
        setPageError(null);
        if (reported.current !== businessId) {
          reported.current = businessId;
          const issues: string[] = [];
          if ("error" in outcome) {
            issues.push(`Recurring invoices could not be generated: ${outcome.error}`);
          } else {
            for (const skip of outcome.result.skipped) {
              issues.push(`Schedule ${skip.schedule_id} skipped: ${skip.reason}`);
            }
            const n = outcome.result.created.length;
            if (n > 0) setNotice(`Generated ${n} recurring draft${n === 1 ? "" : "s"}`);
          }
          setGenerationIssues(issues);
        }
      } catch (e) {
        if (!cancelled) {
          setNotice(null);
          setPageError(errorMessage(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, customerFilter, text, year, tick]);

  // Drafts first (display only); the sort is stable so each group keeps the core order.
  const rows = useMemo(() => {
    const visible = invoices.filter((i) => statuses.has(i.display_status));
    return [
      ...visible.filter((i) => i.status === "draft"),
      ...visible.filter((i) => i.status !== "draft"),
    ];
  }, [invoices, statuses]);

  // Invoiced counts non-void invoices (not credit notes); credits reduce the open balance.
  const totals = useMemo(() => {
    let invoiced = 0;
    let paid = 0;
    let open = 0;
    for (const row of rows) {
      if (row.kind !== "invoice" || row.display_status === "void") continue;
      invoiced += row.total_cents;
      paid += row.paid_cents;
      if (row.display_status !== "draft") open += row.balance_cents;
    }
    return { invoiced, paid, open };
  }, [rows]);

  function toggleStatus(status: InvoiceDisplayStatus) {
    setStatuses((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }

  const columns: Array<DataTableColumn<InvoiceWithBalance>> = [
    {
      id: "number",
      header: "Number",
      cell: (i) => (
        <>
          {i.number ?? "Draft"}
          {i.recurring_schedule_id !== null && <span className="invoice-badge">Recurring</span>}
        </>
      ),
      sortValue: (i) => i.number ?? "",
    },
    { id: "customer", header: "Customer", cell: (i) => i.customer_name },
    {
      id: "issue",
      header: "Issue date",
      cell: (i) => i.issue_date ?? "",
      sortValue: (i) => i.issue_date,
    },
    { id: "due", header: "Due date", cell: (i) => i.due_date ?? "", sortValue: (i) => i.due_date },
    {
      id: "total",
      header: "Total",
      align: "end",
      cell: (i) => (
        <Money cents={i.kind === "credit_note" ? -i.total_cents : i.total_cents} tone="none" />
      ),
    },
    {
      id: "paid",
      header: "Paid",
      align: "end",
      cell: (i) => (i.kind === "invoice" ? <Money cents={i.paid_cents} tone="none" /> : ""),
    },
    {
      id: "balance",
      header: "Balance",
      align: "end",
      cell: (i) => (i.kind === "invoice" ? <Money cents={i.balance_cents} tone="none" /> : ""),
    },
    { id: "status", header: "Status", cell: (i) => <StatusBadge status={i.display_status} /> },
  ];

  const backToList = () => {
    setView({ kind: "list" });
    reload();
  };

  let body;
  if (view.kind === "editor" && businessId !== null) {
    body = (
      <InvoiceEditor
        key={view.id ?? "new"}
        repos={repos}
        businessId={businessId}
        invoiceId={view.id}
        onCancel={() =>
          view.id === null ? backToList() : setView({ kind: "detail", id: view.id })
        }
        onDone={(id, message) => {
          setNotice(message);
          if (id === null) backToList();
          else setView({ kind: "detail", id });
        }}
      />
    );
  } else if (view.kind === "detail") {
    body = (
      <InvoiceDetail
        key={view.id}
        repos={repos}
        invoiceId={view.id}
        onBack={backToList}
        onEditDraft={(id) => setView({ kind: "editor", id })}
        onChanged={reload}
        onOpenInvoice={(id) => setView({ kind: "detail", id })}
      />
    );
  } else {
    body = (
      <>
        <div className="toolbar-row" role="group" aria-label="Status filter">
          {ALL_STATUSES.map((status) => (
            <Button
              key={status}
              size="sm"
              variant={statuses.has(status) ? "primary" : "secondary"}
              aria-pressed={statuses.has(status)}
              onClick={() => toggleStatus(status)}
            >
              {STATUS_TEXT[status]}
            </Button>
          ))}
        </div>
        <div className="toolbar-row">
          <Field label="Customer">
            <Select value={customerFilter} onChange={(e) => setCustomerFilter(e.target.value)}>
              <option value="">All customers</option>
              {customers.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Year" hint="Blank for all years.">
            <TextInput
              inputMode="numeric"
              value={yearText}
              onChange={(e) => setYearText(e.target.value)}
            />
          </Field>
          <Field label="Search invoices">
            <TextInput value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        </div>
        {loaded && (
          <>
            <DataTable
              aria-label="Invoices"
              columns={columns}
              rows={rows}
              getRowId={(i) => String(i.id)}
              zebra
              onSelect={(id) => setView({ kind: "detail", id: Number(id) })}
              emptyState={
                <EmptyState
                  title="No invoices"
                  description="Adjust the filters or create a new invoice."
                />
              }
            />
            <div className="toolbar-row" role="group" aria-label="Invoice totals">
              <span>
                Invoiced <Money cents={totals.invoiced} tone="none" />
              </span>
              <span>
                Paid <Money cents={totals.paid} tone="none" />
              </span>
              <span>
                Open <Money cents={totals.open} tone="none" />
              </span>
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <section className="page">
      <PageHeader
        title="Invoices"
        actions={
          <>
            <Button
              icon={<Upload size={14} />}
              disabled={businessId === null}
              onClick={() => setWizardOpen(true)}
            >
              Import tracker…
            </Button>
            <Button
              icon={<FileSpreadsheet size={14} />}
              disabled={businessId === null}
              onClick={() => setXlsxOpen(true)}
            >
              Import past invoices (xlsx)
            </Button>
            <Button
              variant="primary"
              icon={<Plus size={14} />}
              disabled={businessId === null}
              onClick={() => setView({ kind: "editor", id: null })}
            >
              New invoice
            </Button>
          </>
        }
      />
      <BusinessPicker repos={repos} value={businessId} onChange={setBusinessId} />
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
      {pageError !== null && <InlineAlert tone="error">{pageError}</InlineAlert>}
      {generationIssues.length > 0 && (
        <InlineAlert tone="warning">
          {generationIssues.map((issue) => (
            <div key={issue}>{issue}</div>
          ))}
        </InlineAlert>
      )}
      {body}
      {businessId !== null && (
        <TrackerImportWizard
          open={wizardOpen}
          businessId={businessId}
          repos={repos}
          onClose={() => {
            setWizardOpen(false);
            reload();
          }}
        />
      )}
      {businessId !== null && (
        <InvoiceXlsxImportWizard
          open={xlsxOpen}
          businessId={businessId}
          repos={repos}
          onClose={() => {
            setXlsxOpen(false);
            reload();
          }}
        />
      )}
    </section>
  );
}
