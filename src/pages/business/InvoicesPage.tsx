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
  OverflowMenu,
  PageHeader,
  Select,
  StatCard,
  TextInput,
  type OverflowMenuItem,
  type DataTableColumn,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import {
  canDeleteInvoice,
  deleteInvoice,
  formatLocalIsoDate,
  generateDueRecurringDrafts,
  getInvoiceDetail,
  hasRecurringSource,
  listCustomers,
  listInvoices,
  type Customer,
  type InvoiceDisplayStatus,
  type InvoiceWithBalance,
  type RecurringRunResult,
} from "../../core";
import { deleteInvoiceFiles } from "../../invoice-files";
import type { BusinessPageProps } from "../../modules/business/page-props";
import { BusinessPicker } from "./BusinessPicker";
import { DeleteInvoiceDialog } from "./DeleteInvoiceDialog";
import { InvoiceDetail, StatusBadge } from "./InvoiceDetail";
import { InvoiceEditor } from "./InvoiceEditor";
import { notifyInvoicesChanged, onInvoicesChanged } from "./invoice-changes";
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

/** Delete eligibility of one row, fetched when its actions menu opens. */
type Eligibility = "pending" | "failed" | { deletable: boolean; fileNames: string[] };

interface DeleteTarget {
  id: number;
  number: string | null;
  fileNames: string[];
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

function countLabel(n: number): string {
  return `${n} invoice${n === 1 ? "" : "s"}`;
}

type View =
  { kind: "list" } | { kind: "detail"; id: number } | { kind: "editor"; id: number | null };

export interface InvoicesPageProps extends BusinessPageProps {
  /** Shown in its own tab (one invoice): closes that tab. Absent: the All invoices page. */
  onCloseTab?: () => void;
  /** In a tab: the invoice's business (for Edit draft). */
  tabBusinessId?: number | null;
}

export function InvoicesPage({
  repos,
  onOpenPage,
  focusInvoiceId,
  onCloseTab,
  tabBusinessId = null,
}: InvoicesPageProps) {
  const inTab = onCloseTab !== undefined;
  const [businessId, setBusinessId] = useState<number | null>(tabBusinessId);
  const [view, setView] = useState<View>({ kind: "list" });
  const [invoices, setInvoices] = useState<InvoiceWithBalance[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Whether the business has any invoice in any year (the year filter must not fake a first run).
  const [anyInvoices, setAnyInvoices] = useState(false);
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
  const [eligibility, setEligibility] = useState<Record<number, Eligibility>>({});
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [fileWarnings, setFileWarnings] = useState<{ path: string; message: string | null }[]>([]);
  // A delete notice waits here until the reloaded list commits (then it is shown with it).
  const pendingNotice = useRef<string | null>(null);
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

  // The list reloads when an invoice changes in its own tab.
  useEffect(
    () =>
      inTab
        ? undefined
        : onInvoicesChanged((message) => {
            if (message !== undefined) pendingNotice.current = message;
            reload();
          }),
    [inTab, reload],
  );

  useEffect(() => {
    // An invoice tab shows one invoice: no list, no recurring catch-up run.
    if (businessId === null || inTab) return;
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
        // With a year set, `undated` is the all-years query; otherwise `list` already is.
        setAnyInvoices((year === null ? list : undated).length > 0);
        setCustomers(custs);
        setEligibility({});
        setLoaded(true);
        setPageError(null);
        if (pendingNotice.current !== null) {
          setNotice(pendingNotice.current);
          pendingNotice.current = null;
        }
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
  }, [repos, businessId, customerFilter, text, year, tick, inTab]);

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

  // Summary strip: from the loaded list (not the status chips), so it follows the business filter.
  const summary = useMemo(() => {
    let outstanding = 0;
    let overdue = 0;
    let overdueCount = 0;
    let drafts = 0;
    for (const inv of invoices) {
      if (inv.status === "draft") drafts += 1;
      if (inv.kind !== "invoice") continue;
      const status = inv.display_status;
      if (status !== "sent" && status !== "partial" && status !== "overdue") continue;
      outstanding += inv.balance_cents;
      if (status === "overdue") {
        overdue += inv.balance_cents;
        overdueCount += 1;
      }
    }
    return { outstanding, overdue, overdueCount, drafts };
  }, [invoices]);

  const defaultStatuses =
    statuses.size === DEFAULT_STATUSES.length && DEFAULT_STATUSES.every((s) => statuses.has(s));
  const sourceFilterActive = customerFilter !== "" || text.trim() !== "";
  const firstRun = loaded && !anyInvoices && !sourceFilterActive;

  function clearFilters() {
    setStatuses(new Set(DEFAULT_STATUSES));
    setCustomerFilter("");
    setText("");
    setYearText("");
  }

  /** Loads delete eligibility for a row; called when its actions menu opens. */
  function loadEligibility(id: number) {
    if (eligibility[id] !== undefined) return;
    setEligibility((prev) => ({ ...prev, [id]: "pending" }));
    void (async () => {
      try {
        const [detail, recurring] = await Promise.all([
          getInvoiceDetail(repos, id),
          hasRecurringSource(repos, id),
        ]);
        const result: Eligibility =
          detail === null
            ? { deletable: false, fileNames: [] }
            : {
                deletable: canDeleteInvoice(detail, recurring).ok,
                fileNames: detail.documents.map((doc) => basename(doc.archived_path)),
              };
        setEligibility((prev) => ({ ...prev, [id]: result }));
      } catch {
        setEligibility((prev) => ({ ...prev, [id]: "failed" }));
      }
    })();
  }

  function rowMenuItems(inv: InvoiceWithBalance): OverflowMenuItem[] {
    const items: OverflowMenuItem[] = [{ label: "Open", onSelect: () => openInvoice(inv.id) }];
    const info = eligibility[inv.id];
    if (info === "pending") {
      items.push({ label: "Checking delete options…", disabled: true, onSelect: () => {} });
    } else if (info === "failed") {
      items.push({ label: "Couldn't check delete options", disabled: true, onSelect: () => {} });
    } else if (info !== undefined && info.deletable) {
      items.push({
        label: "Delete…",
        tone: "danger",
        separatorBefore: true,
        onSelect: () =>
          setDeleteTarget({ id: inv.id, number: inv.number, fileNames: info.fileNames }),
      });
    }
    return items;
  }

  async function confirmDelete() {
    if (deleteTarget === null) return;
    const target = deleteTarget;
    setDeleteBusy(true);
    setNotice(null);
    setFileWarnings([]);
    pendingNotice.current = null;
    try {
      const { deletedDocumentPaths } = await deleteInvoice(repos, target.id);
      let failed: { path: string; message: string | null }[] = [];
      if (deletedDocumentPaths.length > 0) {
        try {
          const results = await deleteInvoiceFiles(deletedDocumentPaths);
          failed = results.filter((r) => r.status === "error");
        } catch (e) {
          failed = deletedDocumentPaths.map((path) => ({ path, message: errorMessage(e) }));
        }
      }
      setDeleteTarget(null);
      setFileWarnings(failed);
      pendingNotice.current = `Invoice ${target.number ?? `draft #${target.id}`} deleted.`;
      reload();
    } catch (e) {
      setDeleteTarget(null);
      setPageError(errorMessage(e));
    } finally {
      setDeleteBusy(false);
    }
  }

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
    {
      id: "actions",
      header: "Actions",
      align: "end",
      cell: (i) => (
        // Eligibility is fetched when the menu opens (click or ArrowDown on the trigger).
        <div
          className="invoices-list__actions"
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("[aria-haspopup='menu']")) loadEligibility(i.id);
          }}
          onKeyDown={(e) => {
            if (
              e.key === "ArrowDown" &&
              (e.target as HTMLElement).closest("[aria-haspopup='menu']")
            ) {
              loadEligibility(i.id);
            }
          }}
        >
          <OverflowMenu label={`Actions for ${i.number ?? "draft"}`} items={rowMenuItems(i)} />
        </div>
      ),
    },
  ];

  /** Opens an invoice from the list in its own tab, so the list and its filters stay put. */
  function openInvoice(id: number) {
    const inv = invoices.find((i) => i.id === id);
    const label =
      inv?.number !== null && inv?.number !== undefined ? `Invoice ${inv.number}` : "Draft invoice";
    onOpenPage("invoices", {
      invoiceId: id,
      businessId: businessId ?? undefined,
      openInTab: { key: String(id), label },
    });
  }

  const backToList = () => {
    if (onCloseTab !== undefined) {
      onCloseTab();
      return;
    }
    setView({ kind: "list" });
    reload();
  };
  const changed = () => {
    if (inTab) notifyInvoicesChanged();
    else reload();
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
          if (inTab) notifyInvoicesChanged();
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
        onChanged={changed}
        onOpenInvoice={(id) => setView({ kind: "detail", id })}
        onOpenCustomers={() => onOpenPage("customers")}
        onOpenEmailSettings={(businessId) =>
          onOpenPage("business-settings", { businessId, businessTab: "email" })
        }
        onDeleted={(message) => {
          if (inTab) {
            notifyInvoicesChanged(message);
            return;
          }
          pendingNotice.current = message;
          reload();
        }}
      />
    );
  } else {
    body = (
      <div className="invoices-list">
        <div className="invoices-list__summary" role="group" aria-label="Invoice summary">
          <StatCard label="Outstanding" value={<Money cents={summary.outstanding} tone="none" />} />
          <StatCard
            label="Overdue"
            value={<Money cents={summary.overdue} tone="none" />}
            delta={countLabel(summary.overdueCount)}
            tone={summary.overdueCount > 0 ? "negative" : "neutral"}
          />
          <StatCard label="Drafts" value={summary.drafts} />
        </div>
        <div className="invoices-list__chips" role="group" aria-label="Status filter">
          {ALL_STATUSES.map((status) => (
            <button
              key={status}
              type="button"
              className="invoices-list__chip"
              aria-pressed={statuses.has(status)}
              onClick={() => toggleStatus(status)}
            >
              {STATUS_TEXT[status]}
            </button>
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
              name="invoice-year"
              autoComplete="off"
              placeholder="e.g. 2026…"
              value={yearText}
              onChange={(e) => setYearText(e.target.value)}
            />
          </Field>
          <Field label="Search invoices">
            <TextInput
              type="search"
              name="invoice-search"
              autoComplete="off"
              placeholder="e.g. INV-0042 or Alpha Co…"
              spellCheck={false}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
        </div>
        {!loaded && <p role="status">Loading invoices…</p>}
        {loaded && (
          <>
            <p className="invoices-list__count" aria-live="polite">
              {countLabel(rows.length)}
            </p>
            {fileWarnings.length > 0 && (
              <InlineAlert tone="warning" title="Some archived files could not be removed">
                <ul aria-label="Files not removed">
                  {fileWarnings.map((f) => (
                    <li key={f.path}>
                      {basename(f.path)}
                      {f.message ? ` — ${f.message}` : ""}
                    </li>
                  ))}
                </ul>
              </InlineAlert>
            )}
            <DataTable
              aria-label="Invoices"
              className="invoices-list__table"
              columns={columns}
              rows={rows}
              getRowId={(i) => String(i.id)}
              zebra
              onSelect={(id) => openInvoice(Number(id))}
              emptyState={
                firstRun ? (
                  <EmptyState
                    title="No invoices"
                    description="Create your first invoice to start tracking what you are owed."
                    action={
                      <Button
                        variant="primary"
                        icon={<Plus size={14} />}
                        onClick={() => setView({ kind: "editor", id: null })}
                      >
                        Create first invoice
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    title="No invoices match these filters"
                    description={
                      defaultStatuses && !sourceFilterActive
                        ? "Adjust the year filter or create a new invoice."
                        : "Try different statuses, customer or search text."
                    }
                    action={<Button onClick={clearFilters}>Clear filters</Button>}
                  />
                )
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
        <DeleteInvoiceDialog
          open={deleteTarget !== null}
          invoiceNumber={deleteTarget?.number ?? null}
          fileNames={deleteTarget?.fileNames ?? []}
          busy={deleteBusy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      </div>
    );
  }

  if (inTab) {
    return (
      <section className="page">
        <Toast message={notice} onDismiss={() => setNotice(null)} />
        {pageError !== null && (
          <InlineAlert tone="error" onDismiss={() => setPageError(null)}>
            {pageError}
          </InlineAlert>
        )}
        {body}
      </section>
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
      <Toast
        message={notice}
        durationMs={/\d/.test(notice ?? "") ? TOAST_LONG_DURATION_MS : undefined}
        onDismiss={() => setNotice(null)}
      />
      {pageError !== null && (
        <InlineAlert tone="error" onDismiss={() => setPageError(null)}>
          {pageError}
        </InlineAlert>
      )}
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
