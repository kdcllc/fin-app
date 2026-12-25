# `src/modules` — adding a module

A **module** is a feature group: pages, dashboard cards, settings sections, register
actions and chat tools. Its pages are listed only when it applies to the open book;
its cards, settings sections and register actions always render, so each must handle a
book the module does not apply to. Business (invoices, estimates, customers) and
Bills (the Insurance page, the Bills due card and the bill and policy chat tools) are the
installed modules, as are Receipts, Investments and Data brokers (letters asking data brokers to remove a household's listings, their replies and follow-ups, optional sightings and an import from data-broker-removal).

## What a module is, and is not

- Modules are **compiled in**. They are listed in `installed.ts` and built with
  the app. fin-app loads no outside code at run time and has no plug-in system.
  The reason: any code in the main webview can run any SQL on the book.
- A module is TypeScript and React. It reads and writes the book only through
  `src/core` (import from `../../core`, never a deeper path).
- A module cannot add tables by itself. A module with its own data needs
  repositories in `src/core`, their place in `Repositories`, and a migration.
  That is core work; do it first.

## Steps

1. Create `src/modules/<name>/` with an `index.tsx` that exports an `AppModule`
   (the contract is `types.ts`; it has no runtime imports).
2. Give it an `id`, a `navGroup` (`label`, and which core group it follows:
   `Overview`, `Books`, `Insights` or `Data`) and its `pages`.
3. Write `isActive(repos)`: true when the module applies to the open book. It runs when
   a book opens and when one of your pages calls `onModuleChanged()`, so call that after a
   change that turns the module on or off. Pages of an inactive module are not listed but
   still open through `onOpenPage`: link your setup page from a settings section, as
   Business does.
4. Add any dashboard cards, settings sections, register actions or assistant. Put CSS in
   `src/styles/pages/` and add an `@import` for it in `src/App.css`.
5. Add one line to `INSTALLED_MODULES` in `installed.ts`.
6. Update the tests that pin the one-module list (see Tests), then run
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
  isActive: async () => true,
};
```

In `installed.ts`, import `helloModule` and list it: `[businessModule, helloModule]`.

## What a module can add

| Contribution          | Shows where                                | Needs the module active |
| --------------------- | ------------------------------------------ | ----------------------- |
| `pages`               | Sidebar group and command palette          | Yes                     |
| `dashboardCards`      | Dashboard                                  | No                      |
| `settingsSections`    | Settings page, one tab each                | No                      |
| `registerActions`     | Register toolbar                           | No                      |
| `categorySettings`    | Pages that show expense categories         | No                      |
| `assistant` tools     | Ask (chat): tools, prompt, example hint    | Its `isAvailable` true  |
| `assistant` card/line | Ask (chat): action cards and history lines | No                      |

A settings section is a tab of Settings, named by its `id`. A page opens Settings at that tab by passing `{ settingsTab: <section id> }` with `onOpenPage("settings", ...)`; an unknown tab is ignored.

A category setting adds one per-category control. `component` gets `{ repos, accountId, onChanged? }` and
saves at once; it renders nothing for accounts it does not cover. `loadLabels(repos)` returns a short
text of the current setting for every category the module covers, by account id, so a page can show
it without loading each component. Pages read the slot through `categorySettings(modules)`.

An optional `tab` (`ModuleCategoryTab`) shapes the Categories tab of Manage Entities: `load` returns the
groups and each category's group and tax line, `loadForm`, `saveForm` and `FormFields` add fields to the
category form, `BulkAction` acts on the ticked categories and `AddAction` creates starter categories.
Without a tab from an active module the page shows one plain list.

"Active" means `isActive` returned true; a rejected `isActive` counts as not active.
A dashboard card, settings section or register action that throws while rendering
is caught by `ModuleSlot` and shows an error alert. Pages and chat action cards have no such guard:
an error there can take down the whole window.

## Rules

- Ids: module ids, page ids (also against core pages), nav group labels, settings section ids and category setting ids must be unique.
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
  register-action ids and tool names are not checked at all. Nav group labels and
  settings section ids are compared only between modules, not with core ones such as
  `Books` or `settings-ai`.
- ESLint blocks imports of Business code from anywhere except `installed.ts` and
  `src/core/index.ts`. `tests/modules/module-boundary.test.ts` also blocks
  Business names taken from the core barrel, and any import of `src/modules`
  from `src/core`; ESLint does not enforce those two. Both path lists name
  Business files only. A new module already cannot import Business code, but nothing
  stops other code from importing the new module. Do not add its paths to those lists:
  that would let it import Business code. To isolate it, add a separate pattern to
  `eslint.config.js` and a separate check to that test.

## Tests

Adding a module breaks tests that pin today's list:
`tests/modules/business-module.test.tsx` (list equality),
`tests/modules/shell-registry.test.tsx` (page order) and
`tests/modules/page-slots.test.tsx` (when the module adds a settings section).
Update them. `tests/support/sample-module.tsx` is a complete fictional module
that fills every slot, and `tests/modules/second-module-flow.test.tsx` runs it
through the whole app.

## Worked example: Business

`business/` holds only the wiring: `index.tsx`, cards, the register actions and the
assistant. The pages stay in `src/modules/business/pages/`, the chat card in
`src/modules/business/BusinessActionCard.tsx`, the body of the Business settings page in
`src/modules/business/BusinessSettingsSection.tsx` and its form in
`src/modules/business/pages/settings/BusinessEditor.tsx` (the Settings tab is only a card that
links there, `business/BusinessSettingsCard.tsx`), the file bridge in
`src/modules/business/invoice-files.ts`, and the logic and SQL in `src/core`.

## Contributing

Send a pull request. If it bumps the version, add its `## [X.Y.Z] - YYYY-MM-DD`
section to `CHANGELOG.md` in the same format as the existing ones.
