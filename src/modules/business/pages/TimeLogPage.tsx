/**
 * Time Log: record time entries, filter them, and bill unbilled time into invoice drafts.
 * Hours are integer thousandths and money integer cents; all data goes through `src/core`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  ConfirmDialog,
  DataTable,
  DateInput,
  Dialog,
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
} from "../../../components";
import {
  billUnbilledTime,
  createTimeEntry,
  deleteTimeEntry,
  formatLocalIsoDate,
  lineAmountCents,
  listCustomers,
  listInvoices,
  listTimeEntries,
  parseMoneyToCents,
  parseQuantityToMilli,
  updateTimeEntry,
  type Customer,
  type InvoiceWithBalance,
  type TimeEntryFilter,
  type TimeEntryWithNames,
} from "../../../core";
import { displayDate } from "../display-date";
import type { BusinessPageProps } from "../page-props";
import { BusinessPicker } from "./BusinessPicker";

type BilledState = "all" | "unbilled" | "billed";
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Thousandths -> text by integer arithmetic, e.g. 1500 -> "1.5", 125 -> "0.125". */
function formatHours(milli: number): string {
  const whole = Math.floor(milli / 1000);
  const frac = String(milli % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return frac === "" ? String(whole) : `${whole}.${frac}`;
}

function centsToDollarText(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

interface Notice {
  text: string;
  invoiceId: number;
}

export function TimeLogPage({ repos, onOpenPage }: BusinessPageProps) {
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [entries, setEntries] = useState<TimeEntryWithNames[] | null>(null);
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const pendingNotice = useRef<Notice | null>(null);

  const [filterCustomer, setFilterCustomer] = useState("");
  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [filterBilled, setFilterBilled] = useState<BilledState>("all");

  const [editingId, setEditingId] = useState<number | null>(null);
  const [formCustomer, setFormCustomer] = useState("");
  const [formDate, setFormDate] = useState(() => formatLocalIsoDate(new Date()));
  const [formHours, setFormHours] = useState("");
  const [formDescription, setFormDescription] = useState("");
  const [formRate, setFormRate] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);

  const [billOpen, setBillOpen] = useState(false);
  const [billCustomer, setBillCustomer] = useState("");
  const [billThrough, setBillThrough] = useState("");
  const [billTarget, setBillTarget] = useState("new");
  const [billDrafts, setBillDrafts] = useState<InvoiceWithBalance[]>([]);
  const [billCount, setBillCount] = useState<number | null>(null);
  const [billError, setBillError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const filter: TimeEntryFilter = {
          business_id: businessId,
          customer_id: filterCustomer === "" ? undefined : Number(filterCustomer),
          from: ISO_DATE.test(filterFrom) ? filterFrom : null,
          to: ISO_DATE.test(filterTo) ? filterTo : null,
          billed: filterBilled === "all" ? undefined : filterBilled === "billed",
        };
        const [list, custs] = await Promise.all([
          listTimeEntries(repos, filter),
          listCustomers(repos, businessId, { includeArchived: true }),
        ]);
        if (cancelled) return;
        setEntries(list);
        setCustomers(custs);
        setError(null);
        if (pendingNotice.current !== null) {
          setNotice(pendingNotice.current);
          pendingNotice.current = null;
        }
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, filterCustomer, filterFrom, filterTo, filterBilled, tick]);

  // Bill dialog: unbilled count and the customer's drafts for the chosen options.
  useEffect(() => {
    if (!billOpen || businessId === null || billCustomer === "") return;
    let cancelled = false;
    void (async () => {
      try {
        const customerId = Number(billCustomer);
        const [unbilled, drafts] = await Promise.all([
          listTimeEntries(repos, {
            business_id: businessId,
            customer_id: customerId,
            billed: false,
            to: ISO_DATE.test(billThrough) ? billThrough : null,
          }),
          listInvoices(repos, {
            business_id: businessId,
            customer_id: customerId,
            statuses: ["draft"],
          }),
        ]);
        if (cancelled) return;
        setBillCount(unbilled.length);
        setBillDrafts(drafts.filter((d) => d.kind === "invoice"));
      } catch (e) {
        if (!cancelled) setBillError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, billOpen, businessId, billCustomer, billThrough, tick]);

  const customerById = new Map(customers.map((c) => [c.id, c]));

  function rateFor(row: TimeEntryWithNames): number | null {
    return row.rate_cents ?? customerById.get(row.customer_id)?.default_rate_cents ?? null;
  }

  function amountFor(row: TimeEntryWithNames): number | null {
    const rate = rateFor(row);
    return rate === null ? null : lineAmountCents(row.hours_milli, rate);
  }

  function resetForm() {
    setEditingId(null);
    setFormHours("");
    setFormDescription("");
    setFormRate("");
    setFormError(null);
  }

  function startEdit(row: TimeEntryWithNames) {
    setEditingId(row.id);
    setFormCustomer(String(row.customer_id));
    setFormDate(row.work_date);
    setFormHours(formatHours(row.hours_milli));
    setFormDescription(row.description);
    setFormRate(row.rate_cents === null ? "" : centsToDollarText(row.rate_cents));
    setFormError(null);
  }

  async function submitForm() {
    if (businessId === null) return;
    const hours = parseQuantityToMilli(formHours);
    if (hours === null || hours <= 0) {
      setFormError("Hours must be a positive number such as 1.5.");
      return;
    }
    let rate: number | null = null;
    if (formRate.trim() !== "") {
      rate = parseMoneyToCents(formRate);
      if (rate === null || rate < 0) {
        setFormError("Rate must be a dollar amount of 0 or more, or blank for the default.");
        return;
      }
    }
    if (formCustomer === "") {
      setFormError("Choose a customer.");
      return;
    }
    if (formDescription.trim() === "") {
      setFormError("Description is required.");
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      if (editingId === null) {
        await createTimeEntry(repos, {
          business_id: businessId,
          customer_id: Number(formCustomer),
          work_date: formDate,
          hours_milli: hours,
          description: formDescription,
          rate_cents: rate,
        });
      } else {
        await updateTimeEntry(repos, editingId, {
          customer_id: Number(formCustomer),
          work_date: formDate,
          hours_milli: hours,
          description: formDescription,
          rate_cents: rate,
        });
      }
      resetForm();
      reload();
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    const id = deleteId;
    setDeleteId(null);
    if (id === null) return;
    try {
      await deleteTimeEntry(repos, id);
      if (editingId === id) resetForm();
      reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function openBill() {
    setBillCustomer(filterCustomer);
    setBillThrough("");
    setBillTarget("new");
    setBillError(null);
    setBillCount(null);
    setBillDrafts([]);
    setBillOpen(true);
  }

  function closeBill() {
    setBillOpen(false);
    setBillError(null);
    setBillCount(null);
    setBillDrafts([]);
  }

  async function confirmBill() {
    if (billCustomer === "") return;
    setBusy(true);
    setBillError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      const result = await billUnbilledTime(repos, Number(billCustomer), {
        through: ISO_DATE.test(billThrough) ? billThrough : undefined,
        draftInvoiceId: billTarget === "new" ? undefined : Number(billTarget),
      });
      const n = result.billed_entry_ids.length;
      pendingNotice.current = {
        text: billTarget === "new" ? `Created draft with ${n} lines` : `Added ${n} lines to draft`,
        invoiceId: result.invoice.id,
      };
      closeBill();
      reload();
    } catch (e) {
      setBillError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const rows = entries ?? [];
  const unbilledRows = rows.filter((r) => r.invoice_id === null);
  const unbilledMilli = unbilledRows.reduce((sum, r) => sum + r.hours_milli, 0);
  const amounts = unbilledRows.map(amountFor);
  const unbilledAmount = amounts.some((a) => a === null)
    ? null
    : amounts.reduce<number>((sum, a) => sum + (a ?? 0), 0);

  const columns: Array<DataTableColumn<TimeEntryWithNames>> = [
    { id: "date", header: "Date", cell: (r) => r.work_date, sortValue: (r) => r.work_date },
    { id: "customer", header: "Customer", cell: (r) => r.customer_name },
    { id: "description", header: "Description", cell: (r) => r.description },
    {
      id: "hours",
      header: "Hours",
      align: "end",
      cell: (r) => formatHours(r.hours_milli),
      sortValue: (r) => r.hours_milli,
    },
    {
      id: "rate",
      header: "Rate",
      align: "end",
      cell: (r) => (r.rate_cents === null ? "default" : <Money cents={r.rate_cents} />),
    },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      cell: (r) => {
        const amount = amountFor(r);
        return amount === null ? "—" : <Money cents={amount} />;
      },
    },
    {
      id: "state",
      header: "Billed",
      cell: (r) =>
        r.invoice_id === null ? (
          "Unbilled"
        ) : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onOpenPage("invoices", { invoiceId: r.invoice_id as number })}
          >
            {r.invoice_number === null
              ? `Billed on draft #${r.invoice_id}`
              : `Billed on #${r.invoice_number}`}
          </Button>
        ),
    },
    {
      id: "actions",
      header: "Actions",
      cell: (r) => {
        const billed = r.invoice_id !== null;
        const title = billed ? "Billed entries cannot be changed" : undefined;
        return (
          <span className="time-log-actions">
            <Button
              size="sm"
              disabled={billed}
              title={title}
              aria-label={`Edit entry ${r.id}`}
              onClick={() => startEdit(r)}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={billed}
              title={title}
              aria-label={`Delete entry ${r.id}`}
              onClick={() => setDeleteId(r.id)}
            >
              Delete
            </Button>
          </span>
        );
      },
    },
  ];

  return (
    <section className="page time-log">
      <PageHeader
        title="Time Log"
        actions={
          <Button variant="primary" onClick={openBill}>
            Bill unbilled time
          </Button>
        }
      />
      <BusinessPicker repos={repos} value={businessId} onChange={setBusinessId} />
      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      <Toast
        message={notice?.text ?? null}
        durationMs={TOAST_LONG_DURATION_MS}
        action={
          notice !== null
            ? {
                label: "Open invoice",
                onClick: () => onOpenPage("invoices", { invoiceId: notice.invoiceId }),
              }
            : undefined
        }
        onDismiss={() => setNotice(null)}
      />

      <div className="time-log-form">
        <Field label="Customer" required>
          <Select value={formCustomer} onChange={(e) => setFormCustomer(e.target.value)}>
            <option value="">Select a customer</option>
            {customers.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Work date">
          {(props) => (
            <DateInput
              id={props.id}
              aria-label="Work date"
              value={formDate}
              onChange={setFormDate}
            />
          )}
        </Field>
        <Field label="Hours" required>
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={formHours}
            onChange={(e) => setFormHours(e.target.value)}
          />
        </Field>
        <Field label="Description" required>
          <TextInput
            autoComplete="off"
            value={formDescription}
            onChange={(e) => setFormDescription(e.target.value)}
          />
        </Field>
        <Field label="Rate ($/h)" hint="Blank uses the customer default">
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={formRate}
            onChange={(e) => setFormRate(e.target.value)}
          />
        </Field>
        <div className="time-log-form-actions">
          <Button variant="primary" loading={busy} onClick={() => void submitForm()}>
            {editingId === null ? "Add entry" : "Save entry"}
          </Button>
          {editingId !== null && <Button onClick={resetForm}>Cancel edit</Button>}
        </div>
      </div>
      {formError !== null && <InlineAlert tone="error">{formError}</InlineAlert>}

      <div className="time-log-filters">
        <Field label="Filter customer">
          <Select value={filterCustomer} onChange={(e) => setFilterCustomer(e.target.value)}>
            <option value="">All customers</option>
            {customers.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="From">
          {(props) => (
            <DateInput
              id={props.id}
              aria-label="From date"
              value={filterFrom}
              onChange={setFilterFrom}
            />
          )}
        </Field>
        <Field label="To">
          {(props) => (
            <DateInput id={props.id} aria-label="To date" value={filterTo} onChange={setFilterTo} />
          )}
        </Field>
        <Field label="Billed state">
          <Select
            value={filterBilled}
            onChange={(e) => setFilterBilled(e.target.value as BilledState)}
          >
            <option value="all">All</option>
            <option value="unbilled">Unbilled</option>
            <option value="billed">Billed</option>
          </Select>
        </Field>
      </div>

      <DataTable
        aria-label="Time entries"
        columns={columns}
        rows={rows}
        getRowId={(r) => String(r.id)}
        emptyState={<EmptyState title="No time entries match." />}
      />
      <p className="time-log-totals">
        Unbilled: {formatHours(unbilledMilli)} hours,{" "}
        {unbilledAmount === null ? "—" : <Money cents={unbilledAmount} />}
      </p>

      <Dialog
        open={billOpen}
        title="Bill unbilled time"
        onClose={closeBill}
        footer={
          <>
            <Button onClick={closeBill}>Cancel</Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={billCustomer === "" || billCount === null || billCount === 0}
              onClick={() => void confirmBill()}
            >
              Confirm billing
            </Button>
          </>
        }
      >
        <div className="time-log-dialog">
          <Field label="Bill customer">
            <Select
              value={billCustomer}
              onChange={(e) => {
                setBillCustomer(e.target.value);
                setBillTarget("new");
                // Drop the previous customer's count and drafts until the new ones load.
                setBillCount(null);
                setBillDrafts([]);
                setBillError(null);
              }}
            >
              <option value="">Select a customer</option>
              {customers.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Through (optional)">
            {(props) => (
              <DateInput
                id={props.id}
                aria-label="Through date"
                value={billThrough}
                onChange={(value) => {
                  setBillThrough(value);
                  setBillCount(null);
                }}
              />
            )}
          </Field>
          <Field label="Add to">
            <Select value={billTarget} onChange={(e) => setBillTarget(e.target.value)}>
              <option value="new">New draft</option>
              {billDrafts.map((d) => (
                <option key={d.id} value={String(d.id)}>
                  Draft #{d.id}
                  {d.issue_date ? ` (${displayDate(d.issue_date)})` : ""}
                </option>
              ))}
            </Select>
          </Field>
          <p role="status">
            {billCustomer !== "" && billCount === null && billError === null
              ? "Counting unbilled entries…"
              : billCount === 0
                ? "Nothing unbilled for this customer."
                : billCount !== null && billCount > 0
                  ? `${billCount} unbilled entries will be billed.`
                  : ""}
          </p>
          {billError !== null && <InlineAlert tone="error">{billError}</InlineAlert>}
        </div>
      </Dialog>

      <ConfirmDialog
        open={deleteId !== null}
        title="Delete time entry"
        message="Delete this time entry?"
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteId(null)}
      />
    </section>
  );
}
