# fin-app design system

Single reference for every UI worker. Tokens live in `src/styles/tokens.css`; styles are split under `src/styles/` and indexed by `src/App.css`.

## Direction and rationale

The `ui-ux-pro-max` design-system search for "fintech personal finance dashboard" recommended Minimalism / Swiss style (clean, high contrast, grid-based, subtle 200-250 ms hover, sharp shadows), IBM Plex Sans typography, and flagged "playful design" and "AI purple/pink gradients" as things to avoid. Its gold/purple marketing palette and web-font import are rejected for this product: it is an offline desktop ledger (CSP, no network fonts) and users scan numbers for long sessions. Following the `frontend-design` guidance (commit to one intentional direction, avoid templated defaults) the direction is **quiet ledger**: neutral cool-grey surfaces, one restrained blue accent, semantic status colours that never carry meaning alone, and a system font stack (Inter first when installed, else the OS UI font) with tabular numerals for money.

- Palette: cool neutrals (`#f6f7f9` / `#14171c` backgrounds), accent blue `#2456c7` (light) / `#7aa2f0` (dark), status green/red/amber/blue each with a subtle `-bg` tint.
- Type scale: `--text-xs` 0.75rem, `-sm` 0.8125, `-base` 0.9375, `-lg` 1.0625, `-xl` 1.25, `-2xl` 1.5; leading 1.25 / 1.5; weights 400/500/600.
- Spacing: 4 px base, `--space-1` (0.25rem) to `--space-8` (2.5rem).

## Tokens

| Group | Tokens |
|---|---|
| Surfaces | `--color-bg`, `--color-surface`, `--color-surface-raised`, `--color-surface-sunken`, `--color-hover`, `--color-overlay` |
| Text | `--color-text`, `--color-text-muted`, `--color-text-inverse` |
| Borders | `--color-border`, `--color-border-strong` |
| Accent | `--color-accent`, `--color-accent-hover`, `--color-accent-text` |
| Status | `--color-positive`, `--color-negative`, `--color-warning`, `--color-info`, each with `-bg` |
| Invoice status | `--color-status-paid`, `-overdue`, `-draft`, `-void`, `-sent`, each with `-bg`; `--color-brand-navy` (defined, not yet used by UI CSS; the invoice PDF uses its own navy constant) |
| Ledger | `--color-row-band`, `--color-row-selected`, `--color-row-editing`, `--color-focus-ring` |
| Type | `--font-sans`, `--font-mono`, `--text-xs`..`--text-2xl`, `--leading-tight/normal`, `--font-weight-regular/medium/semibold` |
| Space | `--space-1`..`--space-8` |
| Shape | `--radius-sm/md/lg/full`, `--shadow-sm/md/lg` |
| Sizing | `--row-height`, `--control-height`, `--cell-padding-y/x`, `--sidebar-width` |
| Layering | `--z-sticky` (1), `--z-dropdown` (10), `--z-popover` (1100) |
| Motion | `--duration-fast` (120ms), `--duration-normal` (200ms); both `0ms` under `prefers-reduced-motion: reduce` |

Legacy aliases `--bg --panel --text --muted --border --accent --accent-text --hover --error` remain and map to the tokens above; new code uses the `--color-*` names. Colour literals are allowed only in `tokens.css`.

## Themes

Default follows the OS (`prefers-color-scheme`). `data-theme="light|dark"` on `<html>` forces a theme. Dark values are defined twice, identically: under `[data-theme="dark"]` and under `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) }`. Use `src/ui-preferences.ts` (`applyUiPreferences`, `resolveTheme`, `useResolvedTheme`) - never set the attribute by hand. Charts and canvas code read the resolved theme through `useResolvedTheme()`.

## Density

Comfortable is the default (no attribute). `data-density="compact"` lowers `--row-height` (2.25 to 1.75rem), `--control-height` (2.25 to 1.875rem) and cell padding. Dense tables must size rows and cells from those tokens.

## Contrast (WCAG AA, computed from tokens)

| Theme | Pair | Ratio |
|---|---|---|
| light | text `#111827` on bg `#f6f7f9` | 16.55 |
| light | text on surface `#ffffff` | 17.74 |
| light | muted `#4b5563` on bg | 7.05 |
| light | muted on surface | 7.56 |
| light | muted on surface-sunken `#eceef2` | 6.51 |
| light | negative `#b3261e` on surface | 6.54 |
| light | accent-text `#ffffff` on accent `#2456c7` | 6.50 |
| dark | text `#f1f3f6` on bg `#14171c` | 16.16 |
| dark | text on surface `#1b1f26` | 14.87 |
| dark | muted `#a6aebb` on bg | 8.03 |
| dark | muted on surface | 7.39 |
| dark | muted on surface-sunken `#101318` | 8.32 |
| dark | negative `#ff9a92` on surface | 8.10 |
| dark | accent-text `#0b1020` on accent `#7aa2f0` | 7.44 |
| light | border-strong `#767f8f` on bg | 3.77 |
| light | border-strong on surface | 4.04 |
| dark | border-strong `#7a8696` on bg | 4.86 |
| dark | border-strong `#7a8696` on surface | 4.47 |
| light | status-paid `#047857` on status-paid-bg `#ecfdf5` | 5.21 |
| light | status-overdue `#b91c1c` on status-overdue-bg `#fef2f2` | 5.91 |
| light | status-draft `#475569` on status-draft-bg `#f1f5f9` | 6.92 |
| light | status-void `#4b5563` on status-void-bg `#f3f4f6` | 6.87 |
| light | status-sent `#1d4ed8` on status-sent-bg `#eff6ff` | 6.16 |
| light | brand-navy `#1e3a5f` on surface | 11.50 |
| dark | status-paid `#6ee7b7` on status-paid-bg `#12301f` | 9.38 |
| dark | status-overdue `#fca5a5` on status-overdue-bg `#3a1a19` | 8.25 |
| dark | status-draft `#cbd5e1` on status-draft-bg `#262c36` | 9.45 |
| dark | status-void `#b6bdc9` on status-void-bg `#2a2d33` | 7.30 |
| dark | status-sent `#93c5fd` on status-sent-bg `#172640` | 8.39 |
| dark | brand-navy `#8fb0dc` on surface | 7.41 |

All text pairs are at or above 4.5:1; `--color-border-strong` (form control borders) is at or above 3:1 against both backgrounds.

## Component inventory (`src/components/`, exported from `src/components/index.ts`)

Button and IconButton, Toolbar and ToolbarButton, Tabs and TabPanel (a tab item takes an optional decorative `icon`, hidden from assistive tech; a panel unmounts its children while not selected, and `keepMounted` keeps them mounted but hidden so typed text and unsaved edits survive a tab switch; use it for tabs that hold forms, leave it off for the rest), Card and StatCard (KPI tile), Field (its `error` renders with `role="alert"` so it is announced), TextInput, Select and Checkbox (form controls are `box-sizing: border-box`, so `width: 100%` never overflows a cell), DateInput (the shared date field: type or pick from a calendar popover; use it for every date field. The calendar button is not a tab stop — Alt+ArrowDown opens the calendar from the field — and the field is marked invalid only once the typed text can no longer become a valid date), Dialog (optional `describedBy` sets `aria-describedby`) and ConfirmDialog, OverflowMenu (a trigger button that opens an action menu: `label` is the trigger text and accessible name, `items` take `onSelect`, `tone: "danger"`, `separatorBefore` and `disabled`; ArrowDown/ArrowUp, Home/End, Escape (returns focus to the trigger) and Tab are handled), DataTable (opt-in header sorting: a column with `sortValue` is sortable, `sort` / `onSortChange` control it, header clicks cycle ascending, descending, off, and the header carries `aria-sort`), Money, ColumnChooser, HelpLink and HelpTopicDialog (`src/help/`: a ghost **Help** button opens a topic in a dialog over the current screen without leaving it; never place it inside a `p` or a heading), and the feedback set StatusBar, EmptyState, Spinner (default label "Loading…"), Skeleton, InlineAlert (optional `onDismiss` adds a close button), ActionReason and PageHeader. Combobox is the shared searchable picker (`free` keeps typed text, `select` only takes an option; pass `selectedId` when two options can share a label; `searchGroups={false}` leaves group titles out of the search); build account lists with `accountOptions` (`src/pages/account-options.ts`). Toast shows a finished action in the corner region that `App.tsx` mounts once: 5 seconds, or `TOAST_LONG_DURATION_MS` with counts, file paths or an action. Use Toast for finished actions, InlineAlert for lasting states and errors.

## Buttons and action bars

Every action button is a `Button` or a `ToolbarButton`. Tabs, menu items, filter chips and names that open a record keep their own styles. `ToolbarButton` is a `Button` with roving focus, so both look the same: border, fill, `--control-height`, optional icon to the left of the text.

| Variant | Use it for |
|---------|------------|
| `primary` | The one main action of a toolbar, section or dialog (Enter, Finish, Save, Import). Never on an action repeated on every row of a table; a toggle (`aria-pressed`) may use it to show the selected choice. When a later step has its own main action, the earlier button drops to `secondary`. |
| `secondary` (default) | Every other action, including Cancel, Close and "Back to …". |
| `danger` | Deleting, voiding, rejecting or discarding something, or replacing the book from a backup. Confirm it first, unless it only sets a choice that can be changed before saving. Not for Cancel. It stays red on hover. |
| `ghost` (not on `ToolbarButton`) | Icon-only buttons and low-key actions inside a row. Never for a standalone action: it looks like plain text. |

- Every `ToolbarButton` has an icon (lucide-react, `size={16}`).
- "Back" and "Back to …" buttons that leave a page or view have an `ArrowLeft` icon, including the Back step button inside an import wizard.
- Dialog footers put Cancel or Close first and the main action last.
- Adding or editing one transaction outside the register row uses `src/pages/transactions/EditTransactionDialog.tsx` (Payments, Manage Entities, the register's **Edit in dialog**). Do not add another inline form for it.
- A page that changes transactions announces it through `src/account-changes.ts`, once and only after success; a page that shows transactions listens to it. Pass the transaction as it was opened as `expected` when saving.
- Never put two buttons that do the same thing in one toolbar or action bar. Show the one that fits the current state. An empty list may repeat the page's create button.
- A main action that is disabled for a reason the user can fix says why in visible text next to it, in a `role="status"` element that stays mounted. Link it with `aria-describedby`, using an id from `useId()` because several tabs can be open at once. Use the `ActionReason` component for this on new and changed screens. Register's Enter is linked to the imbalance text in the split view instead. Some older screens do not say why yet, for example Link deposit, Plan import (GnuCash), Commit accepted (Proposals) and Confirm billing (Time Log).

A page whose main action must stay reachable while a long list scrolls puts its `Toolbar` in a bar that is the last element of the page, `position: sticky` at the bottom, with an opaque background and a top border. Set `padding-bottom: 0` and a `scroll-padding-block-end` on that page's `.content`, so the bar sits on the bottom edge and never covers a focused row. The Reconcile page is the example (`src/styles/pages/reconcile.css`).

## Layout rules

Sidebar (`--sidebar-width`) on the left, a tab strip above the content (the pinned page tab plus register and reconcile tabs), then a single scrolling `.content` area with `--space-5` / `--space-6` padding. One `h1` per page. Pages never hard-code widths that break at 1024 px.

## Page classes

- **Dense ledger** (register, reconcile, bills grid, import review, statements): tables fill the width, rows use `--row-height`, banded with `--color-row-band`, selection `--color-row-selected`, editing `--color-row-editing`; few cards, many rows; keyboard first.
- **Fintech card** (dashboard, reports, accounts overview, settings): `--color-surface-raised` cards with `--radius-lg` and `--shadow-sm`, KPI tiles, generous spacing.
- **Two panes** (ask, manage entities): not a card page, and the page does not scroll. Ask has a chat list and one conversation column with one composer (`src/styles/pages/chat.css`). Manage Entities has a list and a details pane that scroll on their own, and one pane at a time below 760 px of content width (`src/styles/pages/entities.css`).

Buttons in a list header share the toolbar button style, height and an icon, including ones that open a panel (`src/pages/entities/EntityFilters.tsx`). Button text uses sentence case.

## Money display

Integer cents only; format at the edge. Amounts use `font-variant-numeric: tabular-nums` and are right-aligned. Negatives render in `--color-negative` with a leading minus; colour is never the only signal (keep the sign, a label or an icon). Positive deltas may use `--color-positive` but also carry a sign or label.

## Focus and keyboard

Global `:focus-visible` outline uses `--color-focus-ring` (2 px, 2 px offset); never remove it without a replacement. Every interactive element is reachable by keyboard, has an accessible name, and icon-only buttons have `aria-label`. Hit targets are at least `--control-height` tall. Transitions use the duration tokens only.

Shell shortcuts (`src/shell/use-shortcuts.ts`, one window keydown listener):

- Ctrl/Cmd+K opens the command palette.
- Ctrl+W closes the active tab and is ignored on the pinned tab. Cmd+W on macOS is never intercepted, so the native Close Window command from `Menu::default` (`src-tauri/src/lib.rs`) keeps working (D11). The palette footer hint reads "Ctrl+W closes tab".
- Ctrl+Tab and Ctrl+Shift+Tab cycle the tabs.
- Shortcuts are suppressed while another dialog is open (the palette is the only dialog that does not suppress them).

Register keys (`src/pages/RegisterPage.tsx`): Enter in an entry row saves it, Esc cancels the edit (or resets the blank row), and Ctrl/Cmd+D duplicates the selected row into the blank entry row (ignored while focus is in an input, select or textarea, or a dialog is open).

## Worker checklist (from `web-design-guidelines` and `vercel-react-best-practices`)

- Semantic elements first (button, a, label, table, th scope); form controls have labels; errors tied with `aria-describedby`; status via `role="status"`.
- No colour-only meaning; contrast >= 4.5:1 for text via tokens; honour `prefers-reduced-motion` (the duration tokens drop to `0ms` and Reports chart animation is disabled).
- Visible focus; no `outline: none` without replacement; no keyboard traps; modals trap and restore focus.
- Responsive from 1024 px down; no horizontal page scroll; long text wraps (`overflow-wrap`).
- Tabular numerals for numbers; `Intl` formatting for dates; truncate with `text-overflow` plus a title.
- React: derive state during render rather than effects; stable keys; memoize only measured hot paths; clean up listeners and observers in effects; keep per-row components cheap in large lists; lazy-load heavy page code.

## Palette values

| Token | Light | Dark |
|---|---|---|
| `--color-bg` | `#f6f7f9` | `#14171c` |
| `--color-surface` | `#ffffff` | `#1b1f26` |
| `--color-surface-raised` | `#ffffff` | `#232831` |
| `--color-surface-sunken` | `#eceef2` | `#101318` |
| `--color-text` | `#111827` | `#f1f3f6` |
| `--color-text-muted` | `#4b5563` | `#a6aebb` |
| `--color-border` | `#d5d9e0` | `#2f353f` |
| `--color-accent` | `#2456c7` | `#7aa2f0` |
| `--color-positive` | `#166534` | `#5ddf8a` |
| `--color-negative` | `#b3261e` | `#ff9a92` |
| `--color-warning` | `#8a5a00` | `#f5c451` |
| `--color-info` | `#1d4f91` | `#8db5f5` |
| `--color-status-paid` | `#047857` | `#6ee7b7` |
| `--color-status-paid-bg` | `#ecfdf5` | `#12301f` |
| `--color-status-overdue` | `#b91c1c` | `#fca5a5` |
| `--color-status-overdue-bg` | `#fef2f2` | `#3a1a19` |
| `--color-status-draft` | `#475569` | `#cbd5e1` |
| `--color-status-draft-bg` | `#f1f5f9` | `#262c36` |
| `--color-status-void` | `#4b5563` | `#b6bdc9` |
| `--color-status-void-bg` | `#f3f4f6` | `#2a2d33` |
| `--color-status-sent` | `#1d4ed8` | `#93c5fd` |
| `--color-status-sent-bg` | `#eff6ff` | `#172640` |
| `--color-brand-navy` | `#1e3a5f` | `#8fb0dc` |
