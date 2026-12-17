// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listCategoryPurposes } from "../src/core";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { BookReadOnlyContext } from "../src/book-access";
import { openTestDb, type TestDb } from "./support/test-db";
import {
  addAccount,
  addBusiness,
  addTxn,
  setRule,
  uncategorizedId,
  YEAR,
} from "./support/entities-fixture";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

type User = ReturnType<typeof userEvent.setup>;

async function open(user: User, readOnly = false) {
  render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <EntityManagementPage repos={t.repos} />
    </BookReadOnlyContext.Provider>,
  );
  await user.click(await screen.findByRole("tab", { name: "Categories" }));
}

const list = () => screen.getByRole("listbox", { name: "Categories" });
const groupToggle = (label: RegExp) => within(list()).getByRole("button", { name: label });

async function seed() {
  const alpha = await addBusiness(t, "Alpha Works");
  const beta = await addBusiness(t, "Beta Works", false);
  const bank = await addAccount(t, "Main Checking", "ASSET");
  const supplies = await addAccount(t, "Shop Supplies", "EXPENSE");
  const gifts = await addAccount(t, "Gifts", "EXPENSE");
  const loose = await addAccount(t, "Misc Stuff", "EXPENSE");
  const child = await addAccount(t, "Paper", "EXPENSE", supplies);
  await setRule(t, supplies, alpha);
  await addTxn(t, `${YEAR}-02-02`, await uncategorizedId(t), bank, 500);
  await addTxn(t, `${YEAR}-02-01`, loose, bank, 1250);
  return { alpha, beta, bank, supplies, gifts, loose, child };
}

describe("Categories grouped by purpose", () => {
  it("orders groups business, Personal, Needs review with counts, and notes inheritance and lines", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await setRule(t, ids.gifts, null);
    await open(user);
    await screen.findByRole("option", { name: /Shop Supplies/ });
    const labels = within(list())
      .getAllByRole("button", { expanded: true })
      .map((b) => b.textContent);
    expect(labels).toEqual(["Alpha Works2", "Beta Works0", "Personal1", "Needs review2"]);
    // A subcategory names its parent; a category without a line says so.
    expect(
      within(screen.getByRole("option", { name: /Paper/ })).getByText(/Shop Supplies/),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("option", { name: /Gifts/ })).getByText(/No tax line/),
    ).toBeTruthy();
    // Uncategorized sits among the unsorted ones.
    expect(screen.getByRole("option", { name: /Uncategorized/ })).toBeTruthy();
  });

  it("collapses a group, and a search opens groups with matches and hides the rest", async () => {
    const user = userEvent.setup();
    await seed();
    await open(user);
    await screen.findByRole("option", { name: /Misc Stuff/ });
    await user.click(groupToggle(/Needs review/));
    expect(screen.queryByRole("option", { name: /Misc Stuff/ })).toBeNull();
    await user.type(screen.getByRole("searchbox", { name: "Search categories" }), "misc");
    expect(await screen.findByRole("option", { name: /Misc Stuff/ })).toBeTruthy();
    expect(within(list()).queryByRole("button", { name: /Alpha Works/ })).toBeNull();
  });

  it("offers Add tax categories in the empty business group", async () => {
    const user = userEvent.setup();
    await addBusiness(t, "Gamma Works");
    await open(user);
    const group = await screen.findByRole("button", { name: /Gamma Works/ });
    expect(group).toBeTruthy();
    expect(within(list()).getByRole("button", { name: "Add tax categories…" })).toBeTruthy();
  });

  it("is one plain list with Name only in the form when no module is active", async () => {
    const user = userEvent.setup();
    await addAccount(t, "Misc Stuff", "EXPENSE");
    await open(user);
    await user.click(screen.getByRole("checkbox", { name: "Show entities without activity" }));
    await screen.findByRole("option", { name: /Misc Stuff/ });
    expect(within(list()).queryAllByRole("button")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "New category" }));
    const dialog = screen.getByRole("dialog", { name: "New category" });
    expect(within(dialog).getByLabelText("Name")).toBeTruthy();
    expect(within(dialog).queryByLabelText("Purpose")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add tax categories…" })).toBeNull();
  });
});

describe("Creating categories", () => {
  it("creates business and personal categories with their rule and line, and selects the new one", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await open(user);
    await user.click(await screen.findByRole("button", { name: "New category" }));
    let dialog = screen.getByRole("dialog", { name: "New category" });
    await user.type(within(dialog).getByLabelText("Name"), "Shop Rent");
    await user.selectOptions(await within(dialog).findByLabelText("Purpose"), "Alpha Works");
    const line = within(dialog).getByLabelText("Tax line");
    const option = within(line)
      .getAllByRole("option")
      .find((o) => /Rent|lease/i.test(o.textContent ?? ""));
    expect(option).toBeTruthy();
    await user.selectOptions(line, (option as HTMLOptionElement).value);
    await user.click(within(dialog).getByRole("button", { name: "Create category" }));
    await screen.findByText("Category created.");
    const rows = await listCategoryPurposes(t.repos);
    const rent = rows.find((r) => r.name === "Shop Rent");
    expect(rent?.purpose).toEqual({ kind: "business", business_id: ids.alpha });
    expect(rent?.tax_line?.line_key).toBe((option as HTMLOptionElement).value);
    await waitFor(() =>
      expect(screen.getByRole("option", { name: /Shop Rent/ }).getAttribute("aria-selected")).toBe(
        "true",
      ),
    );

    await user.click(screen.getByRole("button", { name: "New category" }));
    dialog = screen.getByRole("dialog", { name: "New category" });
    await user.type(within(dialog).getByLabelText("Name"), "Pet Food");
    await user.selectOptions(await within(dialog).findByLabelText("Purpose"), "Personal");
    await user.click(within(dialog).getByRole("button", { name: "Create category" }));
    await waitFor(async () =>
      expect(
        (await listCategoryPurposes(t.repos)).find((r) => r.name === "Pet Food")?.purpose,
      ).toEqual({
        kind: "personal",
      }),
    );
  });

  it("says a business without a tax form has none and offers the settings", async () => {
    const user = userEvent.setup();
    await addBusiness(t, "Beta Works", false);
    await open(user);
    await user.click(await screen.findByRole("button", { name: "New category" }));
    const dialog = screen.getByRole("dialog", { name: "New category" });
    await user.selectOptions(await within(dialog).findByLabelText("Purpose"), "Beta Works");
    expect(within(dialog).getByText(/has no tax form set/)).toBeTruthy();
    expect(within(dialog).queryByLabelText("Tax line")).toBeNull();
  });

  it("warns that None removes a line and that Needs review keeps the parent's business", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await open(user);
    await user.click(await screen.findByRole("option", { name: /Paper/ }));
    await user.click(screen.getByRole("button", { name: "Edit Paper" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit category" });
    await within(dialog).findByLabelText("Purpose");
    expect(within(dialog).getByText(/comes from “Shop Supplies”/)).toBeTruthy();
    await user.selectOptions(within(dialog).getByLabelText("Purpose"), "Personal");
    await user.selectOptions(within(dialog).getByLabelText("Purpose"), "Alpha Works");
    const line = within(dialog).getByLabelText("Tax line");
    await user.selectOptions(
      line,
      (within(line).getAllByRole("option")[1] as HTMLOptionElement).value,
    );
    await user.click(within(dialog).getByRole("button", { name: "Save category" }));
    await screen.findByText("Category updated.");
    // Own line saved; opening again and choosing None warns.
    await user.click(screen.getByRole("button", { name: "Edit Paper" }));
    const again = await screen.findByRole("dialog", { name: "Edit category" });
    await within(again).findByLabelText("Purpose");
    await user.selectOptions(within(again).getByLabelText("Tax line"), "");
    expect(within(again).getByText(/removes its tax line/)).toBeTruthy();
    expect(ids.child).toBeGreaterThan(0);
  });
});

describe("Renaming a category", () => {
  async function taxCode(accountId: number): Promise<string | null> {
    const mapping = (await t.repos.taxLines.listMappings()).find((m) => m.accountId === accountId);
    const lines = await t.repos.taxLines.list({ includeArchived: true });
    return lines.find((l) => l.id === mapping?.taxLineId)?.code ?? null;
  }
  async function mapTo(accountId: number, code: string) {
    const line = (await t.repos.taxLines.list()).find((l) => l.code === code);
    await t.repos.taxLines.setAccountTaxLine(accountId, line?.id ?? null);
  }
  async function rename(user: User, from: string, to: string) {
    await user.click(await screen.findByRole("option", { name: from }));
    await user.click(screen.getByRole("button", { name: `Edit ${from}` }));
    const dialog = await screen.findByRole("dialog", { name: "Edit category" });
    await within(dialog).findByLabelText("Purpose");
    await user.clear(within(dialog).getByLabelText("Name"));
    await user.type(within(dialog).getByLabelText("Name"), to);
    await user.click(within(dialog).getByRole("button", { name: "Save category" }));
    await screen.findByRole("option", { name: to });
  }

  it("keeps the parent and the inherited purpose", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await open(user);
    await rename(user, "Paper", "Printer Paper");
    const row = (await listCategoryPurposes(t.repos)).find((r) => r.account_id === ids.child);
    expect(row).toMatchObject({
      name: "Printer Paper",
      parent_id: ids.supplies,
      inherited: true,
      inherited_from: ids.supplies,
    });
  });

  it.each(["review", "business with a form", "business without a form"])(
    "keeps an imported Schedule C line: %s",
    async (kind) => {
      const user = userEvent.setup();
      const ids = await seed();
      await mapTo(ids.loose, "SCH_C_SUPPLIES");
      if (kind !== "review") {
        await setRule(t, ids.loose, kind === "business with a form" ? ids.alpha : ids.beta);
      }
      await open(user);
      await rename(user, "Misc Stuff", "Odds And Ends");
      expect(await taxCode(ids.loose)).toBe("SCH_C_SUPPLIES");
    },
  );

  it("shows an imported Schedule C line and warns before None removes it", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await mapTo(ids.loose, "SCH_C_SUPPLIES");
    await open(user);
    await user.click(await screen.findByRole("option", { name: "Misc Stuff" }));
    await user.click(screen.getByRole("button", { name: "Edit Misc Stuff" }));
    const line = (await screen.findByLabelText("Tax line")) as HTMLSelectElement;
    expect(line.selectedOptions[0].textContent).toMatch(/^Current: line 22 · /);
    await user.selectOptions(line, "");
    expect(screen.getByText(/removes its tax line/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save category" }));
    await screen.findByText("Category updated.");
    expect(await taxCode(ids.loose)).toBeNull();
  });
});

describe("Bulk purpose", () => {
  it("sets the purpose of ticked categories after a confirmation and undoes it", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await open(user);
    await user.click(await screen.findByRole("checkbox", { name: "Select Gifts" }));
    await user.click(screen.getByRole("checkbox", { name: "Select Misc Stuff" }));
    await user.click(screen.getByRole("button", { name: "Set purpose…" }));
    const dialog = screen.getByRole("dialog", { name: "Set purpose" });
    expect(within(dialog).getByText(/Past years' business reports can change/)).toBeTruthy();
    await user.selectOptions(within(dialog).getByLabelText("Purpose"), "Alpha Works");
    await user.click(within(dialog).getByRole("button", { name: /Set purpose on 2 categories/ }));
    await screen.findByText("Purpose set on 2 categories.");
    const rules = new Map(
      (await t.repos.businessFinance.listCategoryRules()).map((r) => [r.account_id, r.business_id]),
    );
    expect(rules.get(ids.gifts)).toBe(ids.alpha);
    expect(rules.get(ids.loose)).toBe(ids.alpha);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText(/Undone: 2 categories restored/);
    const after = new Map(
      (await t.repos.businessFinance.listCategoryRules()).map((r) => [r.account_id, r.business_id]),
    );
    expect(after.has(ids.gifts)).toBe(false);
    expect(after.has(ids.loose)).toBe(false);
  });
});

describe("Add tax categories", () => {
  it("creates the chosen lines, shows done lines with their category, and lists them in the group", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await open(user);
    await screen.findByRole("option", { name: /Shop Supplies/ });
    await user.click(within(list()).getAllByRole("button", { name: "Add tax categories…" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "Add tax categories" });
    await within(dialog).findByRole("list", { name: "Tax lines" });
    await user.click(within(dialog).getByRole("checkbox", { name: "Select all lines" }));
    const create = within(dialog).getByRole("button", { name: /^Create \d+ categories$/ });
    const count = Number(/\d+/.exec(create.textContent ?? "")?.[0]);
    expect(count).toBeGreaterThan(3);
    await user.click(create);
    await screen.findByText(new RegExp(`Added ${count} tax categories`));
    const rows = await listCategoryPurposes(t.repos);
    const created = rows.filter(
      (r) =>
        r.purpose.kind === "business" && r.purpose.business_id === ids.alpha && r.tax_line !== null,
    );
    expect(created.length).toBeGreaterThanOrEqual(count);
  });
});

describe("Read-only book", () => {
  it("offers no create, ticks or purpose change, but Uncategorized can be opened", async () => {
    const user = userEvent.setup();
    await seed();
    await open(user, true);
    await screen.findByRole("option", { name: /Misc Stuff/ });
    expect(
      (screen.getByRole("button", { name: "New category" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryAllByRole("checkbox", { name: /^Select / })).toHaveLength(0);
    await user.click(screen.getByRole("option", { name: /Uncategorized/ }));
    expect(await screen.findByText(/Uncategorized is a system category/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Edit Uncategorized" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
