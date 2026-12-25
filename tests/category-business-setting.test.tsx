// @vitest-environment jsdom
/** The Business module's per-category slot component and its labels. Invented data. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  listCategoryBusiness,
  setCategoryBusiness,
  type Repositories,
} from "../src/core";
import { ModuleSlot } from "../src/modules/ModuleSlot";
import { businessModule } from "../src/modules/business";
import { categorySettings } from "../src/modules/registry";
import { CategoryBusinessSetting } from "../src/modules/business/pages/CategoryBusinessSetting";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let repos: Repositories;
let alpha: number;
const ids: Record<string, number> = {};

async function addExpense(name: string, parent: number | null) {
  const root = (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = 'root_expense'")
  )[0].id;
  ids[name] = (
    await repos.ledger.insertAccount({
      name,
      type: "EXPENSE",
      subtype: null,
      parent_id: parent ?? root,
    })
  ).id;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  alpha = (await createBusiness(repos, { name: "Alpha" })).id;
  await createBusiness(repos, { name: "Beta" });
  await addExpense("Office", null);
  await addExpense("Paper", ids["Office"]);
});
afterEach(() => {
  cleanup();
  t.close();
});

describe("Business module slot", () => {
  it("registers one category setting labelled Business use", () => {
    const slots = categorySettings([businessModule]);
    expect(slots.map((s) => [s.id, s.label])).toEqual([["business-use", "Business use"]]);
  });

  it("loadLabels covers every row of the category list", async () => {
    await setCategoryBusiness(repos, [{ account_id: ids["Office"], choice: alpha }]);
    const rows = await listCategoryBusiness(repos);
    const labels = await categorySettings([businessModule])[0].loadLabels(repos);
    expect([...labels.keys()].sort()).toEqual(rows.map((r) => r.account_id).sort());
    expect(labels.get(ids["Office"])).toBe("Always Alpha");
    expect(labels.get(ids["Paper"])).toBe("Automatic: follows Office (Always Alpha)");
  });
});

describe("ModuleSlot for category settings", () => {
  it("names the owner module when the setting fails to render", () => {
    const slot = categorySettings([businessModule])[0];
    const Boom = () => {
      throw new Error("boom");
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ModuleSlot modules={[businessModule]} slot={slot}>
        <Boom />
      </ModuleSlot>,
    );
    quiet.mockRestore();
    expect(screen.getByRole("alert").textContent).toContain("The business module failed");
  });
});

describe("CategoryBusinessSetting", () => {
  it("saves at once, explains what it follows, and calls onChanged", async () => {
    const onChanged = vi.fn();
    const user = userEvent.setup();
    await setCategoryBusiness(repos, [{ account_id: ids["Office"], choice: "never" }]);
    render(
      <CategoryBusinessSetting repos={repos} accountId={ids["Paper"]} onChanged={onChanged} />,
    );
    const select = (await screen.findByLabelText(/Business use of Paper/)) as HTMLSelectElement;
    expect(screen.getByText("Automatic: follows Office (Never business)")).toBeTruthy();
    await user.selectOptions(select, "Always Alpha");
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    const row = (await listCategoryBusiness(repos)).find((r) => r.account_id === ids["Paper"]);
    expect(row?.choice).toBe(alpha);
    expect(document.activeElement).toBe(select);
    expect(within(select).getAllByRole("option").length).toBe(4);
  });

  it("shows no hint when the setting is not inherited", async () => {
    await setCategoryBusiness(repos, [{ account_id: ids["Office"], choice: "never" }]);
    render(<CategoryBusinessSetting repos={repos} accountId={ids["Office"]} />);
    await screen.findByLabelText(/Business use of Office/);
    expect(screen.queryByText("Never business", { selector: "p, span, div" })).toBeNull();
    expect(screen.queryByText(/follows/)).toBeNull();
  });

  it("renders nothing for an account that is not a settable expense category", async () => {
    const asset = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = 'root_asset'")
    )[0].id;
    const uncategorized = (
      await t.db.select<{ id: number }>(
        "SELECT id FROM accounts WHERE system_role = 'uncategorized'",
      )
    )[0].id;
    const view = render(<CategoryBusinessSetting repos={repos} accountId={asset} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(view.container.innerHTML).toBe("");
    view.rerender(<CategoryBusinessSetting repos={repos} accountId={uncategorized} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(view.container.innerHTML).toBe("");
  });

  it("shows an error and keeps the old value when saving fails", async () => {
    const user = userEvent.setup();
    render(<CategoryBusinessSetting repos={repos} accountId={ids["Office"]} />);
    const select = (await screen.findByLabelText(/Business use of Office/)) as HTMLSelectElement;
    vi.spyOn(repos.businessFinance, "setCategoryRules").mockRejectedValueOnce(new Error("locked"));
    await user.selectOptions(select, "Never business");
    expect(await screen.findByText("locked")).toBeTruthy();
    expect(select.value).toBe("auto");
  });
});
