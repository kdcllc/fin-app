// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AccountChangesContext } from "../src/account-changes";
import type { Repositories } from "../src/core";
import type { AppModule, CategorySettingProps } from "../src/modules/types";
import { openTestDb, type TestDb } from "./support/test-db";

// A stand-in module with invented behaviour: the core pages must work through the slot only.
const chosen = new Map<number, string>();
let active = true;
let labelsFail = false;
let writes = 0;

function FakeSetting({ repos, accountId, onChanged }: CategorySettingProps) {
  const [type, setType] = React.useState<string | null>(null);
  React.useEffect(() => {
    void repos.ledger.listAccounts().then((all) => {
      setType(all.find((a) => a.id === accountId)?.type ?? null);
    });
  }, [repos, accountId]);
  if (type !== "EXPENSE") return null;
  return (
    <button
      type="button"
      onClick={() => {
        writes += 1;
        chosen.set(accountId, "Shop A");
        onChanged?.();
      }}
    >
      Pick shop
    </button>
  );
}

vi.mock("../src/modules/installed", () => {
  const fake: AppModule = {
    id: "fake",
    navGroup: { label: "Fake", after: "Data" },
    pages: [],
    isActive: async () => active,
    categorySettings: [
      {
        id: "shop",
        label: "Shop",
        component: FakeSetting,
        loadLabels: async () => {
          if (labelsFail) throw new Error("boom");
          return new Map(chosen);
        },
      },
    ],
  };
  return { INSTALLED_MODULES: [fake] };
});

const { AccountDetailsDialog } = await import("../src/pages/accounts/AccountDetailsDialog");
const { EntityManagementPage } = await import("../src/pages/EntityManagementPage");

let t: TestDb;
let groceries: number;
let bank: number;

beforeEach(async () => {
  chosen.clear();
  writes = 0;
  active = true;
  labelsFail = false;
  t = openTestDb();
  groceries = (await t.repos.categories.insert({ name: "Groceries" })).id;
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  bank = (
    await t.repos.ledger.insertAccount({
      name: "Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: root?.id ?? null,
    })
  ).id;
});

afterEach(() => {
  cleanup();
  t.close();
});

function dialog(accountId: number, repos: Repositories = t.repos) {
  return render(
    <AccountDetailsDialog
      repos={repos}
      target={{ mode: "view", accountId }}
      onClose={() => {}}
      onSaved={() => {}}
    />,
  );
}

describe("account details", () => {
  it("shows the setting for an expense category and saves at once", async () => {
    const user = userEvent.setup();
    dialog(groceries);
    await user.click(await screen.findByRole("button", { name: "Pick shop" }));
    expect(chosen.get(groceries)).toBe("Shop A");
  });

  it("shows nothing for another account type", async () => {
    dialog(bank);
    await screen.findByText("Checking");
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("button", { name: "Pick shop" })).toBeNull();
    expect(document.querySelector(".account-details__settings")).toBeNull();
  });

  it("shows nothing when no module is active", async () => {
    active = false;
    dialog(groceries);
    await screen.findByText("Groceries");
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("button", { name: "Pick shop" })).toBeNull();
  });
});

describe("Manage Entities categories", () => {
  async function openCategories() {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await user.click(await screen.findByRole("tab", { name: "Categories" }));
    // The new category has no activity this year, so list entities without activity.
    await user.click(await screen.findByLabelText("Show entities without activity"));
    return user;
  }

  it("has a Shop column, saves from the edit dialog and refreshes the column", async () => {
    const user = await openCategories();
    const table = await screen.findByRole("table", { name: /categor/i }).catch(() => null);
    const scope = table ?? document.body;
    await waitFor(() => expect(within(scope).getByText("Shop")).toBeTruthy());
    await user.click(await screen.findByRole("button", { name: "Edit Groceries" }));
    await user.click(await screen.findByRole("button", { name: "Pick shop" }));
    await waitFor(() => expect(within(scope).getByText("Shop A")).toBeTruthy());
    // Cancelling the form leaves the saved setting alone.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(chosen.get(groceries)).toBe("Shop A");
    expect(within(scope).getByText("Shop A")).toBeTruthy();
  });

  it("says the setting comes after saving in the new-category form", async () => {
    const user = await openCategories();
    await user.click(await screen.findByRole("button", { name: "New category" }));
    expect(await screen.findByText(/Shop can be set after the category is saved/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pick shop" })).toBeNull();
  });

  it("shows no column or note when no module is active", async () => {
    active = false;
    const user = await openCategories();
    await screen.findByText("Groceries");
    expect(screen.queryByRole("columnheader", { name: /Shop/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "New category" }));
    expect(screen.queryByText(/can be set after/)).toBeNull();
  });

  it("keeps the list usable with one message when labels fail", async () => {
    labelsFail = true;
    await openCategories();
    expect(await screen.findByText("Some category settings couldn't be loaded.")).toBeTruthy();
    const row = screen.getByText("Groceries").closest("tr") as HTMLElement;
    expect(screen.getByRole("columnheader", { name: /Shop/ })).toBeTruthy();
    // The Shop cell is there and empty: Name, Parent, Shop, ...
    expect(row.querySelectorAll("td")[2].textContent).toBe("");
  });

  function rowNames(): string[] {
    return screen
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.querySelector("td")?.textContent ?? "");
  }

  it("marks the table for a sticky actions column only while a setting is shown", async () => {
    const user = await openCategories();
    await screen.findByText("Groceries");
    expect(document.querySelector(".entity-table--settings")).not.toBeNull();
    // The stylesheet pins the last column with an opaque background.
    const css = readFileSync("src/styles/pages/entities.css", "utf8");
    expect(css).toMatch(/\.entity-table--settings[^{]*td:last-child[^{]*\{[^}]*position: sticky/);
    expect(css).toMatch(/td:last-child\s*\{[^}]*background: var\(--color-surface\)/);
    await user.click(screen.getByRole("tab", { name: "Payees" }));
    expect(document.querySelectorAll(".entity-table--settings").length).toBe(0);
  });

  it("leaves the table unmarked when no module is active", async () => {
    active = false;
    await openCategories();
    await screen.findByText("Groceries");
    expect(document.querySelector(".entity-table--settings")).toBeNull();
  });

  it("sorts by the Shop column", async () => {
    const bakery = (await t.repos.categories.insert({ name: "Bakery" })).id;
    chosen.set(bakery, "Shop B");
    chosen.set(groceries, "Shop A");
    const user = await openCategories();
    await waitFor(() => expect(screen.getByText("Shop B")).toBeTruthy());
    expect(rowNames()).toEqual(["Bakery", "Groceries"]);
    await user.click(screen.getByRole("button", { name: /Shop/ }));
    expect(rowNames()).toEqual(["Groceries", "Bakery"]);
  });

  it("searches the setting text", async () => {
    const bakery = (await t.repos.categories.insert({ name: "Bakery" })).id;
    chosen.set(bakery, "Fernlight");
    const user = await openCategories();
    await waitFor(() => expect(screen.getByText("Fernlight")).toBeTruthy());
    await user.type(screen.getByRole("searchbox"), "fernl");
    expect(rowNames()).toEqual(["Bakery"]);
  });

  it("keeps the setting when the form is saved, and does not write it again", async () => {
    const user = await openCategories();
    await user.click(await screen.findByRole("button", { name: "Edit Groceries" }));
    await user.click(await screen.findByRole("button", { name: "Pick shop" }));
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Food");
    await user.click(screen.getByRole("button", { name: "Save category" }));
    await screen.findByText("Category updated.");
    await waitFor(() => expect(screen.getByText("Shop A")).toBeTruthy());
    expect(chosen.get(groceries)).toBe("Shop A");
    expect(writes).toBe(1);
  });

  it("refreshes an open list when the setting is changed in account details", async () => {
    function Shell() {
      const [version, setVersion] = React.useState(0);
      const value = React.useMemo(
        () => ({ version, notify: () => setVersion((n) => n + 1) }),
        [version],
      );
      return (
        <AccountChangesContext.Provider value={value}>
          <EntityManagementPage repos={t.repos} />
          <AccountDetailsDialog
            repos={t.repos}
            target={{ mode: "view", accountId: groceries }}
            onClose={() => {}}
            onSaved={() => {}}
          />
        </AccountChangesContext.Provider>
      );
    }
    const user = userEvent.setup();
    render(<Shell />);
    await user.click(await screen.findByRole("tab", { name: "Categories" }));
    await user.click(await screen.findByLabelText("Show entities without activity"));
    await user.click(await screen.findByRole("button", { name: "Pick shop" }));
    await waitFor(() => expect(screen.getAllByText("Shop A").length).toBeGreaterThan(0));
    const row = screen.getByRole("row", { name: /Groceries/ });
    expect(within(row).getByText("Shop A")).toBeTruthy();
    // The dialog stays open and usable.
    expect(screen.getByRole("button", { name: "Pick shop" })).toBeTruthy();
  });
});
