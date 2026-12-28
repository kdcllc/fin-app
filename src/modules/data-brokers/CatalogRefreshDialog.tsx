/**
 * Review of a broker catalog refresh, built for hundreds of rows: a sticky header (counts per kind
 * as filter chips, a search box, Select all shown / Clear, a live "N of M selected" count), rows
 * grouped by kind and collapsible, and a footer that stays put while the list scrolls. Upstream
 * values are shown as plain text only (never links, never HTML). Nothing is written until Apply.
 *
 * Skipped rows (upstream rows the catalog could not take) are listed with their reason and cannot
 * be selected; "M" in "N of M selected" counts only rows that can be.
 */
import { memo, useCallback, useEffect, useId, useMemo, useState } from "react";
import { Button, Checkbox, Dialog } from "../../components";
import { activeCatalog, catalogClashes } from "../../core";
import type { CatalogChange, CatalogContact, CatalogRefreshPlan } from "../../core";
import { outcomeReasonText } from "./labels";

type Kind = CatalogChange["kind"];
type GroupKind = Kind | "skipped";

const GROUPS: readonly { kind: GroupKind; title: string; chip: string }[] = [
  { kind: "added", title: "Added", chip: "New brokers" },
  { kind: "reactivated", title: "Registered again", chip: "Brokers registered again" },
  { kind: "removed", title: "No longer registered", chip: "Removed brokers" },
  { kind: "changed", title: "Contact changed", chip: "Changed contacts" },
  { kind: "skipped", title: "Skipped", chip: "Skipped rows" },
];

/** How long typing pauses before the list is filtered. */
const SEARCH_DELAY_MS = 200;

/** Full state names, so the search finds "oregon" as well as "OR". */
const STATE_NAMES: Record<NonNullable<CatalogChange["state"]>, string> = {
  CA: "California",
  OR: "Oregon",
  TX: "Texas",
};

const val = (v: string | null): string => v ?? "none";

function contactLines(before: CatalogContact | null, after: CatalogContact | null): string[] {
  if (after === null) {
    return before === null ? [] : [`Mailbox: ${val(before.privacy_email)}`];
  }
  if (before === null) {
    return [`Mailbox: ${val(after.privacy_email)}`, `Opt-out page: ${val(after.opt_out_url)}`];
  }
  const out: string[] = [];
  if (before.privacy_email !== after.privacy_email) {
    out.push(`Mailbox: ${val(before.privacy_email)} → ${val(after.privacy_email)}`);
  }
  if (before.opt_out_url !== after.opt_out_url) {
    out.push(`Opt-out page: ${val(before.opt_out_url)} → ${val(after.opt_out_url)}`);
  }
  return out;
}

/** A clash marker: who it clashes with, and whether that is another selected row (one of two skipped). */
interface ClashNote {
  readonly name: string;
  readonly bothSkipped: boolean;
}

/** One row of the list, selectable or (skipped) informational. */
interface Row {
  readonly id: string;
  readonly kind: GroupKind;
  readonly name: string;
  /** Where the broker lives (site, or the id when the site is not known), for the search. */
  readonly where: string;
  /** State registry code (CA/OR/TX) when known. */
  readonly state: string | null;
  readonly lines: readonly string[];
  readonly offDomain: boolean;
  readonly searchText: string;
}

function rowsOf(plan: CatalogRefreshPlan): Row[] {
  const rows: Row[] = plan.changes.map((c) => {
    const lines = contactLines(c.before, c.after);
    const where = c.broker?.domain ?? c.broker_id;
    return {
      id: c.broker_id,
      kind: c.kind,
      name: c.name,
      where,
      state: c.state ?? null,
      lines,
      offDomain: c.mailbox_off_domain,
      searchText: `${c.name} ${where} ${c.broker_id} ${
        c.state ? `${c.state} ${STATE_NAMES[c.state]} ` : ""
      }${lines.join(" ")}`.toLowerCase(),
    };
  });
  for (const o of plan.outcomes) {
    if (o.outcome !== "skipped") continue;
    const reason = outcomeReasonText(o.reason);
    rows.push({
      id: `skipped:${o.upstream_id}`,
      kind: "skipped",
      name: o.name,
      where: o.upstream_id,
      state: null,
      lines: reason === "" ? [] : [`Skipped: ${reason}`],
      offDomain: false,
      searchText: `${o.name} ${o.upstream_id} ${reason}`.toLowerCase(),
    });
  }
  return rows;
}

const RowItem = memo(function RowItem({
  row,
  checked,
  clash,
  onToggle,
}: {
  row: Row;
  checked: boolean;
  /** The row this one would clash with on Apply, else null. */
  clash: ClashNote | null;
  onToggle: (id: string, on: boolean) => void;
}) {
  return (
    <li className="catalog-refresh__row" data-kind={row.kind}>
      {row.kind === "skipped" ? (
        <div className="catalog-refresh__skipped-name">{row.name}</div>
      ) : (
        <Checkbox
          label={row.name}
          checked={checked}
          onChange={(e) => onToggle(row.id, e.target.checked)}
        />
      )}
      <div className="catalog-refresh__detail">
        {row.kind !== "skipped" && (
          <div className="catalog-refresh__where">
            {row.state === null ? row.where : `${row.where} · ${row.state}`}
          </div>
        )}
        {row.lines.map((line) => (
          <div key={line}>{line}</div>
        ))}
        {row.offDomain && <div className="catalog-refresh__warn">Mailbox on another domain</div>}
        {clash !== null && (
          <div className="catalog-refresh__warn">
            {clash.bothSkipped
              ? `Would clash with ${clash.name}: one of the two is skipped on Apply`
              : `Would clash with ${clash.name}: this one is skipped on Apply`}
          </div>
        )}
      </div>
    </li>
  );
});

export interface CatalogRefreshDialogProps {
  plan: CatalogRefreshPlan;
  busy: boolean;
  /** The current catalog Apply checks against; defaults to the loaded active catalog. */
  catalog?: ReturnType<typeof activeCatalog>;
  onApply: (brokerIds: ReadonlySet<string>) => void;
  onClose: () => void;
}

export function CatalogRefreshDialog({
  plan,
  busy,
  catalog,
  onApply,
  onClose,
}: CatalogRefreshDialogProps) {
  const rows = useMemo(() => rowsOf(plan), [plan]);
  const selectableTotal = plan.changes.length;
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(plan.changes.filter((c) => c.default_selected).map((c) => c.broker_id)),
  );
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [kinds, setKinds] = useState<ReadonlySet<GroupKind>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<GroupKind>>(new Set());
  const searchId = useId();
  const groupId = useId();

  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim().toLowerCase()), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [text]);

  const toggle = useCallback((id: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  // Rows matching the search; the chips then narrow by kind.
  const matching = useMemo(
    () => (query === "" ? rows : rows.filter((r) => r.searchText.includes(query))),
    [rows, query],
  );
  const countOf = (kind: GroupKind) => matching.filter((r) => r.kind === kind).length;
  const shown = useMemo(
    () => (kinds.size === 0 ? matching : matching.filter((r) => kinds.has(r.kind))),
    [matching, kinds],
  );
  // Rows in a folded group are not "shown": Select all shown leaves them alone.
  const shownSelectable = shown.filter((r) => r.kind !== "skipped" && !collapsed.has(r.kind));

  // What Apply would refuse: the same check Apply runs, against the current catalog and the other
  // selected rows. A refused row is marked; so is the selected row it clashes with.
  const clashes = useMemo(() => {
    const found = catalogClashes(catalog ?? activeCatalog(), plan.changes, selected);
    const out = new Map<string, ClashNote>();
    const byId = new Map(rows.map((r) => [r.id, r.name]));
    for (const [id, c] of found) {
      const other = selected.has(c.otherId) && byId.has(c.otherId);
      out.set(id, { name: c.otherName, bothSkipped: other });
      if (other && !out.has(c.otherId)) {
        out.set(c.otherId, { name: byId.get(id) ?? id, bothSkipped: true });
      }
    }
    return out;
  }, [catalog, plan.changes, rows, selected]);

  const filtering = query !== "" || kinds.size > 0;
  const clearFilter = () => {
    setText("");
    setQuery("");
    setKinds(new Set());
  };
  const toggleKind = (kind: GroupKind) =>
    setKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  const toggleCollapsed = (kind: GroupKind) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  const selectShown = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of shownSelectable) next.add(r.id);
      return next;
    });

  const n = selected.size;
  const merged = plan.outcomes.filter((o) => o.outcome === "merged");
  const upToDate = plan.changes.length === 0 && rows.length === 0;

  const footer = upToDate ? (
    <Button variant="primary" onClick={onClose}>
      Close
    </Button>
  ) : (
    <>
      <Button variant="secondary" onClick={onClose} disabled={busy}>
        Cancel
      </Button>
      <Button
        variant="primary"
        loading={busy}
        disabledReason={n === 0 && !busy ? "Select at least one change to apply." : null}
        onClick={() => onApply(selected)}
      >
        {busy ? "Applying…" : `Apply ${n} ${n === 1 ? "change" : "changes"}`}
      </Button>
    </>
  );

  return (
    <Dialog
      open
      title="Review the broker list"
      onClose={onClose}
      footer={footer}
      className="catalog-refresh-dialog"
    >
      {upToDate && <p>The catalog is up to date.</p>}
      {!upToDate && (
        <div className="catalog-refresh__header">
          <div className="catalog-refresh__chips" role="group" aria-label="Show change kinds">
            {GROUPS.map(({ kind, chip }) => {
              const count = countOf(kind);
              const total = rows.filter((r) => r.kind === kind).length;
              if (total === 0) return null;
              const on = kinds.has(kind);
              return (
                <button
                  key={kind}
                  type="button"
                  className="catalog-refresh__chip"
                  aria-pressed={on}
                  onClick={() => toggleKind(kind)}
                >
                  {`${chip} `}
                  <span className="catalog-refresh__chip-count">{count}</span>
                </button>
              );
            })}
          </div>
          <div className="catalog-refresh__tools">
            <div className="catalog-refresh__search">
              <label htmlFor={searchId} className="ui-visually-hidden">
                Search brokers by name, site, mailbox or state
              </label>
              <input
                id={searchId}
                type="search"
                className="ui-input"
                name="catalog-search"
                autoComplete="off"
                spellCheck={false}
                placeholder="Search by name, site, mailbox or state…"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabledReason={
                shownSelectable.length === 0 ? "No selectable brokers are shown." : null
              }
              onClick={selectShown}
            >
              Select all shown
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabledReason={n === 0 ? "Nothing is selected." : null}
              onClick={() => setSelected(new Set())}
            >
              Clear selection
            </Button>
          </div>
          <p className="catalog-refresh__count" role="status" aria-live="polite">
            {`${n} of ${selectableTotal} selected`}
          </p>
          <p className="catalog-refresh__note">
            Select all shown skips groups that are folded; unfold a group to include it.
          </p>
        </div>
      )}
      {!upToDate && shown.length === 0 && (
        <div className="catalog-refresh__empty">
          <p>
            {query !== ""
              ? `No brokers match “${text.trim()}”${kinds.size > 0 ? " in the chosen kinds" : ""}. Try a shorter name or another site.`
              : "No brokers in the chosen kinds."}
          </p>
          {filtering && (
            <Button variant="secondary" size="sm" onClick={clearFilter}>
              Clear filter
            </Button>
          )}
        </div>
      )}
      {GROUPS.map(({ kind, title }) => {
        const inGroup = shown.filter((r) => r.kind === kind);
        if (inGroup.length === 0) return null;
        const open = !collapsed.has(kind);
        const listId = `${groupId}-${kind}`;
        return (
          <section key={kind} className="catalog-refresh__section" aria-label={title}>
            <h3>
              <button
                type="button"
                className="catalog-refresh__group-toggle"
                aria-expanded={open}
                aria-controls={listId}
                onClick={() => toggleCollapsed(kind)}
              >
                <span aria-hidden="true">{open ? "▾" : "▸"}</span>
                {`${title} (${inGroup.length})`}
              </button>
            </h3>
            <ul id={listId} className="catalog-refresh__list" hidden={!open}>
              {inGroup.map((r) => (
                <RowItem
                  key={r.id}
                  row={r}
                  checked={selected.has(r.id)}
                  clash={clashes.get(r.id) ?? null}
                  onToggle={toggle}
                />
              ))}
            </ul>
          </section>
        );
      })}
      <p className="catalog-refresh__note">
        Hand-checked people-search sites are never changed by a refresh.
      </p>
      <p className="catalog-refresh__note">
        {`${plan.counts.unchanged} unchanged, ${plan.counts.merged} merged into another row, ${plan.counts.skipped} skipped.`}
      </p>
      <details className="catalog-refresh__not-imported">
        <summary>{`Not imported (${merged.length + plan.counts.not_registry})`}</summary>
        {merged.length > 0 && (
          <ul>
            {merged.map((o) => (
              <li key={o.upstream_id}>
                {`${o.name}: merged${o.reason ? ` (${outcomeReasonText(o.reason)})` : ""}`}
              </li>
            ))}
          </ul>
        )}
        {plan.not_registry.length > 0 && (
          <>
            <p>Rows from other sources, not part of the three state registries:</p>
            <ul>
              {plan.not_registry.map((r) => (
                <li key={r.source}>{`${r.source}: ${r.count}`}</li>
              ))}
            </ul>
          </>
        )}
      </details>
    </Dialog>
  );
}
