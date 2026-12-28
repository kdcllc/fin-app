# `src/modules` — adding a module

A **module** is a feature group: pages, dashboard cards, register
actions and chat tools. A module with an `install` block is installed or removed per
book on Settings → Modules, and only an installed module contributes anything to the
shell. Business (invoices, estimates, customers), Investments and Data brokers (letters
asking data brokers to remove a household's listings, their replies and follow-ups,
optional sightings and an import from data-broker-removal) are installable. Bills (the
Insurance page, the Bills due card and the bill and policy chat tools) and Receipts have
no `install` block: they are always installed and not listed on the Modules screen. The ledger assistant (`ledger-assistant`) has no `install` block either: it has no pages and only adds the chat actions that create accounts and add transactions.

## What a module is, and is not

- Modules are **compiled in**. They are listed in `built-in.ts` (`BUILT_IN_MODULES`) and built with
  the app. fin-app loads no outside code at run time and has no plug-in system.
  The reason: any code in the main webview can run any SQL on the book.
- A module is TypeScript and React. It reads and writes the book only through
  `src/core` (import from `../../core`, never a deeper path).
- A module cannot add tables by itself. A module with its own data needs
  repositories in `src/core`, their place in `Repositories`, and its own schema.
  That is core work; do it first.
- Each installable module owns its schema. New books get only the core schema
  (`src-tauri/migrations/baseline/core.sql`); a module's tables are created when it is
  installed (`src-tauri/migrations/modules/<id>/0001_baseline.sql`, applied by the Rust
  `apply_module_schema` command after a safety backup). A schema change for a module is a
  new numbered file in its folder, added to the module's list in
  `src-tauri/src/module_schema.rs`; it runs on open for books that have the module
  installed, and when a removed module is installed again. Never edit a baseline or a
  shipped file. Core code outside the module folders must not touch a module's tables
  unless it first checks that the schema is applied (`src/core/module-schema.ts`);
  `tests/core/module-schema-core.test.ts` fails on new couplings.

## Steps

1. Create `src/modules/<name>/` with an `index.tsx` that exports an `AppModule`
   (the contract is `types.ts`; it has no runtime imports).
2. Give it an `id`, a `navGroup` (`label`, and which core group it follows:
   `Overview`, `Books`, `Insights` or `Data`) and its `pages`.
3. To make the module installable per book, add an `install` block:
   `{ name, description, hasData(repos) }`. `name` and `description` are shown on
   Settings → Modules; `hasData` says whether the book already holds the module's data.
   Leave `install` out for a module that is always installed. The install state is
   per book (`src/core/module-install.ts`): a stored Install or Remove choice
   (`modules.<id>.installed`) wins; otherwise a legacy `modules.<id>.off` means removed;
   otherwise `hasData` decides, derived on every check and never persisted. Removing
   deletes nothing. The shell re-checks when a page or section calls `onModuleChanged()`
   (`notifyModulesChanged`, `useInstalledModules` in `use-installed-modules.ts`).
4. Add any dashboard cards, register actions or assistant. Put CSS in
   `src/styles/pages/` and add an `@import` for it in `src/App.css`.
5. Add one line to `BUILT_IN_MODULES` in `built-in.ts`.
6. Update the tests that pin the module list (see Tests), then run
   `npm run typecheck`, `npm run lint` and `npx vitest run tests/modules`.

Example, a module with one page. Components live in their own file; ESLint
rejects a file that exports both a component and a non-component.

```tsx
// src/modules/hello/HelloPage.tsx
import type { ModulePageProps } from "../types";

export function HelloPage({ onOpenPage }: ModulePageProps) {
  return (
    <section className="page">
      <h1>Hello</h1>
      <button type="button" onClick={() => onOpenPage("dashboard")}>
        Back to the dashboard
      </button>
    </section>
  );
}
```

```tsx
// src/modules/hello/index.tsx
import { Star } from "lucide-react";
import type { AppModule } from "../types";
import { HelloPage } from "./HelloPage";

export const helloModule: AppModule = {
  id: "hello",
  navGroup: { label: "Hello", after: "Insights" },
  pages: [{ id: "hello-page", label: "Hello", icon: Star, component: HelloPage }],
  install: {
    name: "Hello",
    description: "A greeting page.",
    hasData: async () => false,
  },
};
```

In `built-in.ts`, import `helloModule` and add it to `BUILT_IN_MODULES`.

## What a module can add

| Contribution          | Shows where                                                                                                         | Needs the module installed      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `pages`               | Sidebar group and command palette                                                                                   | Yes                             |
| `dashboardCards`      | Dashboard                                                                                                           | Yes                             |
| `registerActions`     | Register toolbar                                                                                                    | Yes                             |
| `categorySettings`    | Pages that show expense categories                                                                                  | Yes                             |
| `assistant` tools     | Ask (chat): tools, prompt, example hint                                                                             | Yes, and its `isAvailable` true |
| `assistant` card/line | Ask (chat): action cards and history lines                                                                          | No (card becomes a note)        |
| `transactionEditors`  | Register: edit and delete of the transactions the module owns                                                       | Yes                             |
| `exporter`            | Data › Export: `skipAccounts` (accounts left out and listed) and `iifLists` (extra IIF list blocks such as `!CUST`) | Yes                             |
| `importer`            | Import page: `detect(sniff)` and a `Review` embedded for module files                                               | Yes                             |

A module has no slot on the main Settings page (the old `settingsSections` slot is removed). Its settings are a module page in its own sidebar group, like Business settings, Investments settings and Privacy settings. Set `install.settingsPageId` to that page id and Settings → Modules shows a **Settings** button for it while the module is installed; `validateModules` rejects an id that is not one of the module's own pages. A settings page may take `{ section }` in its params and scroll that section (a DOM id) into view; `useSectionScroll` does it. A legacy `settingsTab` that is not a core tab opens the default tab.

A category setting adds one per-category control. `component` gets `{ repos, accountId, onChanged? }` and
saves at once; it renders nothing for accounts it does not cover. `loadLabels(repos)` returns a short
text of the current setting for every category the module covers, by account id, so a page can show
it without loading each component. Pages read the slot through `categorySettings(modules)`.

An optional `tab` (`ModuleCategoryTab`) shapes the Categories tab of Manage Entities: `load` returns the
groups and each category's group and tax line, `loadForm`, `saveForm` and `FormFields` add fields to the
category form, `BulkAction` acts on the ticked categories and `AddAction` creates starter categories.
Without a tab from an installed module the page shows one plain list.

A transaction editor (`ModuleTransactionEditor`: `handles`, `Editor`, `remove`, and optionally
`holdingNotice` and `handlesHolding`) edits and deletes the transactions a module owns, in
place of the generic dialog and delete, which core refuses for those transactions. The
register asks the installed modules' editors (`transactionEditors(modules)` in `registry.ts`).

The shell filters modules with `installedOnly(modules, installedIds)` in `registry.ts`: a
module without an `install` block is always kept, and one with it is kept only when its id
is installed. A removed module's pages, cards, register actions, category
settings and assistant tools are not offered. A rejected install check hides only that module.
A dashboard card or register action that throws while rendering
is caught by `ModuleSlot` and shows an error alert. Pages and chat action cards have no such guard:
an error there can take down the whole window.

## Rules

- Ids: module ids, page ids (also against core pages), nav group labels and category setting ids must be unique.
- `assistant.toolPrefix` must be non-empty, and no prefix may start another or a
  core tool name. Every successful call to a prefixed tool is stored as pending, but a card
  shows only when `isAction` returns true, so give read-only tools another name.
- `ActionCard`: claim the call with `repos.chat.setToolCallAction` before doing
  the work, then store the outcome with `finalizeToolCallAction`. If the claim
  returns false, call `onReload` and do nothing else. See
  `src/modules/business/BusinessActionCard.tsx`.
- Register action `onDone(message)` shows the message and reloads the register, which
  changes `refreshKey`.
- Register actions that open a dialog call `onDialogOpenChange(true)` when it
  opens and `false` when it closes or the action unmounts.
- Money is integer cents. No SQL outside `src/core`.
- Import `src/shell` as types only. `src/core` never imports `src/modules`.

## Limits of the checks

- Startup runs `validateModules` (from `src/shell/page-registry.ts`). It does not
  get the core tool names, so a tool prefix that collides with a core tool is
  caught only by `tests/modules/business-module.test.tsx`. Duplicate card ids,
  register-action ids and tool names are not checked at all. Nav group labels are
  compared only between modules, not with core ones such as `Books`.
- The boundary is by folder. An installable module owns a core folder and a UI folder:
  Business is `src/core/business/` and `src/modules/business/`, Investments is
  `src/core/investments/` and `src/modules/investments/`, and Data brokers is
  `src/core/privacy/` (the folder name differs from the module id) and
  `src/modules/data-brokers/`. Each core folder has a `repositories/` folder and an
  `index.ts` barrel; `src/core/index.ts` composes the three barrels and re-exports them.
  The `MODULES` table in `eslint.config.js` lists the folder globs. ESLint blocks code
  outside a module's folders from importing them, except `built-in.ts`, `src/core/index.ts`
  and the other exempt importers named there; it also stops one module importing another.
  `tests/modules/module-boundary.test.ts` checks the same at file and name level for all
  three modules (its own `MODULES` list; `SHARED_NAMES` is an allow-list of names that
  several modules may use), including names taken from the core barrel and any import of
  `src/modules` from `src/core`. A new installable module adds an entry to both tables.

## Tests

Adding a module can break tests that pin today's list, such as
`tests/modules/business-module.test.tsx`, `tests/modules/shell-registry.test.tsx` (page
order) and `tests/modules/page-slots.test.tsx`; update them.
`tests/modules/installable-modules.test.tsx` and `tests/modules/modules-section.test.tsx`
cover install state and the Modules screen. `tests/support/sample-module.tsx` is a complete fictional module
that fills every slot, and `tests/modules/second-module-flow.test.tsx` runs it
through the whole app.

## Worked example: Business

`business/` holds the wiring (`index.tsx`, cards, the register actions and the
assistant) and its pages in `src/modules/business/pages/`. The chat card is in
`src/modules/business/BusinessActionCard.tsx`, the body of the Business settings page in
`src/modules/business/BusinessSettingsSection.tsx` and its form in
`src/modules/business/pages/settings/BusinessEditor.tsx` (the main Settings page has no Business tab), the file bridge in
`src/modules/business/invoice-files.ts`, and the logic and SQL in `src/core/business/`.

## Contributing

Send a pull request. If it bumps the version, add its `## [X.Y.Z] - YYYY-MM-DD`
section to `CHANGELOG.md` in the same format as the existing ones.
