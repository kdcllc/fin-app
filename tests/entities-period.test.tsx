// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Repositories } from "../src/core";
import { formatCents } from "../src/ui-format";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;

beforeEach(async () => {
  // Only Date is faked so timers, promises and user-event keep working.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 12) });
  t = openTestDb();
  const checking = (await t.repos.accounts.insert({ name: "Checking", kind: "checking" })).id;
  const acme = (await t.repos.payees.insert({ name: "Acme" })).id;
  const oldCo = (await t.repos.payees.insert({ name: "Old Co" })).id;
  await t.repos.payees.insert({ name: "Idle Inc" });
  const food = (await t.repos.categories.insert({ name: "Food" })).id;
  const fun = (await t.repos.categories.insert({ name: "Fun" })).id;
  await t.repos.categories.insert({ name: "Unused" });
  const pay = (payee: number, date: string, cents: number, category: number) =>
    t.repos.payments.insert({
      payee_id: payee,
      account_id: checking,
      category_id: category,
      date,
      amount_cents: cents,
      source: "manual",
    });
  await pay(acme, "2026-01-10", 1000, food);
  await pay(acme, "2026-03-05", 2050, food);
  await pay(acme, "2025-06-01", 700, fun);
  await pay(oldCo, "2025-02-02", 1234, fun);
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

const radio = (name: string) => screen.getByRole("radio", { name });

function payeeRow(name: string): HTMLElement | null {
  const list = screen.queryByRole("listbox", { name: "Payees" });
  return list ? within(list).queryByRole("option", { name }) : null;
}

async function loaded() {
  await screen.findByRole("heading", { level: 2, name: /^Payees · / });
  await waitFor(() => expect(screen.queryByText("Loading activity…")).toBeNull());
  await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
}

/** "count|total" of a list row, from its figures (for example "2|$30.50"). */
function countsOf(row: HTMLElement): string {
  const count = row.querySelector(".entity-row__count")?.textContent ?? "";
  const total = row.querySelector(".entity-row__total")?.textContent ?? "";
  return `${parseInt(count, 10)}|${total}`;
}

describe("Manage Entities period scope", () => {
  it("opens on the current year and switches to another year, a custom range and all time", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();

    expect(screen.getByRole("heading", { level: 2, name: "Payees · 2026" })).toBeTruthy();
    expect(radio("This year").getAttribute("aria-checked")).toBe("true");
    expect(payeeRow("Acme")).not.toBeNull();
    expect(countsOf(payeeRow("Acme")!)).toContain(`2|${formatCents(3050)}`);
    expect(payeeRow("Old Co")).toBeNull();
    expect(payeeRow("Idle Inc")).toBeNull();
    expect(screen.getByText("1 of 1")).toBeTruthy();

    // Another year with data.
    await user.click(radio("Year"));
    await user.selectOptions(screen.getByRole("combobox", { name: "Year" }), "2025");
    await screen.findByRole("heading", { level: 2, name: "Payees · 2025" });
    await waitFor(() => expect(payeeRow("Old Co")).not.toBeNull());
    expect(countsOf(payeeRow("Acme")!)).toContain(`1|${formatCents(700)}`);
    expect(countsOf(payeeRow("Old Co")!)).toContain(`1|${formatCents(1234)}`);

    // Custom range covering only March 2026.
    await user.click(radio("Custom range"));
    const from = screen.getByLabelText("From date");
    const to = screen.getByLabelText("To date");
    await user.clear(from);
    await user.type(from, "2026-03-01");
    await user.clear(to);
    await user.type(to, "2026-03-31");
    await screen.findByRole("heading", { level: 2, name: "Payees · Mar 1 – Mar 31, 2026" });
    await waitFor(() => expect(payeeRow("Old Co")).toBeNull());
    expect(countsOf(payeeRow("Acme")!)).toContain(`1|${formatCents(2050)}`);

    // All time.
    await user.click(radio("All time"));
    await screen.findByRole("heading", { level: 2, name: "Payees · All time" });
    await waitFor(() => expect(payeeRow("Old Co")).not.toBeNull());
    expect(countsOf(payeeRow("Acme")!)).toContain(`3|${formatCents(3750)}`);
    expect(payeeRow("Idle Inc")).toBeNull();
  });

  it("scopes categories too and leaves the accounts list unfiltered", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    await user.click(screen.getByRole("tab", { name: "Categories" }));
    const cats = screen.getByRole("listbox", { name: "Categories" });
    expect(within(cats).getByRole("option", { name: "Food" })).toBeTruthy();
    expect(within(cats).queryByRole("option", { name: "Fun" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    expect(
      within(screen.getByRole("listbox", { name: "Accounts" })).getByRole("option", {
        name: "Checking",
      }),
    ).toBeTruthy();
  });

  it("starts at This year on every mount", async () => {
    const user = userEvent.setup();
    const first = render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    await user.click(radio("All time"));
    await screen.findByRole("heading", { level: 2, name: "Payees · All time" });
    first.unmount();
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    expect(screen.getByRole("heading", { level: 2, name: "Payees · 2026" })).toBeTruthy();
    expect(radio("This year").getAttribute("aria-checked")).toBe("true");
  });

  it("moves the selection with the arrow keys", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    radio("This year").focus();
    await user.keyboard("{ArrowRight}");
    expect(radio("Year").getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radio("Year"));
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(radio("All time").getAttribute("aria-checked")).toBe("true");
  });

  it("reveals entities without activity, still editable and archivable", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    const toggle = screen.getByRole("checkbox", { name: "Show entities without activity" });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await user.click(toggle);

    const idle = payeeRow("Idle Inc")!;
    expect(idle).not.toBeNull();
    expect(within(idle).getByText("No activity")).toBeTruthy();
    expect(payeeRow("Old Co")).not.toBeNull();
    // Edit, Archive and Delete are in the details header once the row is selected.
    await user.click(idle);
    expect(screen.getByRole("button", { name: "Edit Idle Inc" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeTruthy();

    await user.click(screen.getByRole("menuitem", { name: "Archive" }));
    expect(await screen.findByText("Payee archived.")).toBeTruthy();
    // An archived payee leaves the list; the archived view lists only archived payees.
    await waitFor(() => expect(payeeRow("Idle Inc")).toBeNull());
    await user.click(screen.getByRole("checkbox", { name: "Only archived payees (1)" }));
    await waitFor(() => expect(within(payeeRow("Idle Inc")!).getByText(/Archived/)).toBeTruthy());
    const names = within(screen.getByRole("listbox", { name: "Payees" }))
      .getAllByRole("option")
      .map((r) => r.querySelector(".entity-row__name")?.textContent);
    expect(names).toEqual(["Idle Inc"]);
  });

  it("searches every active payee, not only those with activity in the period", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    // Without a search, Old Co (no 2026 activity) is not listed.
    expect(payeeRow("Old Co")).toBeNull();
    await user.type(screen.getByRole("searchbox", { name: "Search payees" }), "old");
    // A search still finds it, so a payee to merge or delete is never hidden by the period.
    await waitFor(() => expect(payeeRow("Old Co")).not.toBeNull());
    // Counted against every active payee while searching: Acme, Old Co, Idle Inc.
    expect(screen.getByText("1 of 3")).toBeTruthy();
    await user.clear(screen.getByRole("searchbox", { name: "Search payees" }));
    await user.click(radio("All time"));
    await waitFor(() => expect(payeeRow("Old Co")).not.toBeNull());
    await user.type(screen.getByRole("searchbox", { name: "Search payees" }), "old");
    expect(screen.getByText("1 of 3")).toBeTruthy();
  });

  it("shows an inline error for an invalid range and issues no activity query", async () => {
    const user = userEvent.setup();
    const summarize = vi.spyOn(t.repos.entityActivity, "summarize");
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    await user.click(radio("Custom range"));
    const from = screen.getByLabelText("From date");
    await user.clear(from);
    await user.type(from, "2026-12-31"); // equals the default to date: still a valid range
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { level: 2, name: "Payees · Dec 31 – Dec 31, 2026" }),
      ).toBeTruthy(),
    );
    const calls = summarize.mock.calls.length;

    const to = screen.getByLabelText("To date");
    await user.clear(to);
    await user.type(to, "2026-01-01"); // now from > to

    expect((await screen.findByRole("alert")).textContent).toBe(
      "From date must not be after the to date.",
    );
    expect(summarize.mock.calls.length).toBe(calls);
    // The list keeps showing the last queryable period.
    expect(
      screen.getByRole("heading", { level: 2, name: "Payees · Dec 31 – Dec 31, 2026" }),
    ).toBeTruthy();
  });

  it("scopes the transactions pane to the period bounds", async () => {
    const user = userEvent.setup();
    const query = vi.spyOn(t.repos.entityTransactions, "query");
    render(<EntityManagementPage repos={t.repos} />);
    await loaded();
    await user.click(payeeRow("Acme")!);
    const pane = await screen.findByRole("complementary", { name: "Acme transactions" });
    await within(pane).findByText("2 transactions");
    expect(within(pane).getByText("2026")).toBeTruthy();
    expect(query.mock.calls.at(-1)![1]).toMatchObject({ from: "2026-01-01", to: "2026-12-31" });

    await user.click(radio("All time"));
    await within(pane).findByText("3 transactions");
    expect(within(pane).getByText("All time")).toBeTruthy();
    const last = query.mock.calls.at(-1)![1];
    expect(last.from ?? null).toBeNull();
    expect(last.to ?? null).toBeNull();
  });

  it("offers Show all time when the period has no activity", async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await screen.findByText("No payees with transactions in 2027.");
    await user.click(screen.getByRole("button", { name: "Show all time" }));
    await screen.findByRole("heading", { level: 2, name: "Payees · All time" });
    expect(radio("All time").getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(payeeRow("Acme")).not.toBeNull());
  });

  it("includes the current year in the Year select when it has no data", async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 12));
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await screen.findByText("No payees with transactions in 2027.");
    await user.click(radio("Year"));
    const options = within(screen.getByRole("combobox", { name: "Year" }))
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual(["2027", "2026", "2025"]);
  });

  it("ignores a stale activity response from an earlier period", async () => {
    const user = userEvent.setup();
    const real = t.repos.entityActivity.summarize.bind(t.repos.entityActivity);
    let releaseYear!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseYear = resolve;
    });
    const repos = {
      ...t.repos,
      entityActivity: {
        ...t.repos.entityActivity,
        years: t.repos.entityActivity.years.bind(t.repos.entityActivity),
        async summarize(bounds: { from: string | null; to: string | null }) {
          if (bounds.from === "2026-01-01") await gate; // This year resolves last
          return real(bounds);
        },
      },
    } as unknown as Repositories;
    render(<EntityManagementPage repos={repos} />);
    await screen.findByRole("heading", { level: 2, name: "Payees · 2026" });
    await user.click(radio("All time"));
    await screen.findByRole("heading", { level: 2, name: "Payees · All time" });
    await waitFor(() => expect(payeeRow("Old Co")).not.toBeNull());
    await act(async () => {
      releaseYear();
      await gate;
    });
    expect(payeeRow("Old Co")).not.toBeNull(); // not replaced by the 2026-only list
  });

  it("shows an error alert when the activity query fails", async () => {
    const repos = {
      ...t.repos,
      entityActivity: {
        years: async () => [],
        summarize: async () => {
          throw new Error("activity unavailable");
        },
      },
    } as unknown as Repositories;
    render(<EntityManagementPage repos={repos} />);
    expect(
      (await screen.findByText("activity unavailable")).closest('[role="alert"]'),
    ).toBeTruthy();
  });

  const busyOf = () =>
    screen
      .getByRole("listbox", { name: "Payees" })
      .closest("[aria-busy]")
      ?.getAttribute("aria-busy") ?? null;

  it("shows a loading state, not the previous period's rows, while the next period loads (UXP-B45)", async () => {
    const user = userEvent.setup();
    const real = t.repos.entityActivity.summarize.bind(t.repos.entityActivity);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const repos = {
      ...t.repos,
      entityActivity: {
        ...t.repos.entityActivity,
        years: t.repos.entityActivity.years.bind(t.repos.entityActivity),
        async summarize(bounds: { from: string | null; to: string | null }) {
          if (bounds.from === null) await gate; // All time is held back
          return real(bounds);
        },
      },
    } as unknown as Repositories;
    render(<EntityManagementPage repos={repos} />);
    await loaded();
    expect(payeeRow("Acme")).not.toBeNull();
    await user.click(radio("All time"));
    await screen.findByRole("heading", { level: 2, name: "Payees · All time" });
    // The new heading never sits over the old period's rows.
    expect(payeeRow("Acme")).toBeNull();
    expect(screen.queryByRole("listbox", { name: "Payees" })).toBeNull();
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
    await act(async () => {
      release();
      await gate;
    });
    await waitFor(() => expect(payeeRow("Old Co")).not.toBeNull());
    expect(busyOf()).toBeNull();
  });
});
