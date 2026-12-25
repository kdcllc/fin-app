/**
 * Grouped, collapsible main navigation. Each group is a disclosure: Overview and Books start
 * open, the rest stay closed until clicked; the group of the current page always opens. Help,
 * Settings and the shared-book footer sit outside the scrolling list so they never scroll away.
 */
import { useState, type ReactNode } from "react";
import { ChevronRight, PanelLeftClose, PanelLeftOpen, Search } from "lucide-react";
import { IconButton } from "../components";
import type { BookMode } from "../settings";
import type { PageDef, PageId } from "./pages";
import { pageDef, sidebarGroups } from "./page-registry";
import { readOpenGroups, writeOpenGroups } from "./sidebar-state";

export interface SidebarProps {
  activePageId: PageId | null;
  collapsed: boolean;
  bookMode: BookMode;
  onSelectPage: (id: PageId) => void;
  onToggleCollapsed: () => void;
  onOpenSearch: () => void;
  /** Ids of the active modules; their groups are shown. Default: none. */
  installedModuleIds?: ReadonlySet<string>;
  /** Shown above Help and Settings (the shared-book status). */
  footer?: ReactNode;
}

const NO_MODULES: ReadonlySet<string> = new Set();

function groupId(label: string): string {
  return `nav-group-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

interface NavItemProps {
  page: PageDef;
  active: boolean;
  collapsed: boolean;
  onSelect: (id: PageId) => void;
}

function NavItem({ page, active, collapsed, onSelect }: NavItemProps) {
  const Icon = page.icon;
  return (
    <button
      type="button"
      className="nav-item"
      data-active={active || undefined}
      aria-current={active ? "page" : undefined}
      aria-label={page.label}
      title={collapsed ? page.label : undefined}
      onClick={() => onSelect(page.id)}
    >
      <Icon size={18} aria-hidden={true} />
      {collapsed ? null : <span className="nav-item__label">{page.label}</span>}
    </button>
  );
}

export function Sidebar({
  activePageId,
  collapsed,
  bookMode,
  onSelectPage,
  onToggleCollapsed,
  onOpenSearch,
  installedModuleIds = NO_MODULES,
  footer = null,
}: SidebarProps) {
  const bottomPages = [pageDef("help"), pageDef("settings")];
  const groups = sidebarGroups(installedModuleIds);
  const groupOf = (id: PageId | null) =>
    id === null ? null : (groups.find((g) => g.pages.some((p) => p.id === id))?.label ?? null);

  const [open, setOpen] = useState<Set<string>>(() => {
    const initial = readOpenGroups();
    const g = groupOf(activePageId);
    if (g !== null) initial.add(g);
    return initial;
  });
  // Opening a page (palette, tab, link) reveals its group; this is not saved as a choice.
  const [seenActive, setSeenActive] = useState(activePageId);
  if (activePageId !== seenActive) {
    setSeenActive(activePageId);
    const g = groupOf(activePageId);
    if (g !== null && !open.has(g)) setOpen(new Set(open).add(g));
  }

  function toggleGroup(label: string) {
    const next = new Set(open);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    setOpen(next);
    writeOpenGroups(next);
  }

  return (
    // The whole sidebar is the primary navigation landmark (not a complementary <aside>), so
    // the Search entry point sits inside it alongside the page links.
    <nav aria-label="Main" className="sidebar" data-collapsed={collapsed || undefined}>
      <div className="brand">
        {collapsed ? null : (
          <div className="brand__identity">
            {/* Decorative: the app name sits right next to it. Same SVG as the app icon. */}
            <img className="brand__logo" src="/app-icon.svg" alt="" width={28} height={28} />
            <div className="brand__text">
              <span className="brand__name">fin-app</span>
              <span className="brand__mode">
                {bookMode === "shared" ? "Shared book" : "Local book"}
              </span>
            </div>
          </div>
        )}
        <IconButton
          label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          icon={collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          onClick={onToggleCollapsed}
        />
      </div>
      <button
        type="button"
        className="nav-item nav-search"
        aria-label="Search pages and accounts"
        aria-keyshortcuts="Control+K Meta+K"
        title={collapsed ? "Search pages and accounts (Ctrl+K)" : undefined}
        onClick={onOpenSearch}
      >
        <Search size={18} aria-hidden={true} />
        {collapsed ? null : (
          <>
            <span className="nav-item__label">Search</span>
            <kbd className="nav-search__hint">Ctrl+K</kbd>
          </>
        )}
      </button>
      <div className="sidebar__nav">
        {groups.map(({ label: group, pages }) => {
          // Icon-only mode has no group titles to click, so every icon stays visible there.
          const isOpen = collapsed || open.has(group);
          const id = groupId(group);
          const holdsActive = pages.some((p) => p.id === activePageId);
          return (
            <div key={group} className="nav-group" role="group" aria-label={group}>
              {collapsed ? null : (
                <button
                  type="button"
                  className="nav-group__toggle"
                  aria-expanded={isOpen}
                  aria-controls={id}
                  aria-label={`${group} section`}
                  data-holds-active={(holdsActive && !isOpen) || undefined}
                  onClick={() => toggleGroup(group)}
                >
                  <span className="nav-group__title">{group}</span>
                  {holdsActive && !isOpen ? (
                    <span className="nav-group__active-dot" aria-hidden={true} />
                  ) : null}
                  <ChevronRight className="nav-group__chevron" size={14} aria-hidden={true} />
                </button>
              )}
              <div id={id} className="nav-group__items" hidden={!isOpen}>
                {pages.map((p) => (
                  <NavItem
                    key={p.id}
                    page={p}
                    active={p.id === activePageId}
                    collapsed={collapsed}
                    onSelect={onSelectPage}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <div className="sidebar__footer">
        {footer}
        {bottomPages.map((p) => (
          <NavItem
            key={p.id}
            page={p}
            active={p.id === activePageId}
            collapsed={collapsed}
            onSelect={onSelectPage}
          />
        ))}
      </div>
    </nav>
  );
}
