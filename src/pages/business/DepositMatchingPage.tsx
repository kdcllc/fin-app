/**
 * Deposits & Matching: confirm suggested deposit-to-invoice matches, link the remaining deposits
 * by hand, ignore deposits that are not invoice payments, and attach deposits to payments that
 * were recorded without one. All persistence goes through `src/core`; money is integer cents.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Checkbox,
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
} from "../../components";
import {
  confirmMatch,
  ignoreDeposit,
  linkExistingPayment,
  listDepositAccounts,
  listDepositCandidates,
  listInvoices,
  listUnlinkedPayments,
  parseMoneyToCents,
  suggestDepositMatches,
  unignoreDeposit,
  type DepositCandidate,
  type InvoiceWithBalance,
  type MatchSuggestion,
  type UnlinkedPayment,
} from "../../core";
import type { BusinessPageProps } from "../../shell/pages";
import { BusinessPicker } from "./BusinessPicker";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Cents -> plain dollar text by integer string arithmetic (no float math). */
function centsToDollarText(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function depositLabel(d: DepositCandidate): string {
  return `${d.date} ${d.account_name} ${d.payee_name ?? ""}`.trim();
}

interface LedgerData {
  hasDepositAccounts: boolean;
  deposits: DepositCandidate[];
  suggestions: MatchSuggestion[];
  invoices: InvoiceWithBalance[];
  unlinked: UnlinkedPayment[];
}

// ---------------------------------------------------------------- manual link dialog

interface LinkDialogProps {
  deposit: DepositCandidate;
  openInvoices: InvoiceWithBalance[];
  onClose: () => void;
  onLinked: () => void;
  repos: BusinessPageProps["repos"];
}

function LinkDialog({ deposit, openInvoices, onClose, onLinked, repos }: LinkDialogProps) {
  const [selected, setSelected] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const checks = useMemo(() => {
    let total = 0;
    const rowErrors = new Map<number, string>();
    const allocations: { invoice_id: number; amount_cents: number }[] = [];
    for (const inv of openInvoices) {
      const text = selected[inv.id];
      if (text === undefined) continue;
      const cents = parseMoneyToCents(text);
      if (cents === null || cents <= 0) {
        rowErrors.set(inv.id, "Enter a dollar amount greater than zero.");
        continue;
      }
      if (cents > inv.balance_cents) {
        rowErrors.set(inv.id, "Exceeds the invoice balance.");
        continue;
      }
      total += cents;
      allocations.push({ invoice_id: inv.id, amount_cents: cents });
    }
    const overTotal = total > deposit.remaining_cents;
    return { total, rowErrors, allocations, overTotal };
  }, [selected, openInvoices, deposit.remaining_cents]);

  const canSave =
    checks.allocations.length > 0 && checks.rowErrors.size === 0 && !checks.overTotal && !saving;

  function toggle(inv: InvoiceWithBalance, on: boolean) {
    setSelected((prev) => {
      const next = { ...prev };
      if (!on) {
        delete next[inv.id];
        return next;
      }
      const used = Object.entries(prev).reduce(
        (sum, [, text]) => sum + (parseMoneyToCents(text) ?? 0),
        0,
      );
      const room = Math.max(0, deposit.remaining_cents - used);
      next[inv.id] = centsToDollarText(Math.min(inv.balance_cents, room || inv.balance_cents));
      return next;
    });
  }

  async function save() {
    setError(null);
    setSaving(true);
    try {
      await confirmMatch(
        repos,
        {
          transaction_id: deposit.transaction_id,
          allocations: checks.allocations,
          rule: "combination",
          confidence: "medium",
        },
        { source: "manual" },
      );
      onLinked();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      title="Link to invoices"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!canSave}
            loading={saving}
            onClick={() => void save()}
          >
            Link deposit
          </Button>
        </>
      }
    >
      <div className="settings-stack">
        <p>
          Deposit {depositLabel(deposit)}: remaining{" "}
          <Money cents={deposit.remaining_cents} tone="none" />
        </p>
        {openInvoices.length === 0 ? (
          <EmptyState title="No open invoices" description="This business has nothing to pay." />
        ) : (
          openInvoices.map((inv) => {
            const label = inv.number ?? `Invoice ${inv.id}`;
            const on = selected[inv.id] !== undefined;
            return (
              <div key={inv.id} className="toolbar-row">
                <Checkbox
                  label={
                    <>
                      {label} - {inv.customer_name} (balance{" "}
                      <Money cents={inv.balance_cents} tone="none" />)
                    </>
                  }
                  checked={on}
                  onChange={(e) => toggle(inv, e.target.checked)}
                />
                {on && (
                  <Field label={`Allocation for ${label}`} error={checks.rowErrors.get(inv.id)}>
                    <TextInput
                      inputMode="decimal"
                      value={selected[inv.id]}
                      onChange={(e) => setSelected((p) => ({ ...p, [inv.id]: e.target.value }))}
                    />
                  </Field>
                )}
              </div>
            );
          })
        )}
        <p>
          Allocated: <Money cents={checks.total} tone="none" />
        </p>
        {checks.overTotal && (
          <InlineAlert tone="error">
            The allocation total exceeds the deposit remaining.
          </InlineAlert>
        )}
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- page

type Dialogs =
  | { kind: "link"; deposit: DepositCandidate }
  | { kind: "ignore"; deposit: DepositCandidate }
  | { kind: "payment"; payment: UnlinkedPayment };

export function DepositMatchingPage({ repos, onOpenPage }: BusinessPageProps) {
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [data, setData] = useState<LedgerData | null>(null);
  const [showIgnored, setShowIgnored] = useState(false);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [dismissed, setDismissed] = useState<Set<number>>(new Set());
  const [dialog, setDialog] = useState<Dialogs | null>(null);
  const [ignoreReason, setIgnoreReason] = useState("");
  const [paymentDeposit, setPaymentDeposit] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  // Success messages wait for the reload so the message and the data are always consistent.
  const pendingNotice = useRef<string | null>(null);
  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const [accounts, deposits, suggestions, invoices, unlinked] = await Promise.all([
          listDepositAccounts(repos, businessId),
          listDepositCandidates(repos, businessId, { includeIgnored: true }),
          suggestDepositMatches(repos, businessId),
          listInvoices(repos, { business_id: businessId }),
          listUnlinkedPayments(repos, businessId),
        ]);
        if (cancelled) return;
        setData({
          hasDepositAccounts: accounts.length > 0,
          deposits,
          suggestions,
          invoices,
          unlinked,
        });
        setPageError(null);
        if (pendingNotice.current !== null) {
          setNotice(pendingNotice.current);
          pendingNotice.current = null;
        }
      } catch (e) {
        if (!cancelled) {
          pendingNotice.current = null;
          setPageError(errorMessage(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, reloadTick]);

  const depositById = useMemo(
    () => new Map((data?.deposits ?? []).map((d) => [d.transaction_id, d])),
    [data],
  );
  const invoiceById = useMemo(() => new Map((data?.invoices ?? []).map((i) => [i.id, i])), [data]);
  const openInvoices = useMemo(
    () =>
      (data?.invoices ?? []).filter(
        (i) => i.kind === "invoice" && i.status === "sent" && i.balance_cents > 0,
      ),
    [data],
  );
  const rangeError =
    dateFrom !== "" && dateTo !== "" && dateFrom > dateTo
      ? "From date must be on or before the To date."
      : undefined;
  const inDateRange = useCallback(
    (date: string) =>
      rangeError === undefined &&
      (dateFrom === "" || date >= dateFrom) &&
      (dateTo === "" || date <= dateTo),
    [rangeError, dateFrom, dateTo],
  );
  const visibleSuggestions = useMemo(
    () =>
      (data?.suggestions ?? []).filter((s) => {
        if (dismissed.has(s.transaction_id)) return false;
        const date = depositById.get(s.transaction_id)?.date;
        return date === undefined || inDateRange(date) || rangeError !== undefined;
      }),
    [data, dismissed, depositById, inDateRange, rangeError],
  );
  const visibleDeposits = useMemo(
    () =>
      (data?.deposits ?? []).filter(
        (d) => (showIgnored || !d.ignored) && (rangeError !== undefined || inDateRange(d.date)),
      ),
    [data, showIgnored, inDateRange, rangeError],
  );

  function closeDialog() {
    setDialog(null);
    setDialogError(null);
    setIgnoreReason("");
    setPaymentDeposit("");
  }

  async function run(action: () => Promise<void>, message: string): Promise<boolean> {
    setBusy(true);
    setPageError(null);
    setNotice(null);
    pendingNotice.current = null;
    try {
      await action();
      pendingNotice.current = message;
      reload();
      return true;
    } catch (e) {
      setPageError(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function confirmAllHigh() {
    const high = visibleSuggestions.filter((s) => s.confidence === "high");
    setBusy(true);
    setPageError(null);
    setNotice(null);
    pendingNotice.current = null;
    let done = 0;
    try {
      for (const s of high) {
        await confirmMatch(repos, s);
        done += 1;
      }
      pendingNotice.current = `Confirmed ${done} high-confidence match${done === 1 ? "" : "es"}.`;
    } catch (e) {
      setPageError(`Confirmed ${done} of ${high.length}; then: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
      reload();
    }
  }

  async function submitIgnore(deposit: DepositCandidate) {
    setDialogError(null);
    setBusy(true);
    try {
      await ignoreDeposit(repos, deposit.transaction_id, ignoreReason);
      closeDialog();
      setNotice(null);
      pendingNotice.current = "Deposit marked as not an invoice payment.";
      reload();
    } catch (e) {
      setDialogError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitPaymentLink(payment: UnlinkedPayment) {
    setDialogError(null);
    setBusy(true);
    try {
      await linkExistingPayment(repos, payment.payment_id, Number(paymentDeposit));
      closeDialog();
      setNotice(null);
      pendingNotice.current = "Payment linked to the deposit.";
      reload();
    } catch (e) {
      setDialogError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const suggestionColumns: Array<DataTableColumn<MatchSuggestion>> = [
    {
      id: "date",
      header: "Date",
      cell: (s) => depositById.get(s.transaction_id)?.date ?? "",
    },
    {
      id: "account",
      header: "Account",
      cell: (s) => depositById.get(s.transaction_id)?.account_name ?? "",
    },
    {
      id: "payee",
      header: "Payee",
      cell: (s) => depositById.get(s.transaction_id)?.payee_name ?? "",
    },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      cell: (s) => (
        <Money cents={depositById.get(s.transaction_id)?.amount_cents ?? 0} tone="none" />
      ),
    },
    {
      id: "invoices",
      header: "Invoices",
      cell: (s) => (
        <span>
          {s.allocations.map((a, i) => {
            const inv = invoiceById.get(a.invoice_id);
            return (
              <span key={a.invoice_id}>
                {i > 0 ? ", " : ""}
                {inv?.number ?? `#${a.invoice_id}`} (<Money cents={a.amount_cents} tone="none" />)
              </span>
            );
          })}
        </span>
      ),
    },
    {
      id: "rule",
      header: "Rule",
      cell: (s) => (s.rule === "exact" ? "Exact amount" : "Combination"),
    },
    { id: "confidence", header: "Confidence", cell: (s) => s.confidence },
    {
      id: "actions",
      header: "Actions",
      cell: (s) => (
        <span className="ui-toolbar-inline">
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => void run(() => confirmMatch(repos, s), "Match confirmed.")}
          >
            Confirm
          </Button>{" "}
          <Button
            size="sm"
            onClick={() => setDismissed((prev) => new Set(prev).add(s.transaction_id))}
          >
            Dismiss
          </Button>
        </span>
      ),
    },
  ];

  const depositColumns: Array<DataTableColumn<DepositCandidate>> = [
    { id: "date", header: "Date", cell: (d) => d.date },
    { id: "account", header: "Account", cell: (d) => d.account_name },
    { id: "payee", header: "Payee", cell: (d) => d.payee_name ?? "" },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      cell: (d) => <Money cents={d.amount_cents} tone="none" />,
    },
    {
      id: "remaining",
      header: "Remaining",
      align: "end",
      cell: (d) => <Money cents={d.remaining_cents} tone="none" />,
    },
    {
      id: "actions",
      header: "Actions",
      cell: (d) =>
        d.ignored ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void run(() => unignoreDeposit(repos, d.transaction_id), "Deposit unignored.")
            }
          >
            Unignore
          </Button>
        ) : (
          <span className="ui-toolbar-inline">
            <Button
              size="sm"
              variant="primary"
              onClick={() => setDialog({ kind: "link", deposit: d })}
            >
              Link to invoices
            </Button>{" "}
            <Button size="sm" onClick={() => setDialog({ kind: "ignore", deposit: d })}>
              Not an invoice payment
            </Button>
          </span>
        ),
    },
  ];

  const paymentColumns: Array<DataTableColumn<UnlinkedPayment>> = [
    { id: "date", header: "Paid", cell: (p) => p.paid_date },
    { id: "invoice", header: "Invoice", cell: (p) => p.invoice_number ?? `#${p.invoice_id}` },
    { id: "customer", header: "Customer", cell: (p) => p.customer_name },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      cell: (p) => <Money cents={p.amount_cents} tone="none" />,
    },
    { id: "source", header: "Source", cell: (p) => p.source },
    {
      id: "actions",
      header: "Actions",
      cell: (p) => (
        <Button size="sm" onClick={() => setDialog({ kind: "payment", payment: p })}>
          Link deposit
        </Button>
      ),
    },
  ];

  const highCount = visibleSuggestions.filter((s) => s.confidence === "high").length;

  return (
    <section className="page">
      <PageHeader title="Deposits & Matching" />
      <BusinessPicker repos={repos} value={businessId} onChange={setBusinessId} />
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
      {pageError !== null && <InlineAlert tone="error">{pageError}</InlineAlert>}
      {data !== null && !data.hasDepositAccounts && (
        <InlineAlert tone="info" title="No deposit accounts">
          Choose which accounts receive this business's payments so deposits can be matched.{" "}
          <Button size="sm" onClick={() => onOpenPage("settings")}>
            Open Settings
          </Button>
        </InlineAlert>
      )}
      {data !== null && (
        <>
          <h2>Suggested matches</h2>
          <div className="toolbar-row">
            <Button
              variant="primary"
              disabled={busy || highCount === 0}
              onClick={() => void confirmAllHigh()}
            >
              Confirm all high-confidence
            </Button>
          </div>
          <DataTable
            aria-label="Suggested matches"
            columns={suggestionColumns}
            rows={visibleSuggestions}
            getRowId={(s) => String(s.transaction_id)}
            zebra
            emptyState={<EmptyState title="No suggested matches" />}
          />

          <h2>Unmatched deposits</h2>
          <div className="toolbar-row">
            <Field label="From date" error={rangeError}>
              {(props) => (
                <DateInput
                  id={props.id}
                  aria-label="From date"
                  aria-invalid={props["aria-invalid"]}
                  aria-describedby={props["aria-describedby"]}
                  value={dateFrom}
                  onChange={setDateFrom}
                />
              )}
            </Field>
            <Field label="To date">
              {(props) => (
                <DateInput id={props.id} aria-label="To date" value={dateTo} onChange={setDateTo} />
              )}
            </Field>
            <Checkbox
              label="Show ignored"
              checked={showIgnored}
              onChange={(e) => setShowIgnored(e.target.checked)}
            />
          </div>
          <DataTable
            aria-label="Unmatched deposits"
            columns={depositColumns}
            rows={visibleDeposits}
            getRowId={(d) => String(d.transaction_id)}
            zebra
            emptyState={<EmptyState title="No unmatched deposits" />}
          />

          <h2>Payments not linked to a deposit</h2>
          <DataTable
            aria-label="Payments not linked to a deposit"
            columns={paymentColumns}
            rows={data.unlinked}
            getRowId={(p) => String(p.payment_id)}
            zebra
            emptyState={<EmptyState title="No unlinked payments" />}
          />
        </>
      )}

      {dialog?.kind === "link" && (
        <LinkDialog
          repos={repos}
          deposit={dialog.deposit}
          openInvoices={openInvoices}
          onClose={closeDialog}
          onLinked={() => {
            closeDialog();
            setNotice(null);
            pendingNotice.current = "Deposit linked to invoices.";
            reload();
          }}
        />
      )}
      {dialog?.kind === "ignore" && (
        <Dialog
          open
          title="Not an invoice payment"
          onClose={closeDialog}
          footer={
            <>
              <Button variant="secondary" onClick={closeDialog}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={busy}
                onClick={() => void submitIgnore(dialog.deposit)}
              >
                Ignore deposit
              </Button>
            </>
          }
        >
          <div className="settings-stack">
            <p>Deposit {depositLabel(dialog.deposit)} will be hidden from matching.</p>
            <Field label="Reason (optional)">
              <TextInput value={ignoreReason} onChange={(e) => setIgnoreReason(e.target.value)} />
            </Field>
            {dialogError !== null && <InlineAlert tone="error">{dialogError}</InlineAlert>}
          </div>
        </Dialog>
      )}
      {dialog?.kind === "payment" && (
        <Dialog
          open
          title="Link deposit"
          onClose={closeDialog}
          footer={
            <>
              <Button variant="secondary" onClick={closeDialog}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={paymentDeposit === ""}
                loading={busy}
                onClick={() => void submitPaymentLink(dialog.payment)}
              >
                Link payment
              </Button>
            </>
          }
        >
          <div className="settings-stack">
            <Field label="Deposit">
              <Select value={paymentDeposit} onChange={(e) => setPaymentDeposit(e.target.value)}>
                <option value="">Choose a deposit</option>
                {(data?.deposits ?? [])
                  .filter((d) => !d.ignored && d.remaining_cents >= dialog.payment.amount_cents)
                  .map((d) => (
                    <option key={d.transaction_id} value={String(d.transaction_id)}>
                      {depositLabel(d)} (remaining ${centsToDollarText(d.remaining_cents)})
                    </option>
                  ))}
              </Select>
            </Field>
            {dialogError !== null && <InlineAlert tone="error">{dialogError}</InlineAlert>}
          </div>
        </Dialog>
      )}
    </section>
  );
}
