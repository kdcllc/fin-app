/**
 * Business settings "Categories" tab: which expense categories count as business, for the whole
 * book. It sits inside the editor's form but saves at once and never touches the editor's state.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Checkbox,
  EmptyState,
  InlineAlert,
  Select,
  Spinner,
  TextInput,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../../../components";
import { useAccountChangeSync } from "../../../../account-changes";
import { useBookReadOnly } from "../../../../book-access";
import {
  listBusinesses,
  listCategoryBusiness,
  setCategoryBusiness,
  type CategoryBusinessChoice,
  type CategoryBusinessRow,
  type Repositories,
} from "../../../../core";
import {
  businessNames,
  choiceLabel,
  choiceOptions,
  choiceToValue,
  rowLabel,
  valueToChoice,
  type BusinessNames,
} from "../category-business-label";

export interface CategoriesTabProps {
  repos: Repositories;
}

type Filter = "all" | "always" | "never" | "auto" | "suggested";

const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "always", label: "Always business" },
  { value: "never", label: "Never business" },
  { value: "auto", label: "Automatic" },
  { value: "suggested", label: "Suggested" },
];

const READ_ONLY_TITLE = "This book is read-only.";

/** Books whose suggestions panel was dismissed: "Not now" lasts while the book stays open. */
const dismissedFor = new WeakSet<Repositories>();

function matchesFilter(row: CategoryBusinessRow, filter: Filter): boolean {
  switch (filter) {
    case "always":
      return typeof row.choice === "number";
    case "never":
      return row.choice === "never";
    case "auto":
      return row.choice === "auto";
    case "suggested":
      return row.suggested;
    default:
      return true;
  }
}

interface Notice {
  message: string;
  undo?: () => void;
}

export function CategoriesTab({ repos }: CategoriesTabProps) {
  const readOnly = useBookReadOnly();
  const [rows, setRows] = useState<CategoryBusinessRow[] | null>(null);
  const [names, setNames] = useState<BusinessNames>(new Map());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [showClosed, setShowClosed] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dismissed, setDismissed] = useState(dismissedFor.has(repos));
  const [unticked, setUnticked] = useState<ReadonlySet<number>>(new Set());
  const [pickedBusiness, setPickedBusiness] = useState("");
  const selectRefs = useRef(new Map<number, HTMLSelectElement>());
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<{ id: number | null; order: number[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  const fetchAll = useCallback(async () => {
    const [list, businesses] = await Promise.all([
      listCategoryBusiness(repos),
      listBusinesses(repos, { includeArchived: true }),
    ]);
    return { list, names: businessNames(businesses) };
  }, [repos]);
  const load = useCallback(async () => {
    const fresh = await fetchAll();
    setRows(fresh.list);
    setNames(fresh.names);
  }, [fetchAll]);

  useEffect(() => {
    let cancelled = false;
    fetchAll().then(
      (fresh) => {
        if (cancelled) return;
        setRows(fresh.list);
        setNames(fresh.names);
      },
      (e: unknown) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fetchAll]);

  // A category changed elsewhere (account details, Manage Entities): reload quietly. Search,
  // filter, selection and focus live in state and refs, so they stay. A save of our own reloads
  // by itself, so a change that arrives meanwhile is picked up by that reload.
  useAccountChangeSync(() => {
    if (busyRef.current) return;
    load().catch((e: unknown) => {
      setError(`The list could not be refreshed. ${e instanceof Error ? e.message : String(e)}`);
    });
  });

  const rowsById = useMemo(() => new Map((rows ?? []).map((r) => [r.account_id, r])), [rows]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (rows ?? []).filter(
      (r) =>
        (showClosed || !r.archived) &&
        matchesFilter(r, filter) &&
        (q === "" || r.path.toLowerCase().includes(q)),
    );
  }, [rows, search, filter, showClosed]);

  // Runs after every render: once a change has finished (not busy), moves focus to the changed
  // row's control, or to the next shown row if that row left the list, or to the heading when
  // there is no row (bulk, suggestions). Undo goes where the change it reverts went. It waits
  // for busy to end, because a disabled control cannot take focus.
  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null || busy) return;
    pendingFocus.current = null;
    if (pending.id === null) {
      headingRef.current?.focus();
      return;
    }
    const shown = new Set(visible.map((r) => r.account_id));
    const start = pending.order.indexOf(pending.id);
    const candidates = shown.has(pending.id) ? [pending.id] : pending.order.slice(start + 1);
    const target = candidates.find((id) => shown.has(id));
    if (target !== undefined) selectRefs.current.get(target)?.focus();
    else headingRef.current?.focus();
  });

  const activeBusinesses = [...names].filter(([, b]) => !b.archived);

  /** Writes the changes, then shows a message with Undo that restores each own setting. */
  async function apply(
    changes: { account_id: number; choice: CategoryBusinessChoice }[],
    message: (changed: number) => string,
    focusId: number | null,
  ): Promise<boolean> {
    const real = changes.filter((c) => rowsById.get(c.account_id)?.choice !== c.choice);
    if (real.length === 0) {
      // An earlier change may still be showing: keep its Undo.
      setNotice((prev) => ({
        message: prev?.undo
          ? "These categories already have that setting. Undo reverts your earlier change."
          : "These categories already have that setting.",
        undo: prev?.undo,
      }));
      pendingFocus.current = { id: null, order: [] };
      return true;
    }
    const previous = real.map((c) => ({
      account_id: c.account_id,
      choice: rowsById.get(c.account_id)?.choice ?? ("auto" as const),
    }));
    setError(null);
    setBusy(true);
    pendingFocus.current = { id: focusId, order: visible.map((r) => r.account_id) };
    try {
      await setCategoryBusiness(repos, real);
    } catch (e) {
      setError(`The change was not saved. ${e instanceof Error ? e.message : String(e)}`);
      setBusy(false);
      return false;
    }
    try {
      await load();
    } catch (e) {
      // The save worked; only the list is out of date.
      setError(
        `The change was saved, but the list could not be refreshed. ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
    setNotice({
      message: message(real.length),
      undo: () => {
        setNotice(null);
        setBusy(true);
        pendingFocus.current = { id: focusId, order: visible.map((r) => r.account_id) };
        void (async () => {
          try {
            await setCategoryBusiness(repos, previous);
            await load();
          } catch (e) {
            setError(`Undo failed. ${e instanceof Error ? e.message : String(e)}`);
          } finally {
            setBusy(false);
          }
        })();
      },
    });
    setBusy(false);
    return true;
  }

  const suggestedRows = (rows ?? []).filter((r) => r.suggested);
  const showSuggestions = !dismissed && suggestedRows.length > 0;
  const tickedSuggestions = suggestedRows.filter((r) => !unticked.has(r.account_id));
  const businessForSuggestions =
    activeBusinesses.length === 1 ? String(activeBusinesses[0][0]) : pickedBusiness;

  const acceptSuggestions = async () => {
    const id = Number(businessForSuggestions);
    if (!Number.isInteger(id) || tickedSuggestions.length === 0) return;
    await apply(
      tickedSuggestions.map((r) => ({ account_id: r.account_id, choice: id })),
      (n) => `Marked ${n} ${n === 1 ? "category" : "categories"} as ${choiceLabel(id, names)}.`,
      null,
    );
  };

  const allShownSelected = visible.length > 0 && visible.every((r) => selected.has(r.account_id));
  const toggleAllShown = () => {
    const next = new Set(selected);
    for (const r of visible) {
      if (allShownSelected) next.delete(r.account_id);
      else next.add(r.account_id);
    }
    setSelected(next);
  };
  const toggleOne = (id: number) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  // Selected rows hidden by a search or filter are never changed.
  const targets = visible.filter((r) => selected.has(r.account_id));
  const bulkChange = async (value: string) => {
    if (value === "") return;
    const choice = valueToChoice(value);
    const ok = await apply(
      targets.map((r) => ({ account_id: r.account_id, choice })),
      (n) => `Set ${n} ${n === 1 ? "category" : "categories"} to ${choiceLabel(choice, names)}.`,
      null,
    );
    if (ok) {
      const next = new Set(selected);
      for (const r of targets) next.delete(r.account_id);
      setSelected(next);
    }
  };

  const rowChange = (row: CategoryBusinessRow, value: string) => {
    const choice = valueToChoice(value);
    // Automatic: say which parent the category now follows.
    let follows = "";
    if (choice === "auto") {
      for (let p = rowsById.get(row.parent_id ?? -1); p; p = rowsById.get(p.parent_id ?? -1)) {
        if (p.choice !== "auto") {
          follows = `: follows ${p.name} (${choiceLabel(p.choice, names)})`;
          break;
        }
      }
    }
    void apply(
      [{ account_id: row.account_id, choice }],
      () => `Set ${row.name} to ${choiceLabel(choice, names)}${follows}.`,
      row.account_id,
    );
  };

  if (loadError !== null) return <InlineAlert tone="error">{loadError}</InlineAlert>;
  if (rows === null) return <Spinner />;

  const disabledTitle = readOnly ? READ_ONLY_TITLE : undefined;

  return (
    <div className="business-categories">
      <p className="business-categories__scope">
        These settings cover the whole book, not only this business. Changing a category also
        changes past years in your reports. Changes here are saved at once.
      </p>

      {error !== null ? (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      ) : null}

      {showSuggestions ? (
        <section className="business-categories__suggest" aria-label="Suggested categories">
          <p>These categories have &ldquo;business&rdquo; in their name:</p>
          <ul>
            {suggestedRows.map((r) => (
              <li key={r.account_id}>
                <Checkbox
                  label={r.archived ? `${r.path} (closed)` : r.path}
                  checked={!unticked.has(r.account_id)}
                  disabled={readOnly || busy}
                  onChange={() => {
                    const next = new Set(unticked);
                    if (next.has(r.account_id)) next.delete(r.account_id);
                    else next.add(r.account_id);
                    setUnticked(next);
                  }}
                />
              </li>
            ))}
          </ul>
          {activeBusinesses.length > 1 ? (
            <label className="business-categories__pick">
              Which business?
              <Select
                className="business-categories__setting"
                value={pickedBusiness}
                disabled={readOnly || busy}
                onChange={(e) => setPickedBusiness(e.target.value)}
              >
                <option value="">Choose a business</option>
                {activeBusinesses.map(([id, b]) => (
                  <option key={id} value={String(id)}>
                    {b.name}
                  </option>
                ))}
              </Select>
            </label>
          ) : null}
          <div className="business-categories__row">
            <Button
              variant="primary"
              size="sm"
              disabled={
                readOnly || busy || businessForSuggestions === "" || tickedSuggestions.length === 0
              }
              title={disabledTitle}
              onClick={() => void acceptSuggestions()}
            >
              Mark as business
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => {
                pendingFocus.current = { id: null, order: [] };
                dismissedFor.add(repos);
                setDismissed(true);
              }}
            >
              Not now
            </Button>
          </div>
        </section>
      ) : null}

      <div className="business-categories__filters">
        <label className="business-categories__field">
          Search categories
          <TextInput
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            // The tab sits inside the editor's form: Enter must not save the business.
            onKeyDown={(e) => {
              if (e.key === "Enter") e.preventDefault();
            }}
          />
        </label>
        <label className="business-categories__field">
          Show
          <Select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
            {FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </Select>
        </label>
        <Checkbox
          label="Show closed"
          checked={showClosed}
          onChange={(e) => setShowClosed(e.target.checked)}
        />
      </div>

      <div className="business-categories__bulk">
        <Checkbox
          label="Select all shown"
          checked={allShownSelected}
          disabled={visible.length === 0}
          onChange={toggleAllShown}
        />
        <label className="business-categories__field">
          Set selected to…
          <Select
            className="business-categories__setting"
            value=""
            disabled={readOnly || busy || targets.length === 0}
            title={disabledTitle}
            onChange={(e) => void bulkChange(e.target.value)}
          >
            <option value="">Choose a setting</option>
            {choiceOptions(new Map(activeBusinesses), null).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </label>
        <span aria-live="polite">{targets.length} selected</span>
      </div>

      <h3 className="business-categories__heading" tabIndex={-1} ref={headingRef}>
        Expense categories
      </h3>
      {visible.length === 0 ? (
        <EmptyState
          title="No categories to show"
          description="Change the search or the filter to see more."
        />
      ) : (
        <table className="business-categories__table" aria-label="Expense categories">
          <thead>
            <tr>
              <th scope="col">Pick</th>
              <th scope="col">Category</th>
              <th scope="col">Setting</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr key={row.account_id}>
                <td>
                  <Checkbox
                    label={null}
                    aria-label={`Pick ${row.path}`}
                    checked={selected.has(row.account_id)}
                    onChange={() => toggleOne(row.account_id)}
                  />
                </td>
                <td className={`business-categories__depth-${Math.min(row.depth, 6)}`}>
                  {search.trim() !== "" ? row.path : row.name}
                  {row.archived ? " (closed)" : ""}
                  {row.suggested ? " (suggested)" : ""}
                </td>
                <td>
                  <div className="business-categories__setting-cell">
                    <Select
                      className="business-categories__setting"
                      aria-label={`Business setting for ${row.path}`}
                      aria-describedby={
                        row.choice === "auto" && row.inherited_from !== null
                          ? `categories-setting-hint-${row.account_id}`
                          : undefined
                      }
                      ref={(el) => {
                        if (el) selectRefs.current.set(row.account_id, el);
                        else selectRefs.current.delete(row.account_id);
                      }}
                      value={choiceToValue(row.choice)}
                      disabled={readOnly || busy}
                      title={disabledTitle}
                      onChange={(e) => rowChange(row, e.target.value)}
                    >
                      {choiceOptions(names, row.choice).map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </Select>
                    {row.choice === "auto" && row.inherited_from !== null ? (
                      <span
                        id={`categories-setting-hint-${row.account_id}`}
                        className="business-categories__setting-hint"
                      >
                        {rowLabel(row, names, rowsById)}
                      </span>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <Toast
        message={notice?.message ?? null}
        durationMs={TOAST_LONG_DURATION_MS}
        action={notice?.undo === undefined ? undefined : { label: "Undo", onClick: notice.undo }}
        onDismiss={() => setNotice(null)}
      />
    </div>
  );
}
