// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { openTestDb, type TestDb } from "./support/test-db";
import {
  addAccount,
  addBusiness,
  addTxn,
  setRule,
  splitsOf,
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

async function open(user: User) {
  render(<EntityManagementPage repos={t.repos} />);
  await user.click(await screen.findByRole("tab", { name: "Categories" }));
}

async function mergeFromDetails(user: User, name: string) {
  await user.click(await screen.findByRole("option", { name: new RegExp(name) }));
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Merge into…" }));
  return screen.findByRole("dialog", { name: "Merge categories" });
}

async function seed() {
  const alpha = await addBusiness(t, "Alpha Works");
  const bank = await addAccount(t, "Main Checking", "ASSET");
  const from = await addAccount(t, "Old Supplies", "EXPENSE");
  const into = await addAccount(t, "Shop Supplies", "EXPENSE");
  await setRule(t, into, alpha);
  const payee = await t.repos.payees.insert({ name: "Paper Mill", default_category_id: from });
  const tx = await addTxn(t, `${YEAR}-03-01`, from, bank, 4200, payee.id);
  return { alpha, bank, from, into, payee, tx };
}

const archivedOf = async (id: number) =>
  (await t.db.select<{ archived: number }>("SELECT archived FROM accounts WHERE id = ?", [id]))[0]
    .archived;

describe("Merge categories", () => {
  it("shows the figures and plain words, merges, and undoes", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await open(user);
    const dialog = await mergeFromDetails(user, "Old Supplies");
    await user.selectOptions(within(dialog).getByLabelText("Merge into"), String(ids.into));
    expect(await within(dialog).findByText(/1 transaction/)).toBeTruthy();
    expect(within(dialog).getByText(/1 payee default/)).toBeTruthy();
    expect(within(dialog).getByText(/Later imports use “Shop Supplies” instead/)).toBeTruthy();
    expect(within(dialog).getByText(/purpose and tax line of “Shop Supplies” apply/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Merge categories" }));
    await screen.findByText(/Merged 1 category into “Shop Supplies”/);
    expect((await splitsOf(t, ids.tx)).map((s) => s.account_id)).toContain(ids.into);
    expect(await archivedOf(ids.from)).toBe(1);
    expect((await t.repos.payees.get(ids.payee.id))?.default_category_id).toBe(ids.into);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText(/Undone: 1 transaction restored/);
    expect((await splitsOf(t, ids.tx)).map((s) => s.account_id)).toContain(ids.from);
    expect(await archivedOf(ids.from)).toBe(0);
  });

  it("refuses a parent with open subcategories until they are included", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const child = await addAccount(t, "Staples", "EXPENSE", ids.from);
    await addTxn(t, `${YEAR}-03-02`, child, ids.bank, 100);
    await open(user);
    const dialog = await mergeFromDetails(user, "Old Supplies");
    await user.selectOptions(within(dialog).getByLabelText("Merge into"), String(ids.into));
    expect(
      await within(dialog).findByText(/open subcategories that are not part of the merge/),
    ).toBeTruthy();
    expect(
      (within(dialog).getByRole("button", { name: "Merge categories" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await user.click(within(dialog).getByRole("checkbox", { name: /Include subcategories/ }));
    await waitFor(() =>
      expect(
        (within(dialog).getByRole("button", { name: "Merge categories" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    await user.click(within(dialog).getByRole("button", { name: "Merge categories" }));
    await screen.findByText(/Merged 2 categories into “Shop Supplies”/);
    expect(await archivedOf(child)).toBe(1);
  });

  it("merges several ticked categories at once", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const other = await addAccount(t, "Spare Parts", "EXPENSE");
    const tx2 = await addTxn(t, `${YEAR}-03-03`, other, ids.bank, 900);
    await open(user);
    await user.click(await screen.findByRole("checkbox", { name: "Select Old Supplies" }));
    await user.click(screen.getByRole("checkbox", { name: "Select Spare Parts" }));
    await user.click(screen.getByRole("button", { name: "Merge into…" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge categories" });
    await user.selectOptions(within(dialog).getByLabelText("Merge into"), String(ids.into));
    await within(dialog).findByText(/2 transactions/);
    await user.click(within(dialog).getByRole("button", { name: "Merge categories" }));
    await screen.findByText(/Merged 2 categories/);
    expect((await splitsOf(t, tx2)).map((s) => s.account_id)).toContain(ids.into);
  });

  it("offers no merge in a read-only book", async () => {
    const { BookReadOnlyContext } = await import("../src/book-access");
    const user = userEvent.setup();
    await seed();
    render(
      <BookReadOnlyContext.Provider value={true}>
        <EntityManagementPage repos={t.repos} />
      </BookReadOnlyContext.Provider>,
    );
    await user.click(await screen.findByRole("tab", { name: "Categories" }));
    await user.click(await screen.findByRole("option", { name: /Old Supplies/ }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(
      String(
        ((await screen.findByRole("menuitem", { name: "Merge into…" })) as HTMLButtonElement)
          .disabled,
      ),
    ).toBe("true");
  });
});
