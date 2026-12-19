/** Receipts tab: filters, Add Receipts, the receipt grid and the selected receipt's detail. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Plus } from "lucide-react";
import type { Business, ReceiptRow, Repositories } from "../../../core";
import {
  Button,
  DataTable,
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
import { addReceiptFile, RECEIPT_EXTENSIONS } from "../../../receipt-library";
import type { OpenPage } from "../../types";
import { ReceiptDetail } from "./ReceiptDetail";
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

  const [tick, setTick] = useState(0);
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
  }, [repos, business, year, linkFilter, search, version, tick]);

  /** The business new receipts go to: the filtered one, else the default business, else personal. */
  const target = useMemo(() => {
    if (business === "personal") return null;
    if (business !== "all") return businesses.find((b) => String(b.id) === business) ?? null;
    return defaultBusiness(businesses);
  }, [business, businesses]);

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
    for (const path of paths) {
      try {
        const result = await addReceiptFile(
          repos,
          path,
          target === null ? null : { id: target.id, name: target.name },
        );
        if (result.added) added += 1;
        lastId = result.receipt.id;
        if (result.warning) problems.push(`${result.receipt.original_name}: ${result.warning}`);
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
  ];

  const selected = rows?.find((r) => r.id === selectedId) ?? null;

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
            onSelect={(id) => setSelectedId(Number(id))}
            emptyState={<p className="receipts-muted">No receipts match these filters.</p>}
          />
          {selected !== null && (
            <ReceiptDetail
              key={selected.id}
              repos={repos}
              receipt={selected}
              businesses={businesses}
              onChanged={async (message) => {
                if (message) setStatus(message);
                reload();
              }}
              onOpenPage={onOpenPage}
            />
          )}
        </>
      )}
    </div>
  );
}
