/**
 * Receipts tab: filters, Add Receipts and the receipt grid. Clicking a receipt (or its Edit
 * button) opens its detail in a dialog over the grid, so a long year list needs no scrolling.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Pencil, Plus } from "lucide-react";
import {
  suggestPageRegions,
  type Business,
  type ReceiptPageRange,
  type ReceiptRow,
  type Repositories,
} from "../../../core";
import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  InlineAlert,
  Money,
  Select,
  Spinner,
  TextInput,
  Toast,
  TOAST_LONG_DURATION_MS,
  type DataTableColumn,
} from "../../../components";
import {
  addReceiptFile,
  addReceiptScanParts,
  libraryFilePath,
  readReceiptScan,
  splitSavedReceipt,
  RECEIPT_EXTENSIONS,
  type AddReceiptResult,
  type ReceiptScan,
} from "../../../receipt-library";
import { useAccountChanges } from "../../../account-changes";
import type { OpenPage } from "../../types";
import { ReceiptDetail } from "./ReceiptDetail";
import { ReceiptSplitDialog } from "./ReceiptSplitDialog";
import { businessKey, defaultBusiness, receiptLabel, yearOptions } from "./receipt-view";

interface Props {
  repos: Repositories;
  businesses: Business[];
  /** Changes when receipts were added elsewhere on the page. */
  version: number;
  onOpenPage: OpenPage;
}

type LinkFilter = "all" | "unlinked" | "linked";

function errorText(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

export function ReceiptsTab({ repos, businesses, version, onOpenPage }: Props) {
  const [rows, setRows] = useState<ReceiptRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [business, setBusiness] = useState<string>("all");
  const [year, setYear] = useState<string>(String(new Date().getFullYear()));
  const [linkFilter, setLinkFilter] = useState<LinkFilter>("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  // The receipt open in the detail dialog (null: closed). Selecting a row opens it.
  const [editingId, setEditingId] = useState<number | null>(null);
  /** A multi-page PDF waiting for the person to say where each receipt starts. */
  const [splitting, setSplitting] = useState<{
    scan: ReceiptScan;
    mode: "add" | "split";
    resolve: (ranges: ReceiptPageRange[] | null) => void;
  } | null>(null);

  const [tick, setTick] = useState(0);
  /** Payees (and accounts) changed on another page: reload names and pickers. */
  const { version: changes } = useAccountChanges();
  /** A receipt to select after the next load (the last one added). */
  const preferRef = useRef<number | null>(null);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await repos.receipts.list({
          businessId:
            business === "all" ? undefined : business === "personal" ? null : Number(business),
          year: year === "all" ? undefined : Number(year),
          linked: linkFilter === "all" ? undefined : linkFilter === "linked",
          search: search.trim() === "" ? undefined : search,
        });
        if (cancelled) return;
        const prefer = preferRef.current;
        preferRef.current = null;
        setRows(list);
        setSelectedId((id) => {
          if (prefer !== null && list.some((r) => r.id === prefer)) return prefer;
          return id !== null && list.some((r) => r.id === id) ? id : (list[0]?.id ?? null);
        });
      } catch (e) {
        if (cancelled) return;
        setRows((r) => r ?? []);
        setError(`Could not load receipts: ${errorText(e)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, business, year, linkFilter, search, version, tick, changes]);

  /** The business new receipts go to: the filtered one, else the default business, else personal. */
  const target = useMemo(() => {
    if (business === "personal") return null;
    if (business !== "all") return businesses.find((b) => String(b.id) === business) ?? null;
    return defaultBusiness(businesses);
  }, [business, businesses]);

  /** Ask where each receipt of a multi-page scan starts; null = skip the file. */
  function askSplit(
    scan: ReceiptScan,
    mode: "add" | "split" = "add",
  ): Promise<ReceiptPageRange[] | null> {
    return new Promise((resolve) => setSplitting({ scan, mode, resolve }));
  }

  /** Split a saved receipt's file into several receipts, replacing the original record. */
  async function splitReceipt(receipt: ReceiptRow): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const path = await libraryFilePath(receipt.archived_path);
      const scan = await readReceiptScan(path, receipt.original_name);
      if (scan === null) {
        setError("This receipt's file could not be read, so it cannot be split.");
        return;
      }
      const ranges = await askSplit(scan, "split");
      if (ranges === null) return;
      const results = await splitSavedReceipt(repos, receipt, scan, ranges);
      if (results.length === 0) return;
      const problems = results
        .filter((r) => r.warning)
        .map((r) => `${r.receipt.original_name}: ${r.warning}`);
      setError(problems.length > 0 ? problems.join(" · ") : null);
      setStatus(`Split into ${results.length} receipts`);
      preferRef.current = results[0].receipt.id;
      reload();
    } catch (e) {
      setError(`Could not split the receipt: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  /**
   * Add one picked file: a PDF is read once, and split when it has several pages or its one
   * page looks like several receipts.
   */
  async function addOne(
    path: string,
    owner: { id: number; name: string } | null,
  ): Promise<AddReceiptResult[]> {
    const scan = await readReceiptScan(path);
    if (scan === null) return [await addReceiptFile(repos, path, owner)];
    const severalOnOnePage =
      scan.pageCount === 1 && scan.pages.some((p) => suggestPageRegions(p).length > 1);
    const ranges =
      scan.pageCount > 1 || severalOnOnePage
        ? await askSplit(scan)
        : [{ first: 1, last: scan.pageCount }];
    if (ranges === null) return [];
    return addReceiptScanParts(repos, scan, ranges, owner);
  }

  function finishSplit(ranges: ReceiptPageRange[] | null): void {
    splitting?.resolve(ranges);
    setSplitting(null);
  }

  async function addReceipts(): Promise<void> {
    const chosen = await open({
      multiple: true,
      directory: false,
      title: "Add receipts",
      filters: [{ name: "Receipts", extensions: RECEIPT_EXTENSIONS }],
    });
    const paths = chosen === null ? [] : Array.isArray(chosen) ? chosen : [chosen];
    if (paths.length === 0) return;
    setBusy(true);
    setStatus(null);
    const problems: string[] = [];
    let added = 0;
    let lastId: number | null = null;
    const owner = target === null ? null : { id: target.id, name: target.name };
    for (const path of paths) {
      try {
        const results = await addOne(path, owner);
        for (const result of results) {
          if (result.added) added += 1;
          lastId = result.receipt.id;
          if (result.warning) problems.push(`${result.receipt.original_name}: ${result.warning}`);
        }
      } catch (e) {
        problems.push(`${path.split(/[\\/]/).pop() ?? path}: ${errorText(e)}`);
      }
    }
    setBusy(false);
    setStatus(
      `Added ${added} ${added === 1 ? "receipt" : "receipts"} to ${target?.name ?? "Personal"}`,
    );
    setError(problems.length > 0 ? problems.join(" · ") : null);
    preferRef.current = lastId;
    reload();
  }

  const columns: DataTableColumn<ReceiptRow>[] = [
    {
      id: "date",
      header: "Date",
      width: "sm",
      sortValue: (r) => r.receipt_date,
      cell: (r) => r.receipt_date ?? <span className="receipts-muted">No date</span>,
    },
    {
      id: "merchant",
      header: "Merchant",
      width: "fill",
      sortValue: (r) => receiptLabel(r).toLowerCase(),
      cell: (r) => (
        <span className="receipts-grid__text" title={receiptLabel(r)}>
          {receiptLabel(r)}
        </span>
      ),
    },
    {
      id: "business",
      header: "Business",
      width: "md",
      sortValue: (r) => r.business_name ?? "Personal",
      cell: (r) => r.business_name ?? "Personal",
    },
    {
      id: "total",
      header: "Total",
      width: "sm",
      align: "end",
      sortValue: (r) => r.total_cents,
      cell: (r) =>
        r.total_cents === null ? (
          <span className="receipts-muted">—</span>
        ) : (
          <Money cents={r.total_cents} />
        ),
    },
    {
      id: "status",
      header: "Status",
      width: "sm",
      sortValue: (r) => (r.transaction_id === null ? 0 : 1),
      cell: (r) => (
        <span
          className={`receipts-badge receipts-badge--${r.transaction_id === null ? "open" : "linked"}`}
        >
          {r.transaction_id === null ? "Not linked" : "Linked"}
        </span>
      ),
    },
    {
      id: "edit",
      header: <span className="ui-visually-hidden">Actions</span>,
      width: "sm",
      align: "end",
      cell: (r) => (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Edit receipt ${receiptLabel(r)}`}
          onClick={(e) => {
            e.stopPropagation();
            setSelectedId(r.id);
            setEditingId(r.id);
          }}
        >
          <Pencil size={14} aria-hidden="true" /> Edit
        </Button>
      ),
    },
  ];

  const editing = rows?.find((r) => r.id === editingId) ?? null;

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
            name="receipt-business"
            value={business}
            onChange={(e) => setBusiness(e.target.value)}
          >
            <option value="all">All</option>
            <option value="personal">Personal</option>
            {businesses.map((b) => (
              <option key={b.id} value={businessKey(b.id)}>
                {b.name}
              </option>
            ))}
          </Select>
        </label>
        <label className="receipts-toolbar__field">
          <span>Year</span>
          <Select name="receipt-year" value={year} onChange={(e) => setYear(e.target.value)}>
            <option value="all">All years</option>
            {yearOptions().map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </Select>
        </label>
        <label className="receipts-toolbar__field">
          <span>Show</span>
          <Select
            name="receipt-linked"
            value={linkFilter}
            onChange={(e) => setLinkFilter(e.target.value as LinkFilter)}
          >
            <option value="all">All</option>
            <option value="unlinked">Not linked</option>
            <option value="linked">Linked</option>
          </Select>
        </label>
        <label className="receipts-toolbar__field receipts-toolbar__search">
          <span>Search</span>
          <TextInput
            type="search"
            name="receipt-search"
            autoComplete="off"
            placeholder="Merchant, note or receipt text…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <Button variant="primary" disabled={busy} onClick={() => void addReceipts()}>
          <Plus size={16} aria-hidden="true" />
          {busy ? "Adding…" : "Add Receipts…"}
        </Button>
      </div>
      {splitting !== null && (
        <ReceiptSplitDialog
          key={splitting.scan.path}
          scan={splitting.scan}
          mode={splitting.mode}
          onSave={(ranges) => finishSplit(ranges)}
          onCancel={() => finishSplit(null)}
        />
      )}
      {error !== null && <InlineAlert tone="warning">{error}</InlineAlert>}
      {rows === null ? (
        <Spinner label="Loading receipts…" />
      ) : rows.length === 0 &&
        business === "all" &&
        year === "all" &&
        search === "" &&
        linkFilter === "all" ? (
        <EmptyState
          title="No receipts yet"
          description="Add receipt PDFs or photos. They are copied into the book folder under receipts/, read, and matched to your transactions."
        />
      ) : (
        <>
          <DataTable
            aria-label="Receipts"
            className="receipts-grid"
            columns={columns}
            rows={rows}
            getRowId={(r) => String(r.id)}
            zebra
            selectedId={selectedId === null ? null : String(selectedId)}
            onSelect={(id) => {
              setSelectedId(Number(id));
              setEditingId(Number(id));
            }}
            emptyState={<p className="receipts-muted">No receipts match these filters.</p>}
          />
          <Dialog
            open={editing !== null}
            title={editing === null ? "Receipt" : receiptLabel(editing)}
            className="receipts-dialog"
            onClose={() => setEditingId(null)}
            footer={
              <Button variant="ghost" onClick={() => setEditingId(null)}>
                Close
              </Button>
            }
          >
            {editing !== null && (
              <ReceiptDetail
                key={editing.id}
                repos={repos}
                receipt={editing}
                businesses={businesses}
                inDialog
                onChanged={async (message) => {
                  if (message) setStatus(message);
                  reload();
                }}
                onOpenPage={(...args: Parameters<OpenPage>) => {
                  setEditingId(null);
                  onOpenPage(...args);
                }}
                onSplit={(r) => {
                  setEditingId(null);
                  void splitReceipt(r);
                }}
              />
            )}
          </Dialog>
        </>
      )}
    </div>
  );
}
