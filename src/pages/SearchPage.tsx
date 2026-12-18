/**
 * Search: every transaction of the book matching a text and filters (core
 * `searchTransactions`), newest first. A result opens in its account's register
 * at that transaction. Money is integer cents.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import {
  Button,
  Checkbox,
  DataTable,
  DateInput,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  TextInput,
  type DataTableColumn,
} from "../components";
import {
  hasSearchCriteria,
  parseSearchAmount,
  searchTransactions,
  type LedgerAccount,
  type Repositories,
  type TransactionSearchQuery,
  type TransactionSearchResult,
  type TransactionSearchRow,
  type TransactionSearchStatus,
} from "../core";
import { useAccountChangeSync } from "../account-changes";
import { accountOptions } from "./account-options";
import { toUiErrorMessage } from "./register/helpers";

export interface SearchPageProps {
  repos: Repositories;
  /** Opens the account's register at the transaction. */
  onOpenRegister: (accountId: number, transactionId: number) => void;
  /** Each new value focuses the search box (it is also focused on mount). */
  focusRequest?: number;
}

/** Wait after the last change before searching. */
export const SEARCH_DEBOUNCE_MS = 250;

interface SearchForm {
  text: string;
  from: string;
  to: string;
  accountId: string;
  status: "" | TransactionSearchStatus;
  minText: string;
  maxText: string;
}

const EMPTY_FORM: SearchForm = {
  text: "",
  from: "",
  to: "",
  accountId: "",
  status: "",
  minText: "",
  maxText: "",
};

const AMOUNT_ERROR = "Enter an amount such as 45.67.";

const STATE_LABELS: Record<TransactionSearchStatus, string> = {
  n: "Not cleared",
  c: "Cleared",
  y: "Reconciled",
};

/** Absolute cents of an amount field; `undefined` when empty, `null` when not an amount. */
function amountBound(text: string): number | null | undefined {
  if (text.trim() === "") return undefined;
  const cents = parseSearchAmount(text);
  return cents === null ? null : Math.abs(cents);
}

/** A finished search, tagged with the query it answers. */
type Settled =
  | { key: string; status: "ready"; result: TransactionSearchResult }
  | { key: string; status: "error"; message: string };

const COLUMNS: Array<DataTableColumn<TransactionSearchRow>> = [
  { id: "date", header: "Date", width: "sm", cell: (r) => r.date, sortValue: (r) => r.date },
  {
    id: "payee",
    header: "Payee",
    cell: (r) => r.payee_name ?? "",
    sortValue: (r) => (r.payee_name ?? "").toLowerCase(),
  },
  {
    id: "account",
    header: "Account",
    cell: (r) => r.account_name,
    sortValue: (r) => r.account_name.toLowerCase(),
  },
  {
    id: "category",
    header: "Category",
    cell: (r) => r.category_name,
    sortValue: (r) => r.category_name.toLowerCase(),
  },
  { id: "memo", header: "Memo", width: "fill", cell: (r) => r.memo },
  { id: "check", header: "Check #", width: "xs", cell: (r) => r.check_number ?? "" },
  {
    id: "amount",
    header: "Amount",
    width: "md",
    align: "end",
    cell: (r) => <Money cents={r.amount_cents} />,
    sortValue: (r) => r.amount_cents,
  },
  {
    id: "state",
    header: "R",
    width: "xs",
    align: "center",
    cell: (r) => <span title={STATE_LABELS[r.reconcile_state]}>{r.reconcile_state}</span>,
  },
];

const rowId = (row: TransactionSearchRow) => String(row.transaction_id);

function countLine(result: TransactionSearchResult): string {
  if (result.truncated) {
    return `Showing the newest ${result.rows.length} of ${result.count} transactions. Narrow your search to see the rest.`;
  }
  return result.count === 1 ? "1 transaction" : `${result.count} transactions`;
}

export function SearchPage({ repos, onOpenRegister, focusRequest }: SearchPageProps) {
  const [form, setForm] = useState<SearchForm>(EMPTY_FORM);
  const [showClosed, setShowClosed] = useState(false);
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [settled, setSettled] = useState<Settled | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** Grows when a transaction or account changes on another page. */
  const [version, setVersion] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useAccountChangeSync(() => setVersion((n) => n + 1));

  useEffect(() => {
    searchRef.current?.focus();
  }, [focusRequest]);

  useEffect(() => {
    let cancelled = false;
    repos.ledger.listAccounts().then(
      (list) => {
        if (cancelled) return;
        setAccounts(list);
        setAccountsError(null);
      },
      (e: unknown) => {
        if (!cancelled) setAccountsError(toUiErrorMessage(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos, version]);

  const set = (patch: Partial<SearchForm>) => setForm((f) => ({ ...f, ...patch }));

  // ---- validation and the query --------------------------------------------------------------

  const dateError =
    form.from !== "" && form.to !== "" && form.from > form.to
      ? "From date must not be after To date."
      : null;
  const minCents = amountBound(form.minText);
  const maxCents = amountBound(form.maxText);
  const minError = minCents === null ? AMOUNT_ERROR : null;
  const maxError =
    maxCents === null
      ? AMOUNT_ERROR
      : minCents != null && maxCents !== undefined && minCents > maxCents
        ? "Amount to must not be less than Amount from."
        : null;
  const formValid = dateError === null && minError === null && maxError === null;

  const accountFilterId = form.accountId === "" ? null : Number.parseInt(form.accountId, 10);
  const query: TransactionSearchQuery = {
    text: form.text,
    from: form.from,
    to: form.to,
    accountId: Number.isInteger(accountFilterId) ? accountFilterId : null,
    status: form.status === "" ? null : form.status,
    minCents: minCents ?? null,
    maxCents: maxCents ?? null,
  };
  const searching = formValid && hasSearchCriteria(query);
  /** The query as a stable string; with `version` it names one search. */
  const queryJson = searching ? JSON.stringify(query) : null;
  const queryKey = queryJson === null ? null : `${version}:${queryJson}`;

  useEffect(() => {
    if (queryJson === null || queryKey === null) return;
    // `cancelled` makes the answer of an older search (or a closed page) inert.
    let cancelled = false;
    const q = JSON.parse(queryJson) as TransactionSearchQuery;
    const timer = window.setTimeout(() => {
      searchTransactions(repos, q).then(
        (result) => {
          if (!cancelled) setSettled({ key: queryKey, status: "ready", result });
        },
        (e: unknown) => {
          if (!cancelled)
            setSettled({ key: queryKey, status: "error", message: toUiErrorMessage(e) });
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [repos, queryJson, queryKey]);

  // While a new search runs, the last answer stays on screen.
  const shown = searching ? settled : null;
  const pending = searching && settled?.key !== queryKey;
  const result = shown?.status === "ready" ? shown.result : null;
  const rows = useMemo(() => result?.rows ?? [], [result]);
  const selectedRow = rows.find((r) => rowId(r) === selectedId) ?? null;

  function open(row: TransactionSearchRow | null) {
    if (row === null || row.account_id === null) return;
    onOpenRegister(row.account_id, row.transaction_id);
  }

  function clearAll() {
    setForm(EMPTY_FORM);
    setShowClosed(false);
    setSelectedId(null);
    searchRef.current?.focus();
  }

  // ---- account options -----------------------------------------------------------------------

  const archivedIds = useMemo(
    () => new Set(accounts.filter((a) => a.archived).map((a) => a.id)),
    [accounts],
  );
  const groupedOptions = useMemo(() => {
    const groups = new Map<string, Array<{ id: number; label: string }>>();
    for (const option of accountOptions(accounts, { includeArchived: true })) {
      const closed = archivedIds.has(option.id);
      if (closed && !showClosed && String(option.id) !== form.accountId) continue;
      const label = `${option.hint ? `${option.hint}:` : ""}${option.label}${closed ? " (closed)" : ""}`;
      const group = option.group ?? "";
      groups.set(group, [...(groups.get(group) ?? []), { id: option.id, label }]);
    }
    return [...groups.entries()];
  }, [accounts, archivedIds, showClosed, form.accountId]);

  const clearButton = (
    <Button size="sm" onClick={clearAll}>
      Clear
    </Button>
  );

  return (
    <section className="page search-page">
      <PageHeader title="Search" subtitle="Find any transaction in your book." />

      <div className="search-filters" role="group" aria-label="Search filters">
        <Field label="Search transactions" className="search-filters__text">
          <TextInput
            ref={searchRef}
            type="search"
            name="transaction-search"
            autoComplete="off"
            placeholder="Payee, memo, check number, account or amount"
            value={form.text}
            onChange={(event) => set({ text: event.currentTarget.value })}
          />
        </Field>
        <div className="search-filters__row">
          <Field label="From" error={dateError}>
            <DateInput value={form.from} onChange={(from) => set({ from })} />
          </Field>
          <Field label="To">
            <DateInput value={form.to} onChange={(to) => set({ to })} />
          </Field>
          <Field label="Account or category">
            <Select
              value={form.accountId}
              onChange={(event) => set({ accountId: event.currentTarget.value })}
            >
              <option value="">Any</option>
              {groupedOptions.map(([group, options]) => (
                <optgroup key={group} label={group}>
                  {options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </Select>
          </Field>
          <Checkbox
            label="Show closed"
            checked={showClosed}
            onChange={(event) => setShowClosed(event.currentTarget.checked)}
          />
          <Field label="Amount from" error={minError}>
            <TextInput
              name="search-amount-from"
              autoComplete="off"
              inputMode="decimal"
              placeholder="0.00"
              value={form.minText}
              onChange={(event) => set({ minText: event.currentTarget.value })}
            />
          </Field>
          <Field label="Amount to" error={maxError}>
            <TextInput
              name="search-amount-to"
              autoComplete="off"
              inputMode="decimal"
              placeholder="0.00"
              value={form.maxText}
              onChange={(event) => set({ maxText: event.currentTarget.value })}
            />
          </Field>
          <Field label="Status">
            <Select
              value={form.status}
              onChange={(event) =>
                set({ status: event.currentTarget.value as SearchForm["status"] })
              }
            >
              <option value="">Any</option>
              <option value="n">Not cleared</option>
              <option value="c">Cleared</option>
              <option value="y">Reconciled</option>
            </Select>
          </Field>
          {clearButton}
        </div>
      </div>

      {accountsError !== null && (
        <InlineAlert tone="error" title="Could not load accounts">
          <p>{accountsError}</p>
        </InlineAlert>
      )}

      {formValid && !searching && <EmptyState title="Type to search all your transactions." />}

      {searching && shown === null && <Spinner label="Searching…" />}

      {shown?.status === "error" && (
        <InlineAlert tone="error" title="Could not search">
          <p>{shown.message}</p>
        </InlineAlert>
      )}

      {result !== null && result.count === 0 && (
        <EmptyState title="No transactions match your search." action={clearButton} />
      )}

      {result !== null && result.count > 0 && (
        <div className="search-results" aria-busy={pending}>
          <div className="search-results__bar">
            <p className="search-results__count" role="status">
              {countLine(result)}
            </p>
            <Button
              size="sm"
              icon={<ExternalLink size={16} aria-hidden />}
              disabled={selectedRow === null || selectedRow.account_id === null}
              onClick={() => open(selectedRow)}
            >
              Open in register
            </Button>
          </div>
          <DataTable
            aria-label="Search results"
            columns={COLUMNS}
            rows={rows}
            getRowId={rowId}
            zebra
            selectedId={selectedRow === null ? null : selectedId}
            onSelect={(id) => setSelectedId(id)}
            onOpen={(_id, row) => open(row)}
          />
        </div>
      )}
    </section>
  );
}
