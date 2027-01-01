// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BookReadOnlyContext } from "../src/book-access";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { EntityListPane } from "../src/pages/entities/EntityListPane";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
type User = ReturnType<typeof userEvent.setup>;

const PAYEES = ["Birch Hardware", "Cedar Books", "Dune Bakery", "Elm Pharmacy"];
const CATEGORIES = ["Garden", "Hobby", "Repairs"];
const ACCOUNTS = ["Daily Checking", "Rainy Savings", "Travel Card"];
const LISTS = [
  { tab: "Payees", names: PAYEES },
  { tab: "Accounts", names: ACCOUNTS },
  { tab: "Categories", names: CATEGORIES },
] as const;

beforeEach(async () => {
  t = openTestDb();
  for (const name of PAYEES) await t.repos.payees.insert({ name });
  for (const name of ACCOUNTS) await t.repos.accounts.insert({ name, kind: "checking" });
  for (const name of CATEGORIES) await t.repos.categories.insert({ name });
});

afterEach(() => {
  cleanup();
  t.close();
});

async function openList(user: User, tab: string): Promise<HTMLElement> {
  await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
  await user.click(screen.getByRole("tab", { name: tab }));
  // The invented rows have no transactions this year; list them too (Accounts has no such filter).
  const toggle = screen.queryByRole("checkbox", { name: "Show entities without activity" });
  if (toggle && !(toggle as HTMLInputElement).checked) await user.click(toggle);
  return screen.findByRole("listbox", { name: tab });
}

const names = (list: HTMLElement) =>
  within(list)
    .getAllByRole("option")
    .map((o) => o.querySelector(".entity-row__name")?.textContent);

describe("Manage Entities two-pane layout", () => {
  for (const { tab, names: expected } of LISTS) {
    it(`${tab}: arrow keys, Home and End move and select; Enter enters the details; Escape returns`, async () => {
      const user = userEvent.setup();
      render(<EntityManagementPage repos={t.repos} />);
      const list = await openList(user, tab);
      await waitFor(() => expect(names(list)).toEqual(expect.arrayContaining(expected)));
      const rows = within(list).getAllByRole("option");
      const selected = () => rows.filter((r) => r.getAttribute("aria-selected") === "true");

      // Exactly one row is in the tab order before anything is selected.
      expect(rows.filter((r) => r.tabIndex === 0)).toHaveLength(1);
      rows[0].focus();
      await user.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(rows[1]);
      expect(selected()).toEqual([rows[1]]);
      await user.keyboard("{End}");
      expect(document.activeElement).toBe(rows[rows.length - 1]);
      expect(selected()).toEqual([rows[rows.length - 1]]);
      await user.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(rows[rows.length - 1]);
      await user.keyboard("{Home}");
      expect(document.activeElement).toBe(rows[0]);
      await user.keyboard("{ArrowDown}{ArrowUp}");
      expect(document.activeElement).toBe(rows[0]);
      expect(selected()).toEqual([rows[0]]);
      expect(rows[0].tabIndex).toBe(0);

      const title = rows[0].querySelector(".entity-row__name")!.textContent!;
      await user.keyboard("{Enter}");
      const details = await screen.findByRole("complementary", { name: `${title} transactions` });
      expect(document.activeElement).toBe(details);
      await user.keyboard("{Escape}");
      expect(document.activeElement).toBe(rows[0]);
      expect(rows[0].getAttribute("aria-selected")).toBe("true");
    });
  }

  it("keeps the details header actions in view and Back focuses the same row", async () => {
    const user = userEvent.setup();
    const { container } = render(<EntityManagementPage repos={t.repos} />);
    const list = await openList(user, "Payees");
    const target = within(list).getByRole("option", { name: "Cedar Books" });
    await user.click(target);
    const workspace = container.querySelector(".entity-workspace") as HTMLElement;
    expect(workspace.getAttribute("data-view")).toBe("details");
    const details = screen.getByRole("complementary", { name: "Cedar Books transactions" });
    expect(within(details).getByRole("heading", { name: "Cedar Books" })).toBeTruthy();
    expect(within(details).getByRole("button", { name: "Edit Cedar Books" })).toBeTruthy();
    expect(within(details).getByRole("button", { name: "More actions" })).toBeTruthy();

    await user.click(within(details).getByRole("button", { name: "Back to payees" }));
    expect(workspace.getAttribute("data-view")).toBe("list");
    expect(document.activeElement).toBe(target);
    expect(target.getAttribute("aria-selected")).toBe("true");
  });

  it("highlights the last selection per tab and shows an empty state when nothing is selected", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    const list = await openList(user, "Payees");
    expect(screen.getByText("Select a payee")).toBeTruthy();
    await user.click(within(list).getByRole("option", { name: "Dune Bakery" }));
    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    expect(screen.getByText("Select an account")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Payees" }));
    const again = await screen.findByRole("option", { name: "Dune Bakery" });
    expect(again.getAttribute("aria-selected")).toBe("true");
  });

  it("gives each row its full name as a tooltip and keeps the name on one line", async () => {
    const long = "Northern Regional Wholesale Supply And Distribution Cooperative";
    await t.repos.payees.insert({ name: long });
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    const list = await openList(user, "Payees");
    const row = within(list).getByRole("option", { name: long });
    expect(row.getAttribute("title")).toBe(long);
  });

  it("offers the list header controls: search count, New, sort and one Filters disclosure", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await openList(user, "Categories");
    expect(screen.getByRole("searchbox", { name: "Search categories" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New category" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Sort categories by" })).toBeTruthy();
    const filters = document.querySelector("details.entity-filters")!;
    expect(within(filters as HTMLElement).getAllByRole("checkbox")).toHaveLength(2);
    expect(filters.querySelector("summary")?.textContent).toBe("Filters (1)");
    expect(filters.querySelector("summary")?.className).toContain("ui-button");
  });

  for (const [tab, name, dialog] of [
    ["Payees", "Cedar Books", "Edit payee"],
    ["Categories", "Hobby", "Edit category"],
    ["Accounts", "Rainy Savings", "Edit account"],
  ] as const) {
    it(`${tab}: double-click opens the edit dialog of that row; one click does not`, async () => {
      const user = userEvent.setup();
      render(<EntityManagementPage repos={t.repos} />);
      const list = await openList(user, tab);
      await user.click(await within(list).findByRole("option", { name }));
      expect(screen.queryByRole("dialog")).toBeNull();
      await user.click(within(list).getAllByRole("option")[0]);
      await user.dblClick(within(list).getByRole("option", { name }));
      const opened = await screen.findByRole("dialog", { name: dialog });
      expect(within(opened).getByDisplayValue(name)).toBeTruthy();
    });
  }

  it("double-click does not edit an account in a read-only book", async () => {
    const user = userEvent.setup();
    render(
      <BookReadOnlyContext.Provider value={true}>
        <EntityManagementPage repos={t.repos} />
      </BookReadOnlyContext.Provider>,
    );
    const list = await openList(user, "Accounts");
    await user.dblClick(await within(list).findByRole("option", { name: "Rainy Savings" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes Filters with Escape or a click outside, not with a click inside", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await openList(user, "Categories");
    const filters = document.querySelector<HTMLDetailsElement>("details.entity-filters")!;
    const summary = filters.querySelector("summary")!;
    filters.open = true;
    await user.click(within(filters).getAllByRole("checkbox")[0]);
    expect(filters.open).toBe(true);
    await user.keyboard("{Escape}");
    expect(filters.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    filters.open = true;
    await user.click(screen.getByRole("searchbox", { name: "Search categories" }));
    expect(filters.open).toBe(false);
  });

  it("returns to the list when the shown payee is deleted", async () => {
    const user = userEvent.setup();
    const { container } = render(<EntityManagementPage repos={t.repos} />);
    const list = await openList(user, "Payees");
    await user.click(within(list).getByRole("option", { name: "Cedar Books" }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await screen.findByText("Select a payee");
    expect(container.querySelector(".entity-workspace")?.getAttribute("data-view")).toBe("list");
    expect(document.activeElement?.getAttribute("role")).toBe("option");
  });

  it("returns focus to More actions when a dialog opened from it is cancelled", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    const list = await openList(user, "Payees");
    await user.click(within(list).getByRole("option", { name: "Cedar Books" }));
    const trigger = screen.getByRole("button", { name: "More actions" });
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(trigger);
  });

  it("closes Filters when focus moves on to another control", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await openList(user, "Payees");
    const filters = document.querySelector<HTMLDetailsElement>("details.entity-filters")!;
    filters.open = true;
    // The last filter: Tab from it leaves the Filters panel.
    within(filters).getAllByRole("checkbox").at(-1)!.focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Sort payees by" }));
    expect(filters.open).toBe(false);
  });

  it("sorts the list by name, total and count", async () => {
    const [birch, cedar, dune] = await t.repos.payees.list();
    const account = (await t.repos.accounts.list())[0].id;
    const category = (await t.repos.categories.list()).find((c) => c.name === "Garden")!.id;
    const year = new Date().getFullYear();
    // Cedar has the largest total, Dune the most transactions.
    for (const [payee, cents] of [
      [birch.id, 1500],
      [birch.id, 1600],
      [cedar.id, 9000],
      [dune.id, 100],
      [dune.id, 110],
      [dune.id, 120],
    ]) {
      await t.repos.payments.insert({
        payee_id: payee,
        account_id: account,
        category_id: category,
        date: `${year}-01-15`,
        amount_cents: cents,
        source: "manual",
      });
    }
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    const list = await openList(user, "Payees");
    await waitFor(() => expect(names(list)).toHaveLength(4));
    const sort = screen.getByRole("combobox", { name: "Sort payees by" });
    await user.selectOptions(sort, "Sort: Total");
    expect(names(list)).toEqual(["Cedar Books", "Birch Hardware", "Dune Bakery", "Elm Pharmacy"]);
    await user.selectOptions(sort, "Sort: Count");
    expect(names(list)).toEqual(["Dune Bakery", "Birch Hardware", "Cedar Books", "Elm Pharmacy"]);
    await user.selectOptions(sort, "Sort: Name");
    expect(names(list)).toEqual(["Birch Hardware", "Cedar Books", "Dune Bakery", "Elm Pharmacy"]);
  });

  it("renders list groups with section headers (slot for the selection task)", async () => {
    render(
      <EntityListPane
        kind="payee"
        items={[
          {
            id: 1,
            name: "One",
            secondary: "a",
            archived: false,
            count: 1,
            totalCents: 100,
            group: "Open",
          },
          {
            id: 2,
            name: "Two",
            secondary: "b",
            archived: false,
            count: 2,
            totalCents: 200,
            group: "Closed",
          },
        ]}
        totalCount={2}
        query=""
        onQuery={() => {}}
        selectedId={null}
        onSelect={() => {}}
        onActivate={() => {}}
        onOpen={() => {}}
        newAction={null}
        sort={{ value: "name", options: ["name"], onChange: () => {} }}
        filters={null}
        title="Payees"
        loading={false}
        busy={false}
        loadError={null}
        onRetry={() => {}}
        emptyMode={null}
        periodLabel="2026"
        allTime={false}
        onShowAllTime={() => {}}
        onNew={() => {}}
        newDisabled={false}
      />,
    );
    const list = screen.getByRole("listbox", { name: "Payees" });
    expect(
      Array.from(list.children).map(
        (c) => c.querySelector(".entity-row__name")?.textContent ?? c.textContent,
      ),
    ).toEqual(["Open", "One", "Closed", "Two"]);
  });
});

describe("Manage Entities layout stylesheet", () => {
  const css = readFileSync("src/styles/pages/entities.css", "utf8");

  it("switches panes with a container query at 760px, with no script measuring", () => {
    expect(css).toMatch(/container-type:\s*inline-size/);
    expect(css).toMatch(/@container entities \(min-width:\s*760px\)/);
    expect(css).toMatch(/minmax\(18rem,\s*22rem\)\s+minmax\(0,\s*1fr\)/);
    for (const file of [
      "src/pages/entities/EntityWorkspace.tsx",
      "src/pages/entities/EntityListPane.tsx",
      "src/pages/entities/EntityDetailsPane.tsx",
    ]) {
      expect(readFileSync(file, "utf8")).not.toMatch(
        /getBoundingClientRect|offsetWidth|clientWidth|matchMedia|ResizeObserver/,
      );
    }
  });

  it("scrolls the list and the details body on their own, without page scroll", () => {
    for (const selector of [".entity-list__scroll", ".entity-details__body"]) {
      const block =
        new RegExp(`${selector.replace(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
      expect(block, selector).toMatch(/min-height:\s*0/);
      expect(block, selector).toMatch(/overscroll-behavior:\s*contain/);
      expect(block, selector).toMatch(/overflow(-y)?:\s*(auto|scroll)/);
    }
    expect(/\.entity-management-page \{([^}]*)\}/.exec(css)?.[1]).toMatch(/height:\s*100%/);
  });

  it("keeps the hidden pane laid out so the list keeps its scroll position", () => {
    expect(css).toMatch(/\[data-view="details"\] \.entity-list[^{]*\{[^}]*visibility:\s*hidden/);
    expect(css).not.toMatch(/\[data-view="details"\] \.entity-list[^{]*\{[^}]*display:\s*none/);
  });

  it("keeps the Total summary and the pinned action buttons apart, and lets the buttons wrap", () => {
    const actions = /\.entity-details__actions \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
    expect(actions).toMatch(/max-inline-size:\s*100%/);
    expect(actions).not.toMatch(/flex:\s*none/);
    const titles = /\.entity-details__titles \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(titles).toMatch(/min-width:\s*0/);
    // Markup: the summary (Total) lives in the titles block; the actions are its sibling.
    const pane = readFileSync("src/pages/entities/EntityDetailsPane.tsx", "utf8");
    const titlesAt = pane.indexOf('className="entity-details__titles"');
    const summaryAt = pane.indexOf('className="entity-details__summary"');
    const actionsAt = pane.indexOf('className="entity-details__actions"');
    expect(titlesAt).toBeGreaterThan(-1);
    expect(summaryAt).toBeGreaterThan(titlesAt);
    expect(actionsAt).toBeGreaterThan(summaryAt);
  });
});

describe("Empty and fully closed books", () => {
  it("does not report a failed load when a blank payee name is refused in an empty book", async () => {
    t.close();
    t = openTestDb();
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await user.click((await screen.findAllByRole("button", { name: "New payee" }))[0]);
    const dialog = await screen.findByRole("dialog", { name: "New payee" });
    await user.click(within(dialog).getByRole("button", { name: "Create payee" }));
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Could not load payees.")).toBeNull();
  });

  it("says every account is closed and offers to show them", async () => {
    const user = userEvent.setup();
    for (const a of await t.repos.accounts.list()) await t.repos.accounts.archive(a.id);
    render(<EntityManagementPage repos={t.repos} />);
    await user.click(await screen.findByRole("tab", { name: "Accounts" }));
    expect(await screen.findByText("Every account is closed and hidden.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show closed accounts" }));
    expect(await screen.findByRole("option", { name: /Daily Checking/ })).toBeTruthy();
  });
});
