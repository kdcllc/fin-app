/**
 * Estimates: list with status/customer/year/text filters, the draft editor and the estimate
 * detail with lifecycle actions. Persistence goes through `src/core` only.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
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
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import {
  formatLocalIsoDate,
  listCustomers,
  listEstimates,
  type Customer,
  type EstimateDisplayStatus,
  type EstimateWithStatus,
} from "../../core";
import type { BusinessPageProps } from "../../modules/business/page-props";
import { BusinessPicker } from "./BusinessPicker";
import { EstimateDetail, EstimateStatusBadge } from "./EstimateDetail";
import { EstimateEditor } from "./EstimateEditor";

const STATUS_ORDER: EstimateDisplayStatus[] = ["draft", "sent", "accepted", "declined", "expired"];

const STATUS_TEXT: Record<EstimateDisplayStatus, string> = {
  draft: "Draft",
  sent: "Sent",
  accepted: "Accepted",
  declined: "Declined",
  expired: "Expired",
};

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type View =
  | { kind: "list" }
  | { kind: "detail"; id: number; notice: string | null }
  | { kind: "editor"; id: number | null };

export function EstimatesPage({ repos, onOpenPage }: BusinessPageProps) {
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [view, setView] = useState<View>({ kind: "list" });
  const [estimates, setEstimates] = useState<EstimateWithStatus[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [customerFilter, setCustomerFilter] = useState("");
  const [yearText, setYearText] = useState(() => String(new Date().getFullYear()));
  const [text, setText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  // A list notice waits for the reload that follows the action.
  const pendingNotice = useRef<string | null>(null);

  const yearValid = /^\d{4}$/.test(yearText.trim());
  const year = yearValid ? Number(yearText.trim()) : null;

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const today = formatLocalIsoDate(new Date());
        const [list, custs] = await Promise.all([
          listEstimates(
            repos,
            {
              business_id: businessId,
              customer_id: customerFilter === "" ? undefined : Number(customerFilter),
              statuses: statusFilter === "" ? undefined : [statusFilter as EstimateDisplayStatus],
              text: text.trim() === "" ? undefined : text.trim(),
              year,
            },
            today,
          ),
          listCustomers(repos, businessId, { includeArchived: true }),
        ]);
        if (cancelled) return;
        setEstimates(list);
        setCustomers(custs);
        setLoaded(true);
        setPageError(null);
        if (pendingNotice.current !== null) {
          setNotice(pendingNotice.current);
          pendingNotice.current = null;
        }
      } catch (e) {
        if (cancelled) return;
        pendingNotice.current = null;
        setNotice(null);
        setPageError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, customerFilter, statusFilter, text, year, tick]);

  const columns: Array<DataTableColumn<EstimateWithStatus>> = [
    {
      id: "number",
      header: "Number",
      cell: (e) => e.number ?? "Draft",
      sortValue: (e) => e.number ?? "",
    },
    { id: "customer", header: "Customer", cell: (e) => e.customer_name },
    {
      id: "issue",
      header: "Issue date",
      cell: (e) => e.issue_date ?? "",
      sortValue: (e) => e.issue_date,
    },
    {
      id: "valid",
      header: "Valid until",
      cell: (e) => e.valid_until ?? "",
      sortValue: (e) => e.valid_until,
    },
    {
      id: "total",
      header: "Total",
      align: "end",
      cell: (e) => <Money cents={e.total_cents} tone="none" />,
    },
    {
      id: "status",
      header: "Status",
      cell: (e) => <EstimateStatusBadge status={e.display_status} />,
    },
  ];

  const backToList = () => {
    setView({ kind: "list" });
    setNotice(null);
    reload();
  };

  let body;
  if (view.kind === "editor" && businessId !== null) {
    body = (
      <EstimateEditor
        key={view.id ?? "new"}
        repos={repos}
        businessId={businessId}
        estimateId={view.id}
        onCancel={() =>
          view.id === null ? backToList() : setView({ kind: "detail", id: view.id, notice: null })
        }
        onDone={(id, message) => setView({ kind: "detail", id, notice: message })}
      />
    );
  } else if (view.kind === "detail") {
    body = (
      <EstimateDetail
        key={`${view.id}-${view.notice ?? ""}`}
        repos={repos}
        estimateId={view.id}
        initialNotice={view.notice}
        onBack={backToList}
        onEdit={(id) => setView({ kind: "editor", id })}
        onDeleted={(message) => {
          pendingNotice.current = message;
          setView({ kind: "list" });
          reload();
        }}
        onChanged={reload}
        onOpenPage={onOpenPage}
      />
    );
  } else {
    body = (
      <>
        <div className="toolbar-row">
          <Field label="Status">
            <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">All statuses</option>
              {STATUS_ORDER.map((status) => (
                <option key={status} value={status}>
                  {STATUS_TEXT[status]}
                </option>
              ))}
            </Select>
          </Field>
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
          <Field label="Search estimates">
            <TextInput value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        </div>
        {loaded && (
          <DataTable
            aria-label="Estimates"
            columns={columns}
            rows={estimates}
            getRowId={(e) => String(e.id)}
            zebra
            onSelect={(id) => {
              setNotice(null);
              setView({ kind: "detail", id: Number(id), notice: null });
            }}
            emptyState={
              <EmptyState
                title="No estimates"
                description="Adjust the filters or create a new estimate."
              />
            }
          />
        )}
      </>
    );
  }

  return (
    <section className="page">
      <PageHeader
        title="Estimates"
        actions={
          <Button
            variant="primary"
            icon={<Plus size={14} />}
            disabled={businessId === null}
            onClick={() => {
              setNotice(null);
              setView({ kind: "editor", id: null });
            }}
          >
            New estimate
          </Button>
        }
      />
      <BusinessPicker repos={repos} value={businessId} onChange={setBusinessId} />
      <Toast
        message={view.kind === "list" ? notice : null}
        durationMs={/\d/.test(notice ?? "") ? TOAST_LONG_DURATION_MS : undefined}
        onDismiss={() => setNotice(null)}
      />
      {pageError !== null && (
        <InlineAlert tone="error" onDismiss={() => setPageError(null)}>
          {pageError}
        </InlineAlert>
      )}
      {body}
    </section>
  );
}
