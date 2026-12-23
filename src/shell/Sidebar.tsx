/** Grouped, collapsible main navigation. */
import type { ReactNode } from "react";
import { PanelLeftClose, PanelLeftOpen, Search } from "lucide-react";
import { IconButton } from "../components";
import type { BookMode } from "../settings";
import type { PageDef, PageId } from "./pages";
import { pageDef, sidebarGroups } from "./page-registry";

export interface SidebarProps {
  activePageId: PageId | null;
  collapsed: boolean;
  bookMode: BookMode;
  onSelectPage: (id: PageId) => void;
  onToggleCollapsed: () => void;
  onOpenSearch: () => void;
  /** Ids of the active modules; their groups are shown. Default: none. */
  activeModuleIds?: ReadonlySet<string>;
  /** Shown above Help and Settings (the shared-book status). */
  footer?: ReactNode;
}

const NO_MODULES: ReadonlySet<string> = new Set();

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
  activeModuleIds = NO_MODULES,
  footer = null,
}: SidebarProps) {
  const bottomPages = [pageDef("help"), pageDef("settings")];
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
        {sidebarGroups(activeModuleIds).map(({ label: group, pages }) => (
          <div key={group} className="nav-group" role="group" aria-label={group}>
            {collapsed ? null : <div className="nav-group__title">{group}</div>}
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
        ))}
        <div className="nav-group nav-group--bottom">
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
      </div>
    </nav>
  );
}
