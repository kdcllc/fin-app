/** Ctrl/Cmd+K palette: jump to a page or open an account's register tab. */
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import { getAccountTree, type AccountTreeNode, type Repositories } from "../core";
import { Dialog, InlineAlert, Spinner } from "../components";
import { PAGES, type PageId } from "./pages";
import { PALETTE_DIALOG_CLASS } from "./use-shortcuts";

export interface CommandPaletteProps {
  open: boolean;
  repos: Repositories;
  onClose: () => void;
  onSelectPage: (pageId: PageId) => void;
  onOpenRegister: (accountId: number) => void;
  /** Include Business-group pages (an active business exists). Default false. */
  showBusiness?: boolean;
}

type PaletteEntry =
  | { key: string; kind: "page"; label: string; pageId: PageId }
  | { key: string; kind: "account"; label: string; accountId: number };

function flattenPostable(nodes: AccountTreeNode[], prefix: string, out: PaletteEntry[]): void {
  for (const node of nodes) {
    const path = prefix === "" ? node.account.name : `${prefix}:${node.account.name}`;
    if (!node.account.placeholder && !node.account.archived) {
      out.push({
        key: `account:${node.account.id}`,
        kind: "account",
        label: path,
        accountId: node.account.id,
      });
    }
    flattenPostable(node.children, path, out);
  }
}

function pageGroupOf(id: PageId) {
  return PAGES.find((p) => p.id === id)?.group;
}

const PAGE_ENTRIES: PaletteEntry[] = PAGES.map((p) => ({
  key: `page:${p.id}`,
  kind: "page",
  label: p.label,
  pageId: p.id,
}));

interface BodyProps {
  repos: Repositories;
  pageEntries: PaletteEntry[];
  onSelect: (entry: PaletteEntry) => void;
}

/** Mounted only while the dialog is open, so query and accounts reset on every open. */
function PaletteBody({ repos, pageEntries, onSelect }: BodyProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [accounts, setAccounts] = useState<PaletteEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const listboxId = useId();
  const optionId = (key: string) => `${listboxId}-${key}`;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const tree = await getAccountTree(repos.ledger);
        if (cancelled) return;
        const out: PaletteEntry[] = [];
        flattenPostable(tree, "", out);
        setAccounts(out);
        setLoading(false);
      } catch (e) {
        if (cancelled) return;
        setLoadError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const all = [...pageEntries, ...accounts];
    return needle === "" ? all : all.filter((e) => e.label.toLowerCase().includes(needle));
  }, [query, accounts, pageEntries]);

  const activeIndex = Math.min(active, Math.max(results.length - 1, 0));
  const activeEntry = results[activeIndex];

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length === 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((activeIndex + delta + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (activeEntry) onSelect(activeEntry);
    }
  }

  return (
    <div className="palette">
      <input
        type="text"
        role="combobox"
        className="palette__input"
        aria-label="Search pages and accounts"
        aria-expanded={results.length > 0}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-activedescendant={activeEntry ? optionId(activeEntry.key) : undefined}
        placeholder="Type a page or account name"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      {loadError !== null && (
        <InlineAlert tone="error">Could not load accounts: {loadError}</InlineAlert>
      )}
      <ul id={listboxId} role="listbox" aria-label="Results" className="palette__list">
        {results.map((entry, index) => {
          const page = entry.kind === "page" ? PAGES.find((p) => p.id === entry.pageId) : undefined;
          const Icon = page?.icon;
          return (
            <li
              key={entry.key}
              id={optionId(entry.key)}
              role="option"
              aria-selected={index === activeIndex}
              className="palette__option"
              data-active={index === activeIndex || undefined}
              onMouseMove={() => setActive(index)}
              onClick={() => onSelect(entry)}
            >
              {Icon ? <Icon size={16} aria-hidden={true} /> : null}
              <span className="palette__label">{entry.label}</span>
              <span className="palette__kind" aria-hidden="true">
                {entry.kind === "page" ? "Page" : "Account"}
              </span>
            </li>
          );
        })}
      </ul>
      {loading && (
        <p className="palette__loading">
          <Spinner label="Loading accounts…" />
          <span aria-hidden="true">Loading accounts…</span>
        </p>
      )}
      {!loading && results.length === 0 && (
        <p role="status" className="palette__empty">
          No pages or accounts match “{query.trim()}”.
        </p>
      )}
    </div>
  );
}

export function CommandPalette({
  open,
  repos,
  onClose,
  onSelectPage,
  onOpenRegister,
  showBusiness = false,
}: CommandPaletteProps) {
  const pageEntries = useMemo(
    () =>
      showBusiness
        ? PAGE_ENTRIES
        : PAGE_ENTRIES.filter((e) => e.kind !== "page" || pageGroupOf(e.pageId) !== "Business"),
    [showBusiness],
  );
  function handleSelect(entry: PaletteEntry) {
    if (entry.kind === "page") onSelectPage(entry.pageId);
    else onOpenRegister(entry.accountId);
    onClose();
  }
  return (
    <Dialog
      open={open}
      title="Search pages and accounts"
      onClose={onClose}
      className={PALETTE_DIALOG_CLASS}
      footer={
        <p className="palette__hint">
          ↑↓ to move · Enter to open · Esc to close · Ctrl+W closes tab
        </p>
      }
    >
      <PaletteBody repos={repos} pageEntries={pageEntries} onSelect={handleSelect} />
    </Dialog>
  );
}
