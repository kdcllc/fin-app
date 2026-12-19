/**
 * Missing Receipts tab: a business's expense transactions for a year with no receipt linked,
 * with an Attach Receipt action per row that stores the file already linked to it.
 */
import { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Paperclip } from "lucide-react";
import {
  RECEIPT_EVIDENCE_THRESHOLD_CENTS,
  type Business,
  type MissingReceiptRow,
  type Repositories,
} from "../../../core";
import {
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  Select,
  Spinner,
  Toast,
  TOAST_LONG_DURATION_MS,
  type DataTableColumn,
} from "../../../components";
import { addReceiptFile, RECEIPT_EXTENSIONS } from "../../../receipt-library";
import type { OpenPage } from "../../types";
import { missingReceipts } from "./missing";
import { defaultBusiness, fundingAccountOf, yearOptions } from "./receipt-view";

interface Props {
  repos: Repositories;
  businesses: Business[];
  onAdded: () => void;
  onOpenPage: OpenPage;
}

function errorText(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

export function MissingReceiptsTab({ repos, businesses, onAdded, onOpenPage }: Props) {
  const [businessId, setBusinessId] = useState<number | null>(
    defaultBusiness(businesses)?.id ?? businesses[0]?.id ?? null,
  );
  const [year, setYear] = useState(new Date().getFullYear());
  const [overThreshold, setOverThreshold] = useState(false);
  const [rows, setRows] = useState<MissingReceiptRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await missingReceipts(
          repos,
          businessId,
          year,
          overThreshold ? RECEIPT_EVIDENCE_THRESHOLD_CENTS : 0,
        );
        if (!cancelled) setRows(list);
      } catch (e) {
        if (cancelled) return;
        setRows([]);
        setError(`Could not list expenses: ${errorText(e)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, year, overThreshold, tick]);

  if (businesses.length === 0) {
    return (
      <EmptyState
        title="No business set up"
        description="Missing receipts are listed per business. Set up a business to see which of its expenses have no receipt."
      />
    );
  }

  const business = businesses.find((b) => b.id === businessId) ?? null;

  async function attach(row: MissingReceiptRow): Promise<void> {
    if (business === null) return;
    const chosen = await open({
      multiple: false,
      directory: false,
      title: `Receipt for ${row.payee_label} on ${row.date}`,
      filters: [{ name: "Receipts", extensions: RECEIPT_EXTENSIONS }],
    });
    if (typeof chosen !== "string") return;
    setBusyId(row.transaction_id);
    setError(null);
    try {
      const result = await addReceiptFile(
        repos,
        chosen,
        { id: business.id, name: business.name },
        row.transaction_id,
      );
      setStatus(`Receipt attached to ${row.payee_label} on ${row.date}`);
      if (result.warning) setError(result.warning);
      onAdded();
      reload();
    } catch (e) {
      setError(`Could not attach the receipt: ${errorText(e)}`);
    } finally {
      setBusyId(null);
    }
  }

  async function openRegister(row: MissingReceiptRow): Promise<void> {
    const accountId = await fundingAccountOf(repos, row.transaction_id);
    if (accountId !== null)
      onOpenPage("register", { accountId, transactionId: row.transaction_id });
  }

  const columns: DataTableColumn<MissingReceiptRow>[] = [
    { id: "date", header: "Date", width: "sm", sortValue: (r) => r.date, cell: (r) => r.date },
    {
      id: "payee",
      header: "Payee",
      width: "fill",
      sortValue: (r) => r.payee_label.toLowerCase(),
      cell: (r) => (
        <span className="receipts-grid__text" title={r.memo ?? r.payee_label}>
          {r.payee_label}
        </span>
      ),
    },
    {
      id: "category",
      header: "Category",
      width: "md",
      sortValue: (r) => r.category_label,
      cell: (r) => (
        <span className="receipts-grid__text" title={r.category_label}>
          {r.category_label}
        </span>
      ),
    },
    {
      id: "amount",
      header: "Amount",
      width: "sm",
      align: "end",
      sortValue: (r) => r.amount_cents,
      cell: (r) => <Money cents={r.amount_cents} />,
    },
    {
      id: "actions",
      header: <span className="ui-visually-hidden">Actions</span>,
      width: "md",
      align: "end",
      cell: (r) => (
        <span className="receipts-row-actions">
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Open ${r.payee_label} on ${r.date} in its register`}
            onClick={() => void openRegister(r)}
          >
            Register
          </Button>
          <Button
            size="sm"
            disabled={busyId !== null}
            aria-label={`Attach a receipt to ${r.payee_label} on ${r.date}`}
            onClick={() => void attach(r)}
          >
            <Paperclip size={16} aria-hidden="true" />
            {busyId === r.transaction_id ? "Attaching…" : "Attach Receipt…"}
          </Button>
        </span>
      ),
    },
  ];

  const totalMissing = (rows ?? []).reduce((s, r) => s + r.amount_cents, 0);

  return (
    <div className="receipts-tab">
      <Toast
        message={status}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setStatus(null)}
      />
      <div className="receipts-toolbar">
        <label className="receipts-toolbar__field">
          <span>Business</span>
          <Select
            name="missing-business"
            value={businessId === null ? "" : String(businessId)}
            onChange={(e) => setBusinessId(Number(e.target.value))}
          >
            {businesses.map((b) => (
              <option key={b.id} value={String(b.id)}>
                {b.name}
              </option>
            ))}
          </Select>
        </label>
        <label className="receipts-toolbar__field">
          <span>Year</span>
          <Select
            name="missing-year"
            value={String(year)}
            onChange={(e) => setYear(Number(e.target.value))}
          >
            {yearOptions().map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </Select>
        </label>
        <Checkbox
          label="Only $75 and over"
          checked={overThreshold}
          onChange={(e) => setOverThreshold(e.target.checked)}
        />
      </div>
      <p className="receipts-muted receipts-hint">
        The IRS expects a receipt for lodging of any amount and for most other travel, meal, gift
        and transport expenses of $75 or more.
      </p>
      {error !== null && <InlineAlert tone="warning">{error}</InlineAlert>}
      {rows === null ? (
        <Spinner label="Finding expenses without receipts…" />
      ) : (
        <>
          <p className="receipts-summary" aria-live="polite">
            {rows.length === 0 ? (
              `Every ${business?.name ?? ""} expense in ${year} has a receipt.`
            ) : (
              <>
                {rows.length} {rows.length === 1 ? "expense" : "expenses"} without a receipt ·{" "}
                <Money cents={totalMissing} />
              </>
            )}
          </p>
          {rows.length > 0 && (
            <DataTable
              aria-label="Expenses without a receipt"
              className="receipts-grid"
              columns={columns}
              rows={rows}
              getRowId={(r) => String(r.transaction_id)}
              zebra
            />
          )}
        </>
      )}
    </div>
  );
}
