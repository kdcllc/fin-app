// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listEntityTransactions, type EntityTransactions, type Repositories } from "../src/core";
import { formatCents } from "../src/ui-format";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { openTestDb, type TestDb } from "./support/test-db";
import { buildAgentLedger, type AgentLedger } from "./support/agent-ledger-fixture";

let t: TestDb;
let fx: AgentLedger;

beforeEach(async () => {
  t = openTestDb();
  fx = await buildAgentLedger(t);
});
afterEach(() => {
  cleanup();
  t.close();
});

async function ready() {
  // The fixture book's activity is not in the current year; the list defaults to This year.
  await userEvent.click(await screen.findByRole("radio", { name: "All time" }));
  await screen.findByRole("option", { name: "Downtown Dentist Office" }, { timeout: 10_000 });
}

/** Lists payees/categories with no transactions too, so "N of M" counts every entity. */
async function showInactive() {
  await userEvent.click(
    await screen.findByRole("checkbox", { name: "Show entities without activity" }),
  );
}

function tableRows(name: string): HTMLElement[] {
  return within(screen.getByRole("listbox", { name })).getAllByRole("option");
}

function withQuery(
  query: (ref: { kind: string; id: number }) => Promise<EntityTransactions>,
): Repositories {
  return { ...t.repos, entityTransactions: { query } } as unknown as Repositories;
}

const EMPTY: EntityTransactions = { rows: [], total_cents: 0, count: 0, truncated: false };

describe("Managed Entities search", () => {
  it("filters case- and accent-insensitively, shows N of M, clears via button and Esc", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await ready();
    await showInactive();
    const total = (await t.repos.payees.list({ includeArchived: true })).length;
    expect(screen.getByText(`${total} of ${total}`)).toBeTruthy();
    expect(screen.getByText(`${total} of ${total}`).getAttribute("aria-live")).toBe("polite");

    const box = screen.getByRole("searchbox", { name: "Search payees" });
    await user.type(box, "DÉNTIST");
    expect(screen.getByText(`1 of ${total}`)).toBeTruthy();
    expect(tableRows("Payees")).toHaveLength(1);

    await user.clear(box);
    await user.type(box, "zzzz-nothing");
    expect(screen.getByText(`0 of ${total}`)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect((box as HTMLInputElement).value).toBe("");
    expect(screen.getByText(`${total} of ${total}`)).toBeTruthy();

    await user.type(box, "dentist{Escape}");
    expect((box as HTMLInputElement).value).toBe("");
    expect(screen.getByText(`${total} of ${total}`)).toBeTruthy();
  });

  it("keeps the query per tab while switching tabs", async () => {
    const user = userEvent.setup();
    await t.repos.accounts.insert({ name: "Travel Card", kind: "credit", last4: "7788" });
    render(<EntityManagementPage repos={t.repos} />);
    await ready();
    await showInactive(); // the category total below is "N of every category"
    await user.type(screen.getByRole("searchbox", { name: "Search payees" }), "dentist");
    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    expect(
      (screen.getByRole("searchbox", { name: "Search accounts" }) as HTMLInputElement).value,
    ).toBe("");
    await user.type(screen.getByRole("searchbox", { name: "Search accounts" }), "check");
    const accounts = await t.repos.accounts.list({ includeArchived: true });
    const checkMatches = accounts.filter((a) => a.name.toLowerCase().includes("check"));
    expect(checkMatches.length).toBeGreaterThan(0);
    expect(screen.getByText(`${checkMatches.length} of ${accounts.length}`)).toBeTruthy();
    const accountRows = tableRows("Accounts");
    expect(accountRows).toHaveLength(checkMatches.length);
    for (const row of accountRows) expect(row.textContent?.toLowerCase()).toContain("check");
    await user.clear(screen.getByRole("searchbox", { name: "Search accounts" }));
    await user.type(screen.getByRole("searchbox", { name: "Search accounts" }), "7788");
    expect(tableRows("Accounts")).toHaveLength(1);
    expect(within(tableRows("Accounts")[0]).getByText("Travel Card")).toBeTruthy();
    // Account search covers name and last4 only, not the account kind.
    await user.clear(screen.getByRole("searchbox", { name: "Search accounts" }));
    await user.type(screen.getByRole("searchbox", { name: "Search accounts" }), "credit");
    expect(screen.getByText(`0 of ${accounts.length}`)).toBeTruthy();
    await user.clear(screen.getByRole("searchbox", { name: "Search accounts" }));
    await user.type(screen.getByRole("searchbox", { name: "Search accounts" }), "check");
    await user.click(screen.getByRole("tab", { name: "Categories" }));
    await user.type(screen.getByRole("searchbox", { name: "Search categories" }), "medical");
    const cats = await t.repos.categories.list({ includeArchived: true });
    const catMatches = cats.filter((c) => c.name.toLowerCase().includes("medical"));
    expect(catMatches.length).toBeGreaterThan(0);
    expect(tableRows("Categories")).toHaveLength(catMatches.length);
    expect(screen.getByText(`${catMatches.length} of ${cats.length}`)).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Payees" }));
    expect(
      (screen.getByRole("searchbox", { name: "Search payees" }) as HTMLInputElement).value,
    ).toBe("dentist");
    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    expect(
      (screen.getByRole("searchbox", { name: "Search accounts" }) as HTMLInputElement).value,
    ).toBe("check");
  });
});

describe("Managed Entities transactions pane", () => {
  it("shows a payee's transactions with count and total, and Escape returns focus to the row", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await ready();
    const expected = await listEntityTransactions(t.repos, {
      kind: "payee",
      id: fx.payees.dentist,
    });

    await user.click(
      within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
        name: "Downtown Dentist Office",
      }),
    );
    const pane = await screen.findByRole("complementary", {
      name: "Downtown Dentist Office transactions",
    });
    await within(pane).findByRole("table", { name: "Transactions for Downtown Dentist Office" });
    expect(within(pane).getByRole("heading", { name: "Downtown Dentist Office" })).toBeTruthy();
    expect(pane.querySelector(".entity-details__kind")?.textContent).toBe("Payee");
    expect(within(pane).getByText(`${expected.count} transactions`)).toBeTruthy();
    const summary = pane.querySelector(".entity-details__summary") as HTMLElement;
    expect(summary.textContent).toContain(formatCents(expected.total_cents));
    expect(
      within(
        screen.getByRole("table", { name: "Transactions for Downtown Dentist Office" }),
      ).getAllByRole("row"),
    ).toHaveLength(expected.rows.length + 1);

    pane.focus();
    await user.keyboard("{Escape}");
    const row = within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
      name: "Downtown Dentist Office",
    });
    expect(document.activeElement).toBe(row);
    // The selection stays, so the details stay beside the list.
    expect(row.getAttribute("aria-selected")).toBe("true");
    expect(
      screen.getByRole("complementary", { name: "Downtown Dentist Office transactions" }),
    ).toBeTruthy();
  });

  it("opens the details from the keyboard on a row and moves focus into them", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await ready();
    const row = within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
      name: "Downtown Dentist Office",
    });
    row.focus();
    await user.keyboard("{Enter}");
    const pane = await screen.findByRole("complementary", {
      name: "Downtown Dentist Office transactions",
    });
    expect(document.activeElement).toBe(pane);
  });

  it("shows a category's and an account's transactions", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await ready();

    await user.click(screen.getByRole("tab", { name: "Categories" }));
    const medical = await listEntityTransactions(t.repos, {
      kind: "category",
      id: fx.accounts.medical,
    });
    await user.click(
      within(screen.getByRole("listbox", { name: "Categories" })).getByRole("option", {
        name: "Medical",
      }),
    );
    const catPane = await screen.findByRole("complementary", { name: "Medical transactions" });
    await within(catPane).findByText(`${medical.count} transactions`);
    expect(
      (catPane.querySelector(".entity-details__summary") as HTMLElement).textContent,
    ).toContain(formatCents(medical.total_cents));

    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    const checking = await listEntityTransactions(t.repos, {
      kind: "account",
      id: fx.accounts.checking,
    });
    await user.click(
      within(screen.getByRole("listbox", { name: "Accounts" })).getByRole("option", {
        name: "Checking",
      }),
    );
    const accPane = await screen.findByRole("complementary", { name: "Checking transactions" });
    await within(accPane).findByText(`${checking.count} transactions`);
    expect(
      (accPane.querySelector(".entity-details__summary") as HTMLElement).textContent,
    ).toContain(formatCents(checking.total_cents));
  });

  it("sorts by amount when the Amount header is clicked", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await ready();
    await user.click(
      within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
        name: "Downtown Dentist Office",
      }),
    );
    const table = await screen.findByRole("table", {
      name: "Transactions for Downtown Dentist Office",
    });
    const amounts = () =>
      within(table)
        .getAllByRole("row")
        .slice(1)
        .map((r) => (r.querySelectorAll("td")[4] as HTMLElement).textContent as string);
    // Default is date descending (header marked), then amount ascending.
    expect(
      within(table).getByRole("columnheader", { name: /Date/ }).getAttribute("aria-sort"),
    ).toBe("descending");
    await user.click(within(table).getByRole("button", { name: /Amount/ }));
    expect(amounts()).toEqual(["-$200.00", "-$175.50", "-$150.00"]);
    await user.click(within(table).getByRole("button", { name: /Amount/ }));
    expect(amounts()).toEqual(["-$150.00", "-$175.50", "-$200.00"]);
  });

  it("shows an empty state for an entity without transactions", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={withQuery(async () => EMPTY)} />);
    await ready();
    await user.click(
      within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
        name: "Downtown Dentist Office",
      }),
    );
    expect(await screen.findByText("No transactions for Downtown Dentist Office")).toBeTruthy();
  });

  it("shows a truncated notice when the result is truncated", async () => {
    const user = userEvent.setup();
    const real = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    render(
      <EntityManagementPage
        repos={withQuery(async () => ({
          ...real,
          count: real.count + 10,
          total_cents: real.total_cents + 12_345,
          truncated: true,
        }))}
      />,
    );
    await ready();
    await user.click(
      within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
        name: "Downtown Dentist Office",
      }),
    );
    expect(await screen.findByText(/Showing the first 3 of 13 transactions/)).toBeTruthy();
    const footer = document.querySelector(".entity-details__summary") as HTMLElement;
    expect(footer.textContent).toContain("13 transactions");
    expect(footer.textContent).toContain(formatCents(real.total_cents + 12_345));
  });

  it("shows each row's check number on the muted second line", async () => {
    const user = userEvent.setup();
    const real = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    render(
      <EntityManagementPage
        repos={withQuery(async () => ({
          ...real,
          rows: real.rows.map((r, i) => ({ ...r, check_number: i === 0 ? "1042" : null })),
        }))}
      />,
    );
    await ready();
    await user.click(
      within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
        name: "Downtown Dentist Office",
      }),
    );
    const table = await screen.findByRole("table", {
      name: "Transactions for Downtown Dentist Office",
    });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    // The payee is named in the header, so its column is left out.
    expect(headers).not.toContain("Payee");
    expect(headers).not.toContain("Check #");
    expect(within(table).getByText(/Check #1042/)).toBeTruthy();
  });

  it("shows an error with retry that reloads", async () => {
    const user = userEvent.setup();
    const real = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    let calls = 0;
    render(
      <EntityManagementPage
        repos={withQuery(async () => {
          calls += 1;
          if (calls === 1) throw new Error("disk on fire");
          return real;
        })}
      />,
    );
    await ready();
    await user.click(
      within(screen.getByRole("listbox", { name: "Payees" })).getByRole("option", {
        name: "Downtown Dentist Office",
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("disk on fire");
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(`${real.count} transactions`)).toBeTruthy();
    expect(calls).toBe(2);
  });

  it("ignores a stale response after the selection changes", async () => {
    const user = userEvent.setup();
    const resolvers: Array<(value: EntityTransactions) => void> = [];
    const real = await listEntityTransactions(t.repos, { kind: "payee", id: fx.payees.dentist });
    const other: EntityTransactions = {
      ...EMPTY,
      count: 1,
      total_cents: 4_242,
      rows: [{ ...real.rows[0], amount_cents: 4_242, memo: "second" }],
    };
    render(
      <EntityManagementPage
        repos={withQuery(
          () => new Promise<EntityTransactions>((resolve) => resolvers.push(resolve)),
        )}
      />,
    );
    await ready();
    const payees = screen.getByRole("listbox", { name: "Payees" });
    await user.click(within(payees).getByRole("option", { name: "Downtown Dentist Office" }));
    await waitFor(() => expect(resolvers).toHaveLength(1));
    const second = within(payees)
      .getAllByRole("option")
      .find((r) => !within(r).queryByText("Downtown Dentist Office"))!;
    await user.click(second);
    await waitFor(() => expect(resolvers).toHaveLength(2));

    resolvers[1](other);
    expect(await screen.findByText("1 transaction")).toBeTruthy();
    resolvers[0](real);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("1 transaction")).toBeTruthy();
    expect(screen.queryByText(`${real.count} transactions`)).toBeNull();
  });
});
