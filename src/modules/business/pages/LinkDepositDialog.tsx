/**
 * Shared "Link deposit to invoices" dialog: splits one bank deposit across a business's open
 * invoices by hand. It starts from a fixed deposit or lets the user pick one, can pre-tick
 * invoices, filters by customer and can "Fill oldest first". All data goes through `src/core`;
 * money is integer cents. Manual links keep partial amounts and never write anything off.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  Select,
  Spinner,
  TextInput,
} from "../../../components";
import {
  confirmMatch,
  isOpenInvoice,
  listDepositCandidates,
  listInvoices,
  parseMoneyToCents,
  type DepositCandidate,
  type InvoiceWithBalance,
  type Repositories,
} from "../../../core";
import { formatCents } from "../../../ui-format";

export interface LinkDepositDialogProps {
  repos: Repositories;
  businessId: number;
  /** The deposit to link; without it the dialog shows a deposit picker. */
  deposit?: DepositCandidate;
  /** Invoices ticked when the dialog opens (ids that are not open are ignored). */
  preselectInvoiceIds?: number[];
  onClose: () => void;
  onLinked: (linkedCount: number) => void;
}

/** One ticked invoice: the amount text and whether the user typed it (vs. a computed default). */
interface Allocation {
  text: string;
  edited: boolean;
}

type Allocations = Record<number, Allocation>;

const ALL_CUSTOMERS = "";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Cents -> plain dollar text by integer string arithmetic (no float math). */
function centsToDollarText(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Open invoices in (issue_date, id) order; a missing issue date sorts first. */
function byIssueDateThenId(a: InvoiceWithBalance, b: InvoiceWithBalance): number {
  const da = a.issue_date ?? "";
  const db = b.issue_date ?? "";
  if (da !== db) return da < db ? -1 : 1;
  return a.id - b.id;
}

function depositText(d: DepositCandidate): string {
  return [d.date, d.account_name, d.payee_name].filter((part) => part).join(" · ");
}

function invoiceLabel(inv: InvoiceWithBalance): string {
  return inv.number ?? `Invoice ${inv.id}`;
}

/**
 * Recomputes the amount of every ticked row the user has not edited: the edited rows keep their
 * amounts, then the others, in invoice order, get min(balance, room left on the deposit).
 */
function recomputeDefaults(
  current: Allocations,
  invoices: InvoiceWithBalance[],
  remainingCents: number,
): Allocations {
  let room = remainingCents;
  for (const alloc of Object.values(current)) {
    if (alloc.edited) room -= Math.max(0, parseMoneyToCents(alloc.text) ?? 0);
  }
  room = Math.max(0, room);
  const next: Allocations = { ...current };
  for (const inv of invoices) {
    const alloc = current[inv.id];
    if (alloc === undefined || alloc.edited) continue;
    const cents = Math.min(inv.balance_cents, room);
    room -= cents;
    next[inv.id] = { text: centsToDollarText(cents), edited: false };
  }
  return next;
}

export function LinkDepositDialog({
  repos,
  businessId,
  deposit,
  preselectInvoiceIds,
  onClose,
  onLinked,
}: LinkDepositDialogProps) {
  const [invoices, setInvoices] = useState<InvoiceWithBalance[] | null>(null);
  const [deposits, setDeposits] = useState<DepositCandidate[]>([]);
  const [pickedId, setPickedId] = useState("");
  const [allocations, setAllocations] = useState<Allocations>({});
  const [customerFilter, setCustomerFilter] = useState(ALL_CUSTOMERS);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The starting deposit and pre-ticked ids are fixed for the dialog's lifetime.
  const [initial] = useState(() => ({ deposit, preselect: preselectInvoiceIds ?? [] }));

  // Loaded once per dialog: the open invoices, the pickable deposits, and the pre-ticked rows.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [all, candidates] = await Promise.all([
          listInvoices(repos, { business_id: businessId }),
          initial.deposit === undefined
            ? listDepositCandidates(repos, businessId)
            : Promise.resolve([]),
        ]);
        if (cancelled) return;
        const open = all.filter(isOpenInvoice).sort(byIssueDateThenId);
        const openIds = new Set(open.map((inv) => inv.id));
        const ticked: Allocations = {};
        for (const id of initial.preselect) {
          if (openIds.has(id)) ticked[id] = { text: "", edited: false };
        }
        setInvoices(open);
        setDeposits(candidates.filter((d) => !d.ignored && d.remaining_cents > 0));
        setAllocations(
          initial.deposit === undefined
            ? ticked
            : recomputeDefaults(ticked, open, initial.deposit.remaining_cents),
        );
        setLoadError(null);
      } catch (e) {
        if (!cancelled) setLoadError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, initial]);

  const chosen: DepositCandidate | null =
    deposit ?? deposits.find((d) => String(d.transaction_id) === pickedId) ?? null;
  const openInvoices = useMemo(() => invoices ?? [], [invoices]);

  const customers = useMemo(() => {
    const byId = new Map<number, string>();
    for (const inv of openInvoices) byId.set(inv.customer_id, inv.customer_name);
    return [...byId].sort((a, b) => a[1].localeCompare(b[1]) || a[0] - b[0]);
  }, [openInvoices]);

  const visibleInvoices = useMemo(
    () =>
      customerFilter === ALL_CUSTOMERS
        ? openInvoices
        : openInvoices.filter((inv) => String(inv.customer_id) === customerFilter),
    [openInvoices, customerFilter],
  );

  const remainingCents = chosen?.remaining_cents ?? 0;
  const checks = useMemo(() => {
    let total = 0;
    const rowErrors = new Map<number, string>();
    const parsed: { invoice_id: number; amount_cents: number }[] = [];
    for (const inv of openInvoices) {
      const alloc = allocations[inv.id];
      if (alloc === undefined) continue;
      // A pre-ticked row waiting for a deposit has no amount yet; it is not an error.
      if (alloc.text === "" && !alloc.edited) continue;
      const cents = parseMoneyToCents(alloc.text);
      if (cents === null || cents <= 0) {
        rowErrors.set(inv.id, "Enter a dollar amount greater than zero.");
        continue;
      }
      if (cents > inv.balance_cents) {
        rowErrors.set(inv.id, "Exceeds the invoice balance.");
        continue;
      }
      total += cents;
      parsed.push({ invoice_id: inv.id, amount_cents: cents });
    }
    const overTotal = chosen !== null && total > remainingCents;
    return { total, rowErrors, allocations: parsed, overTotal };
  }, [allocations, openInvoices, chosen, remainingCents]);

  const tickedCount = Object.keys(allocations).length;
  const hiddenTicked = tickedCount - visibleInvoices.filter((inv) => allocations[inv.id]).length;
  const canSave =
    chosen !== null &&
    checks.allocations.length > 0 &&
    checks.allocations.length === tickedCount &&
    checks.rowErrors.size === 0 &&
    !checks.overTotal &&
    !saving;

  function pickDeposit(value: string) {
    setPickedId(value);
    const next = deposits.find((d) => String(d.transaction_id) === value);
    if (next !== undefined) {
      setAllocations((prev) => recomputeDefaults(prev, openInvoices, next.remaining_cents));
    }
  }

  function toggle(inv: InvoiceWithBalance, on: boolean) {
    setAllocations((prev) => {
      const next = { ...prev };
      if (!on) {
        delete next[inv.id];
        return next;
      }
      if (chosen === null) {
        next[inv.id] = { text: "", edited: false };
        return next;
      }
      const used = Object.values(prev).reduce(
        (sum, alloc) => sum + (parseMoneyToCents(alloc.text) ?? 0),
        0,
      );
      const room = Math.max(0, chosen.remaining_cents - used);
      next[inv.id] = {
        text: centsToDollarText(Math.min(inv.balance_cents, room || inv.balance_cents)),
        edited: false,
      };
      return next;
    });
  }

  function fillOldestFirst() {
    if (chosen === null) return;
    let room = chosen.remaining_cents;
    const next: Allocations = {};
    for (const inv of visibleInvoices) {
      if (room <= 0) break;
      const cents = Math.min(inv.balance_cents, room);
      room -= cents;
      next[inv.id] = { text: centsToDollarText(cents), edited: false };
    }
    setAllocations(next);
  }

  async function save() {
    if (chosen === null) return;
    setError(null);
    setSaving(true);
    try {
      await confirmMatch(
        repos,
        {
          transaction_id: chosen.transaction_id,
          allocations: checks.allocations,
          rule: "combination",
          confidence: "medium",
        },
        { source: "manual" },
      );
      onLinked(checks.allocations.length);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      title="Link deposit to invoices"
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
        {loadError !== null && <InlineAlert tone="error">{loadError}</InlineAlert>}
        {invoices === null ? (
          loadError === null && <Spinner />
        ) : (
          <>
            {deposit !== undefined ? (
              <p>
                Deposit {depositText(deposit)}: remaining{" "}
                <Money cents={deposit.remaining_cents} tone="none" />
              </p>
            ) : deposits.length === 0 ? (
              <EmptyState
                title="No deposits to link"
                description="This business has no deposit with money left to link."
              />
            ) : (
              <Field label="Deposit">
                <Select value={pickedId} onChange={(e) => pickDeposit(e.target.value)}>
                  <option value="">Choose a deposit</option>
                  {deposits.map((d) => (
                    <option key={d.transaction_id} value={String(d.transaction_id)}>
                      {depositText(d)} · {formatCents(d.remaining_cents)}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {deposit?.ignored && (
              <InlineAlert tone="info">
                This deposit was marked as not an invoice payment. Linking it still works.
              </InlineAlert>
            )}
            {openInvoices.length === 0 ? (
              <EmptyState
                title="No open invoices"
                description="This business has nothing to pay."
              />
            ) : (
              <>
                <div className="toolbar-row">
                  <Field label="Customer">
                    <Select
                      value={customerFilter}
                      onChange={(e) => setCustomerFilter(e.target.value)}
                    >
                      <option value={ALL_CUSTOMERS}>All customers</option>
                      {customers.map(([id, name]) => (
                        <option key={id} value={String(id)}>
                          {name}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Button disabled={chosen === null} onClick={fillOldestFirst}>
                    Fill oldest first
                  </Button>
                </div>
                {visibleInvoices.map((inv) => {
                  const label = invoiceLabel(inv);
                  const alloc = allocations[inv.id];
                  return (
                    <div key={inv.id} className="toolbar-row">
                      <Checkbox
                        label={
                          <>
                            {label} - {inv.customer_name} (balance{" "}
                            <Money cents={inv.balance_cents} tone="none" />)
                          </>
                        }
                        checked={alloc !== undefined}
                        onChange={(e) => toggle(inv, e.target.checked)}
                      />
                      {alloc !== undefined && (
                        <Field
                          label={`Allocation for ${label}`}
                          error={checks.rowErrors.get(inv.id)}
                        >
                          <TextInput
                            inputMode="decimal"
                            value={alloc.text}
                            onChange={(e) => {
                              const text = e.target.value;
                              setAllocations((p) => ({ ...p, [inv.id]: { text, edited: true } }));
                            }}
                          />
                        </Field>
                      )}
                    </div>
                  );
                })}
                {hiddenTicked > 0 && <p>{hiddenTicked} ticked invoice(s) hidden by the filter</p>}
              </>
            )}
            <p>
              Allocated: <Money cents={checks.total} tone="none" />
            </p>
            {chosen !== null && (
              <p>
                Left on deposit: <Money cents={remainingCents - checks.total} tone="none" />
              </p>
            )}
            {checks.overTotal && (
              <InlineAlert tone="error">
                The allocation total exceeds the deposit remaining.
              </InlineAlert>
            )}
            {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
          </>
        )}
      </div>
    </Dialog>
  );
}
