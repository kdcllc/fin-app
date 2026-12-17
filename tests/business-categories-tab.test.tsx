// @vitest-environment jsdom
/** Categories tab of Business settings on a hand-made book. All names are invented. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  listCategoryBusiness,
  setCategoryBusiness,
  type Repositories,
} from "../src/core";
import { BookReadOnlyContext } from "../src/book-access";
import { CategoriesTab } from "../src/pages/business/settings/CategoriesTab";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/invoice-files", () => ({ readLogoPng: vi.fn() }));

let t: TestDb;
let repos: Repositories;
let alpha: number;
let beta: number;
const ids: Record<string, number> = {};

async function addExpense(name: string, parent: number | null, archived = false) {
  const root = (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = 'root_expense'")
  )[0].id;
  const acct = await repos.ledger.insertAccount({
    name,
    type: "EXPENSE",
    subtype: null,
    parent_id: parent ?? root,
  });
  if (archived) await t.db.execute("UPDATE accounts SET archived = 1 WHERE id = ?", [acct.id]);
  ids[name] = acct.id;
  return acct.id;
}

const choiceOf = async (name: string) =>
  (await listCategoryBusiness(repos)).find((r) => r.account_id === ids[name])?.choice;
const settingOf = (path: string) =>
  screen.getByRole("combobox", { name: `Business setting for ${path}` }) as HTMLSelectElement;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  alpha = (await createBusiness(repos, { name: "Alpha" })).id;
  beta = (await createBusiness(repos, { name: "Beta" })).id;
  const supplies = await addExpense("Office Supplies", null);
  await addExpense("Paper", supplies);
  await addExpense("Groceries", null);
  await addExpense("Business Travel", null);
  await addExpense("Old Stuff", null, true);
});
afterEach(() => {
  cleanup();
  t.close();
});

const renderTab = (readOnly = false) =>
  render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <form>
        <CategoriesTab repos={repos} />
      </form>
    </BookReadOnlyContext.Provider>,
  );

describe("Categories tab list", () => {
  it("says it covers the whole book and that past years change", async () => {
    renderTab();
    expect(await screen.findByText(/cover the whole book/)).toBeTruthy();
    expect(screen.getByText(/also changes past years/)).toBeTruthy();
  });

  it("shows the words for every setting, including a parent it follows", async () => {
    await setCategoryBusiness(repos, [
      { account_id: ids["Office Supplies"], choice: alpha },
      { account_id: ids["Groceries"], choice: "never" },
    ]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    const row = (path: string) => settingOf(path).closest("tr") as HTMLElement;
    expect(
      within(row("Expenses:Office Supplies")).getAllByText("Always Alpha").length,
    ).toBeGreaterThan(0);
    expect(within(row("Expenses:Groceries")).getAllByText("Never business").length).toBeGreaterThan(
      0,
    );
    expect(
      within(row("Expenses:Office Supplies:Paper")).getByText(
        "Automatic: follows Office Supplies (Always Alpha)",
      ),
    ).toBeTruthy();
    expect(
      within(row("Expenses:Business Travel")).getAllByText("Automatic").length,
    ).toBeGreaterThan(0);
  });

  it("names a parent set to Never business", async () => {
    await setCategoryBusiness(repos, [{ account_id: ids["Office Supplies"], choice: "never" }]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    expect(screen.getByText("Automatic: follows Office Supplies (Never business)")).toBeTruthy();
  });

  it("keeps an archived business option on its own category and offers no other archived one", async () => {
    const gamma = (await createBusiness(repos, { name: "Gamma" })).id;
    const delta = (await createBusiness(repos, { name: "Delta" })).id;
    await setCategoryBusiness(repos, [{ account_id: ids["Groceries"], choice: gamma }]);
    await t.db.execute("UPDATE businesses SET archived = 1 WHERE id IN (?, ?)", [gamma, delta]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    const own = settingOf("Expenses:Groceries");
    expect(within(own).getByRole("option", { name: "Always Gamma (archived)" })).toBeTruthy();
    expect(own.value).toBe(`b:${gamma}`);
    const other = settingOf("Expenses:Office Supplies");
    expect(within(other).queryByRole("option", { name: /Gamma|Delta/ })).toBeNull();
  });

  it("hides closed categories until Show closed", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    expect(screen.queryByText(/Old Stuff/)).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Show closed" }));
    expect(screen.getByText(/Old Stuff/)).toBeTruthy();
  });

  it("searches the path and filters by setting", async () => {
    const user = userEvent.setup();
    await setCategoryBusiness(repos, [
      { account_id: ids["Groceries"], choice: "never" },
      { account_id: ids["Paper"], choice: alpha },
    ]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.type(screen.getByRole("searchbox", { name: "Search categories" }), "supplies:pap");
    expect(screen.queryByText("Groceries")).toBeNull();
    // While searching, the full path is shown so same-named children can be told apart.
    expect(screen.getByText("Expenses:Office Supplies:Paper")).toBeTruthy();
    await user.clear(screen.getByRole("searchbox", { name: "Search categories" }));
    await user.selectOptions(screen.getByLabelText("Show"), "Never business");
    expect(screen.getByText("Groceries")).toBeTruthy();
    expect(screen.queryByText("Paper")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Show"), "Always business");
    expect(screen.getByText("Paper")).toBeTruthy();
    expect(screen.queryByText("Groceries")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Show"), "Suggested");
    expect(screen.getAllByText(/Business Travel/).length).toBeGreaterThan(0);
    expect(screen.queryByText("Paper")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Show"), "Automatic");
    expect(screen.getByText("Office Supplies")).toBeTruthy();
    expect(screen.queryByText("Groceries")).toBeNull();
  });

  it("Enter in the search field does not submit the surrounding form", async () => {
    const submit = vi.fn((e: Event) => e.preventDefault());
    renderTab();
    const form = (await screen.findByRole("table", { name: "Expense categories" })).closest(
      "form",
    ) as HTMLFormElement;
    form.addEventListener("submit", submit);
    await userEvent.type(
      screen.getByRole("searchbox", { name: "Search categories" }),
      "pap{Enter}",
    );
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("Categories tab changes", () => {
  it("saves a row at once and Undo restores its own setting", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.selectOptions(settingOf("Expenses:Groceries"), "Always Beta");
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe(beta));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("auto"));
    expect(settingOf("Expenses:Groceries").value).toBe("auto");
  });

  it("a failed save keeps the old value and shows an error", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    vi.spyOn(repos.businessFinance, "setCategoryRules").mockRejectedValueOnce(
      new Error("disk full"),
    );
    await user.selectOptions(settingOf("Expenses:Groceries"), "Never business");
    expect(await screen.findByText(/The change was not saved\. disk full/)).toBeTruthy();
    expect(settingOf("Expenses:Groceries").value).toBe("auto");
    expect(await choiceOf("Groceries")).toBe("auto");
  });

  it("changes all selected rows together, and Undo restores each previous setting", async () => {
    const user = userEvent.setup();
    await setCategoryBusiness(repos, [{ account_id: ids["Groceries"], choice: beta }]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Groceries" }));
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Office Supplies" }));
    await user.selectOptions(screen.getByLabelText("Set selected to…"), "Never business");
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("never"));
    expect(await choiceOf("Office Supplies")).toBe("never");
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe(beta));
    expect(await choiceOf("Office Supplies")).toBe("auto");
  });

  it("Select all shown respects the search, and hidden selected rows are never changed", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Groceries" }));
    await user.type(screen.getByRole("searchbox", { name: "Search categories" }), "office");
    await user.click(screen.getByRole("checkbox", { name: "Select all shown" }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Set selected to…"), "Never business");
    await waitFor(async () => expect(await choiceOf("Office Supplies")).toBe("never"));
    expect(await choiceOf("Paper")).toBe("never");
    expect(await choiceOf("Groceries")).toBe("auto");
  });

  it("moves focus to the next row's control when the changed row leaves the filter", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.selectOptions(screen.getByLabelText("Show"), "Automatic");
    // Order: Business Travel, Groceries, Office Supplies, Paper.
    await user.selectOptions(settingOf("Expenses:Groceries"), "Never business");
    await waitFor(() => expect(screen.queryByRole("combobox", { name: /Groceries/ })).toBeNull());
    expect(document.activeElement).toBe(settingOf("Expenses:Office Supplies"));
    await user.selectOptions(settingOf("Expenses:Office Supplies:Paper"), "Never business");
    await waitFor(() => expect(screen.queryByRole("combobox", { name: /:Paper/ })).toBeNull());
    // Paper was last: focus falls to the heading once no row follows.
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Expense categories" }),
    );
  });

  it("keeps focus on the control when the row stays", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.selectOptions(settingOf("Expenses:Groceries"), "Never business");
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("never"));
    expect(document.activeElement).toBe(settingOf("Expenses:Groceries"));
  });

  it("disables the controls with the reason on a read-only book", async () => {
    renderTab(true);
    await screen.findByRole("table", { name: "Expense categories" });
    const select = settingOf("Expenses:Groceries");
    expect(select.disabled).toBe(true);
    expect(select.title).toBe("This book is read-only.");
    expect((screen.getByLabelText("Set selected to…") as HTMLSelectElement).disabled).toBe(true);
  });
});

describe("Categories tab suggestions", () => {
  it("writes nothing until accepted; with two businesses the user picks which", async () => {
    const user = userEvent.setup();
    renderTab();
    const panel = await screen.findByRole("region", { name: "Suggested categories" });
    expect(within(panel).getByText("Expenses:Business Travel")).toBeTruthy();
    expect(await choiceOf("Business Travel")).toBe("auto");
    const accept = within(panel).getByRole("button", {
      name: "Mark as business",
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    await user.selectOptions(within(panel).getByLabelText("Which business?"), "Beta");
    await user.click(accept);
    await waitFor(async () => expect(await choiceOf("Business Travel")).toBe(beta));
    expect(screen.queryByRole("region", { name: "Suggested categories" })).toBeNull();
  });

  it("a suggestion can be unticked, and Not now hides the panel", async () => {
    const user = userEvent.setup();
    renderTab();
    const panel = await screen.findByRole("region", { name: "Suggested categories" });
    await user.click(within(panel).getByRole("checkbox", { name: "Expenses:Business Travel" }));
    expect(
      (within(panel).getByRole("button", { name: "Mark as business" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await user.click(within(panel).getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("region", { name: "Suggested categories" })).toBeNull();
    expect(await choiceOf("Business Travel")).toBe("auto");
  });

  it("uses the only business without asking", async () => {
    await t.db.execute("UPDATE businesses SET archived = 1 WHERE id = ?", [beta]);
    const user = userEvent.setup();
    renderTab();
    const panel = await screen.findByRole("region", { name: "Suggested categories" });
    expect(within(panel).queryByLabelText("Which business?")).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Mark as business" }));
    await waitFor(async () => expect(await choiceOf("Business Travel")).toBe(alpha));
  });
});

describe("Categories tab details", () => {
  const heading = () => screen.getByRole("heading", { name: "Expense categories" });

  it("says changes are saved at once", async () => {
    renderTab();
    expect(await screen.findByText(/Changes here are saved at once\./)).toBeTruthy();
  });

  it("puts focus back on the row's control after Undo of a row change", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.selectOptions(settingOf("Expenses:Groceries"), "Never business");
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("auto"));
    await waitFor(() => expect(document.activeElement).toBe(settingOf("Expenses:Groceries")));
  });

  it("says so when a bulk change would change nothing, and focuses the heading", async () => {
    const user = userEvent.setup();
    await setCategoryBusiness(repos, [{ account_id: ids["Groceries"], choice: "never" }]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Groceries" }));
    await user.selectOptions(screen.getByLabelText("Set selected to…"), "Never business");
    expect(await screen.findByText("These categories already have that setting.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("keeps the Undo of an earlier change when a later change would change nothing", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.selectOptions(settingOf("Expenses:Groceries"), "Never business");
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("never"));
    await screen.findByRole("button", { name: "Undo" });
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Groceries" }));
    await user.selectOptions(screen.getByLabelText("Set selected to…"), "Never business");
    expect(await screen.findByText(/Undo reverts your earlier change/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("auto"));
  });

  it("limits the width of the bulk setting Select", async () => {
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    expect(screen.getByLabelText("Set selected to…").className).toContain(
      "business-categories__setting",
    );
  });

  it("shows the inherited explanation under the Select, only when inherited", async () => {
    await setCategoryBusiness(repos, [{ account_id: ids["Office Supplies"], choice: alpha }]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    expect(screen.queryByRole("columnheader", { name: "Result" })).toBeNull();
    const paper = settingOf("Expenses:Office Supplies:Paper");
    const hint = document.getElementById(paper.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe("Automatic: follows Office Supplies (Always Alpha)");
    expect(settingOf("Expenses:Groceries").getAttribute("aria-describedby")).toBeNull();
  });

  it("moves focus to the heading after a bulk change", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Groceries" }));
    await user.selectOptions(screen.getByLabelText("Set selected to…"), "Never business");
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("never"));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("moves focus to the heading after Mark as business and after Not now", async () => {
    const user = userEvent.setup();
    renderTab();
    const panel = await screen.findByRole("region", { name: "Suggested categories" });
    await user.selectOptions(within(panel).getByLabelText("Which business?"), "Beta");
    await user.click(within(panel).getByRole("button", { name: "Mark as business" }));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    cleanup();
    await setCategoryBusiness(repos, [{ account_id: ids["Business Travel"], choice: "auto" }]);
    renderTab();
    const again = await screen.findByRole("region", { name: "Suggested categories" });
    await user.click(within(again).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("disables the controls while a save runs and puts focus back afterwards", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = repos.businessFinance.setCategoryRules.bind(repos.businessFinance);
    vi.spyOn(repos.businessFinance, "setCategoryRules").mockImplementationOnce(async (c) => {
      await gate;
      return real(c);
    });
    await user.selectOptions(settingOf("Expenses:Groceries"), "Never business");
    expect(settingOf("Expenses:Groceries").disabled).toBe(true);
    expect(settingOf("Expenses:Office Supplies").disabled).toBe(true);
    release();
    await waitFor(() => expect(settingOf("Expenses:Groceries").disabled).toBe(false));
    expect(document.activeElement).toBe(settingOf("Expenses:Groceries"));
  });

  it("reports a save as saved, with Undo, when only the reload fails", async () => {
    const user = userEvent.setup();
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    vi.spyOn(repos.businessFinance, "listCategoryRules").mockRejectedValueOnce(new Error("slow"));
    await user.selectOptions(settingOf("Expenses:Groceries"), "Never business");
    expect(
      await screen.findByText(/The change was saved, but the list could not be refreshed/),
    ).toBeTruthy();
    expect(screen.queryByText(/was not saved/)).toBeNull();
    expect(await choiceOf("Groceries")).toBe("never");
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(async () => expect(await choiceOf("Groceries")).toBe("auto"));
  });

  it("names the parent a category follows after it is set to Automatic", async () => {
    const user = userEvent.setup();
    await setCategoryBusiness(repos, [
      { account_id: ids["Office Supplies"], choice: alpha },
      { account_id: ids["Paper"], choice: "never" },
    ]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.selectOptions(settingOf("Expenses:Office Supplies:Paper"), "Automatic");
    expect(
      await screen.findByText("Set Paper to Automatic: follows Office Supplies (Always Alpha)."),
    ).toBeTruthy();
  });

  it("marks closed categories in the suggestions", async () => {
    await addExpense("Old Business Costs", null, true);
    renderTab();
    const panel = await screen.findByRole("region", { name: "Suggested categories" });
    expect(within(panel).getByText("Expenses:Old Business Costs (closed)")).toBeTruthy();
  });

  it("counts only the rows that really changed", async () => {
    const user = userEvent.setup();
    await setCategoryBusiness(repos, [{ account_id: ids["Groceries"], choice: "never" }]);
    renderTab();
    await screen.findByRole("table", { name: "Expense categories" });
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Groceries" }));
    await user.click(screen.getByRole("checkbox", { name: "Pick Expenses:Office Supplies" }));
    await user.selectOptions(screen.getByLabelText("Set selected to…"), "Never business");
    expect(await screen.findByText("Set 1 category to Never business.")).toBeTruthy();
  });
});
