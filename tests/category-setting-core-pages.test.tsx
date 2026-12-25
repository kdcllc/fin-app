// @vitest-environment jsdom
import React from "react";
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

vi.mock("../src/modules/built-in", () => {
  const fake: AppModule = {
    id: "fake",
    navGroup: { label: "Fake", after: "Data" },
    pages: [],
    install: { name: "Fake", description: "Test module.", hasData: async () => active },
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
  return { BUILT_IN_MODULES: [fake] };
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

  /** The muted second line of a category's list row. */
  async function secondLine(name: string): Promise<string> {
    const row = await screen.findByRole("option", { name });
    return row.querySelector(".entity-row__sub")?.textContent ?? "";
  }

  async function editCategory(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(await screen.findByRole("option", { name }));
    await user.click(await screen.findByRole("button", { name: `Edit ${name}` }));
  }

  it("shows the Shop on the row, saves from the edit dialog and refreshes the row", async () => {
    const user = await openCategories();
    expect(await secondLine("Groceries")).toBe("Top level");
    await editCategory(user, "Groceries");
    await user.click(await screen.findByRole("button", { name: "Pick shop" }));
    await waitFor(async () => expect(await secondLine("Groceries")).toContain("Shop A"));
    // Cancelling the form leaves the saved setting alone.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(chosen.get(groceries)).toBe("Shop A");
    expect(await secondLine("Groceries")).toContain("Shop A");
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
    expect(await secondLine("Groceries")).toBe("Top level");
    await user.click(screen.getByRole("button", { name: "New category" }));
    expect(screen.queryByText(/can be set after/)).toBeNull();
  });

  it("keeps the list usable with one message when labels fail", async () => {
    labelsFail = true;
    await openCategories();
    expect(await screen.findByText("Some category settings couldn't be loaded.")).toBeTruthy();
    // The row is there without a setting text.
    expect(await secondLine("Groceries")).toBe("Top level");
  });

  function rowNames(): string[] {
    return within(screen.getByRole("listbox", { name: "Categories" }))
      .getAllByRole("option")
      .map((r) => r.querySelector(".entity-row__name")?.textContent ?? "");
  }

  it("lists categories by name and offers sorting by name, total and count", async () => {
    const bakery = (await t.repos.categories.insert({ name: "Bakery" })).id;
    chosen.set(bakery, "Shop B");
    chosen.set(groceries, "Shop A");
    await openCategories();
    await waitFor(() => expect(screen.getByText(/Shop B/)).toBeTruthy());
    expect(rowNames()).toEqual(["Bakery", "Groceries"]);
    const sort = screen.getByRole("combobox", { name: "Sort categories by" });
    expect(
      within(sort)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Sort: Name", "Sort: Total", "Sort: Count"]);
  });

  it("searches the setting text", async () => {
    const bakery = (await t.repos.categories.insert({ name: "Bakery" })).id;
    chosen.set(bakery, "Fernlight");
    const user = await openCategories();
    await waitFor(() => expect(screen.getByText(/Fernlight/)).toBeTruthy());
    await user.type(screen.getByRole("searchbox"), "fernl");
    expect(rowNames()).toEqual(["Bakery"]);
  });

  it("keeps the setting when the form is saved, and does not write it again", async () => {
    const user = await openCategories();
    await editCategory(user, "Groceries");
    await user.click(await screen.findByRole("button", { name: "Pick shop" }));
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Food");
    await user.click(screen.getByRole("button", { name: "Save category" }));
    await screen.findByText("Category updated.");
    await waitFor(() => expect(screen.getByText(/Shop A/)).toBeTruthy());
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
    await waitFor(() => expect(screen.getAllByText(/Shop A/).length).toBeGreaterThan(0));
    const row = screen.getByRole("option", { name: "Groceries" });
    expect(within(row).getByText(/Shop A/)).toBeTruthy();
    // The dialog stays open and usable.
    expect(screen.getByRole("button", { name: "Pick shop" })).toBeTruthy();
  });
});
