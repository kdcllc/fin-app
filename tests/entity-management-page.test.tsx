// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  EntityInUseError,
  PayeeMergeError,
  DatabaseLockedError,
  ForeignKeyViolationError,
  type Account,
  type AccountPatch,
  type Category,
  type CategoryPatch,
  type NewAccount,
  type NewCategory,
  type NewPayee,
  type Payee,
  type PayeePatch,
  type Repositories,
} from "../src/core";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { BookReadOnlyContext } from "../src/book-access";
import { AccountChangesContext } from "../src/account-changes";
import { openTestDb, type TestDb } from "./support/test-db";

interface MockConfig {
  blockedAccountDeleteIds?: number[];
  mergeFailureMessage?: string;
}

function cloneAccount(account: Account): Account {
  return { ...account };
}

function clonePayee(payee: Payee): Payee {
  return { ...payee };
}

function cloneCategory(category: Category): Category {
  return { ...category };
}

function createMockRepos(config: MockConfig = {}): Repositories {
  let accounts: Account[] = [
    {
      id: 1,
      name: "Checking",
      kind: "checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: 100,
      last4: "1111",
      gnucash_guid: null,
      archived: false,
    },
    {
      id: 2,
      name: "Cash Wallet",
      kind: "cash",
      type: "ASSET",
      subtype: "cash",
      parent_id: 100,
      last4: null,
      gnucash_guid: null,
      archived: false,
    },
  ];

  let categories: Category[] = [
    { id: 1, name: "Utilities", parent_id: null, gnucash_guid: null, archived: false },
    { id: 2, name: "Groceries", parent_id: null, gnucash_guid: null, archived: false },
  ];

  let payees: Payee[] = [
    {
      id: 1,
      name: "Acme Power",
      default_account_id: 1,
      default_category_id: 1,
      notes: null,
      archived: false,
    },
    {
      id: 2,
      name: "ACME Power LLC",
      default_account_id: 1,
      default_category_id: 1,
      notes: "legacy duplicate",
      archived: false,
    },
  ];

  let nextAccountId = 3;
  const blockedDeleteIds = new Set(config.blockedAccountDeleteIds ?? []);

  const repos = {
    accounts: {
      async list(options?: { includeArchived?: boolean }) {
        const includeArchived = options?.includeArchived ?? false;
        const rows = includeArchived ? accounts : accounts.filter((row) => !row.archived);
        return rows.map(cloneAccount);
      },
      async get(id: number) {
        const match = accounts.find((row) => row.id === id) ?? null;
        return match ? cloneAccount(match) : null;
      },
      async insert(input: NewAccount) {
        const account: Account = {
          id: nextAccountId,
          name: input.name,
          kind: input.kind,
          type: input.kind === "credit" || input.kind === "loan" ? "LIABILITY" : "ASSET",
          subtype:
            input.kind === "checking"
              ? "bank"
              : input.kind === "credit"
                ? "credit_card"
                : input.kind,
          parent_id: 100,
          last4: input.last4 ?? null,
          gnucash_guid: input.gnucash_guid ?? null,
          archived: false,
        };
        nextAccountId += 1;
        accounts = [...accounts, account];
        return cloneAccount(account);
      },
      async update(id: number, patch: AccountPatch) {
        const index = accounts.findIndex((row) => row.id === id);
        if (index < 0) return null;
        accounts[index] = {
          ...accounts[index],
          ...patch,
          last4: patch.last4 === undefined ? accounts[index].last4 : patch.last4,
        };
        return cloneAccount(accounts[index]);
      },
      async archive(id: number) {
        const index = accounts.findIndex((row) => row.id === id);
        if (index < 0) return false;
        accounts[index] = { ...accounts[index], archived: true };
        return true;
      },
      async delete(id: number) {
        if (blockedDeleteIds.has(id)) {
          throw new EntityInUseError(
            "Cannot delete this account because payment history references it. Close the account instead.",
          );
        }
        const next = accounts.filter((row) => row.id !== id);
        if (next.length === accounts.length) return false;
        accounts = next;
        return true;
      },
    },
    categories: {
      async list(options?: { includeArchived?: boolean }) {
        const includeArchived = options?.includeArchived ?? false;
        const rows = includeArchived ? categories : categories.filter((row) => !row.archived);
        return rows.map(cloneCategory);
      },
      async get(id: number) {
        const match = categories.find((row) => row.id === id) ?? null;
        return match ? cloneCategory(match) : null;
      },
      async insert(input: NewCategory) {
        const nextId = Math.max(0, ...categories.map((row) => row.id)) + 1;
        const category: Category = {
          id: nextId,
          name: input.name,
          parent_id: input.parent_id ?? null,
          gnucash_guid: input.gnucash_guid ?? null,
          archived: false,
        };
        categories = [...categories, category];
        return cloneCategory(category);
      },
      async update(id: number, patch: CategoryPatch) {
        const index = categories.findIndex((row) => row.id === id);
        if (index < 0) return null;
        categories[index] = {
          ...categories[index],
          ...patch,
          parent_id: patch.parent_id === undefined ? categories[index].parent_id : patch.parent_id,
        };
        return cloneCategory(categories[index]);
      },
      async archive(id: number) {
        const index = categories.findIndex((row) => row.id === id);
        if (index < 0) return false;
        categories[index] = { ...categories[index], archived: true };
        return true;
      },
      async delete(id: number) {
        const next = categories.filter((row) => row.id !== id);
        if (next.length === categories.length) return false;
        categories = next;
        return true;
      },
    },
    payees: {
      async list(options?: { includeArchived?: boolean }) {
        const includeArchived = options?.includeArchived ?? false;
        const rows = includeArchived ? payees : payees.filter((row) => !row.archived);
        return rows.map(clonePayee);
      },
      async get(id: number) {
        const match = payees.find((row) => row.id === id) ?? null;
        return match ? clonePayee(match) : null;
      },
      async insert(input: NewPayee) {
        const nextId = Math.max(0, ...payees.map((row) => row.id)) + 1;
        const payee: Payee = {
          id: nextId,
          name: input.name,
          default_account_id: input.default_account_id ?? null,
          default_category_id: input.default_category_id ?? null,
          notes: input.notes ?? null,
          archived: false,
        };
        payees = [...payees, payee];
        return clonePayee(payee);
      },
      async update(id: number, patch: PayeePatch) {
        const index = payees.findIndex((row) => row.id === id);
        if (index < 0) return null;
        payees[index] = {
          ...payees[index],
          ...patch,
          default_account_id:
            patch.default_account_id === undefined
              ? payees[index].default_account_id
              : patch.default_account_id,
          default_category_id:
            patch.default_category_id === undefined
              ? payees[index].default_category_id
              : patch.default_category_id,
          notes: patch.notes === undefined ? payees[index].notes : patch.notes,
        };
        return clonePayee(payees[index]);
      },
      async unarchive(id: number) {
        const index = payees.findIndex((row) => row.id === id);
        if (index < 0) return false;
        payees[index] = { ...payees[index], archived: false };
        return true;
      },
      async usage() {
        return { transactions: 0, bills: 0, recurringBills: 0, insurancePolicies: 0, receipts: 0 };
      },
      async archive(id: number) {
        const index = payees.findIndex((row) => row.id === id);
        if (index < 0) return false;
        payees[index] = { ...payees[index], archived: true };
        return true;
      },
      async delete(id: number) {
        const next = payees.filter((row) => row.id !== id);
        if (next.length === payees.length) return false;
        payees = next;
        return true;
      },
      async merge(survivorId: number, sourceId: number) {
        if (config.mergeFailureMessage) {
          throw new PayeeMergeError(config.mergeFailureMessage);
        }

        if (survivorId === sourceId) {
          throw new PayeeMergeError("Cannot merge a payee into itself.");
        }

        const sourceIndex = payees.findIndex((row) => row.id === sourceId);
        if (sourceIndex < 0) {
          throw new PayeeMergeError("Cannot merge payees: source payee was not found.");
        }

        payees[sourceIndex] = { ...payees[sourceIndex], archived: true };
        return { reassignedPayments: 2 };
      },
    },
    // Every payee/category counts as active in any period so list assertions stay period-agnostic;
    // period behaviour itself is covered by tests/entities-period.test.tsx against a real book.
    entityActivity: {
      async summarize() {
        const row = (e: { id: number }) => ({
          id: e.id,
          txCount: 1,
          totalCents: 100,
          lastDate: null,
        });
        return { payees: payees.map(row), categories: categories.map(row) };
      },
      async years() {
        return [];
      },
    },
    // Selecting a row loads its transactions; none here keeps the details quiet.
    entityTransactions: {
      async query() {
        return { rows: [], total_cents: 0, count: 0, truncated: false };
      },
    },
    importLog: {} as Repositories["importLog"],
    ledger: {} as Repositories["ledger"],
    payments: {} as Repositories["payments"],
    recurringBills: {} as Repositories["recurringBills"],
    async withTransaction<T>(work: (txRepos: Repositories) => Promise<T>): Promise<T> {
      return work(repos as unknown as Repositories);
    },
  };

  return repos as unknown as Repositories;
}

async function waitForEntitiesReady() {
  await screen.findByRole("option", { name: "Acme Power" }, { timeout: 10_000 });
}

async function openTab(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("tab", { name }));
}

/** The list row (option) of one entity; its actions live in the details header. */
function rowFor(listName: string, text: string): HTMLElement {
  return within(screen.getByRole("listbox", { name: listName })).getByRole("option", {
    name: text,
  });
}

/** Selects the entity, then uses its details header: Edit is a button, the rest are in the menu. */
async function rowAction(
  user: ReturnType<typeof userEvent.setup>,
  listName: string,
  entity: string,
  action: string,
) {
  await user.click(rowFor(listName, entity));
  if (action === "Edit") {
    await user.click(screen.getByRole("button", { name: `Edit ${entity}` }));
    return;
  }
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: action }));
}

describe("EntityManagementPage", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders one h1, three tabs and the payees table first", async () => {
    render(<EntityManagementPage repos={createMockRepos()} />);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await waitForEntitiesReady();

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Payees",
      "Accounts",
      "Categories",
    ]);
    expect(screen.getByRole("tab", { name: "Payees" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("listbox", { name: "Payees" })).toBeTruthy();
    expect(screen.queryByRole("listbox", { name: "Accounts" })).toBeNull();
  });

  it("shows a loading status, then an error alert when the load fails", async () => {
    const repos = createMockRepos();
    repos.payees.list = async () => {
      throw new Error("payees unavailable");
    };
    render(<EntityManagementPage repos={repos} />);
    expect(
      screen
        .getAllByRole("status")
        .map((el) => el.textContent)
        .join(" "),
    ).toContain("Refreshing entities");
    expect(screen.queryByText("No payees yet.")).toBeNull();
    expect((await screen.findByRole("alert")).textContent).toBe("payees unavailable");
    expect(screen.queryByText("No payees yet.")).toBeNull();
  });

  it("shows an empty state with a next action for an empty table", async () => {
    const user = userEvent.setup();
    const repos = createMockRepos();
    repos.categories.list = async () => [];
    render(<EntityManagementPage repos={repos} />);
    await waitForEntitiesReady();
    await openTab(user, "Categories");

    const empty = screen.getByText("No categories yet.").closest(".ui-empty-state") as HTMLElement;
    await user.click(within(empty).getByRole("button", { name: "New category" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  describe("account dialog (real book)", () => {
    let t: TestDb;
    beforeEach(() => {
      t = openTestDb();
    });
    afterEach(() => {
      t.close();
    });

    async function openNewAccountDialog(
      repos: Repositories,
      user: ReturnType<typeof userEvent.setup>,
      readOnly = false,
    ) {
      render(
        <BookReadOnlyContext.Provider value={readOnly}>
          <EntityManagementPage repos={repos} />
        </BookReadOnlyContext.Provider>,
      );
      await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
      await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
      await openTab(user, "Accounts");
      // The toolbar button comes first; an empty list adds a second one in its empty state.
      return screen.getAllByRole("button", { name: "New account" })[0];
    }

    it("creates an account in add mode with the Assets root preselected and offers only asset/liability parents", async () => {
      const user = userEvent.setup();
      const root = await t.repos.ledger.getSystemAccount("root_asset");
      const button = await openNewAccountDialog(t.repos, user);
      await user.click(button);
      const dialog = await screen.findByRole("dialog", { name: "New account" });
      const parent = (await within(dialog).findByLabelText("Parent")) as HTMLSelectElement;
      expect(parent.value).toBe(String(root?.id));
      const optionTexts = Array.from(parent.options).map((o) => o.textContent ?? "");
      expect(optionTexts.some((text) => /Income|Expenses|Equity/.test(text))).toBe(false);
      expect(within(dialog).queryByLabelText("Kind")).toBeNull();

      await user.type(within(dialog).getByLabelText("Name"), "Travel Card");
      await user.click(within(dialog).getByRole("button", { name: "Create account" }));

      await screen.findByText('Added account "Travel Card".');
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(rowFor("Accounts", "Travel Card")).toBeTruthy());
    });

    it("preselects no parent when the Assets root lookup fails", async () => {
      const user = userEvent.setup();
      const repos = {
        ...t.repos,
        ledger: {
          ...t.repos.ledger,
          getSystemAccount: async () => {
            throw new Error("lookup failed");
          },
        },
      } as unknown as Repositories;
      const button = await openNewAccountDialog(repos, user);
      await user.click(button);
      const dialog = await screen.findByRole("dialog", { name: "New account" });
      const parent = (await within(dialog).findByLabelText("Parent")) as HTMLSelectElement;
      expect(parent.value).toBe("");
    });

    it("opens edit mode from a row's Edit and reports Updated after saving", async () => {
      const user = userEvent.setup();
      const root = await t.repos.ledger.getSystemAccount("root_asset");
      const saved = await t.repos.ledger.insertAccount({
        name: "Savings",
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      });
      await openNewAccountDialog(t.repos, user);
      await waitFor(() => rowFor("Accounts", "Savings"));
      await rowAction(user, "Accounts", "Savings", "Edit");
      const dialog = await screen.findByRole("dialog", { name: "Edit account" });
      const name = (await within(dialog).findByLabelText("Name")) as HTMLInputElement;
      expect(name.value).toBe("Savings");
      await user.clear(name);
      await user.type(name, "Rainy Day");
      await user.click(within(dialog).getByRole("button", { name: "Save changes" }));

      await screen.findByText('Updated account "Rainy Day".');
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(rowFor("Accounts", "Rainy Day")).toBeTruthy());
      expect(saved.id).toBeGreaterThan(0);
    });

    it("shows a save warning as an error alert after closing the dialog", async () => {
      const user = userEvent.setup();
      const taxLines = await t.repos.taxLines.list();
      expect(taxLines.length).toBeGreaterThan(0);
      const repos = {
        ...t.repos,
        taxLines: {
          ...t.repos.taxLines,
          setAccountTaxLine: async () => {
            throw new Error("tax boom");
          },
        },
      } as unknown as Repositories;
      const button = await openNewAccountDialog(repos, user);
      await user.click(button);
      const dialog = await screen.findByRole("dialog", { name: "New account" });
      await user.type(await within(dialog).findByLabelText("Name"), "Taxed");
      await user.selectOptions(within(dialog).getByLabelText("Tax line"), String(taxLines[0].id));
      await user.click(within(dialog).getByRole("button", { name: "Create account" }));

      const alert = await screen.findByText(/Account saved, but the tax line was not saved/);
      expect(alert.closest('[role="alert"]')).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await screen.findByText('Added account "Taxed".');
    });

    it("disables the empty-state New account button when the book is read-only", async () => {
      const user = userEvent.setup();
      await openNewAccountDialog(t.repos, user, true);
      await screen.findByText("No accounts yet.");
      const buttons = screen.getAllByRole("button", { name: "New account" });
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect((button as HTMLButtonElement).disabled).toBe(true);
        expect(button.getAttribute("title")).toBe("This book is read-only.");
      }
    });

    it("closes the account dialog with Cancel and stores nothing", async () => {
      const user = userEvent.setup();
      const button = await openNewAccountDialog(t.repos, user);
      const before = (await t.repos.ledger.listAccounts()).length;
      await user.click(button);
      const dialog = await screen.findByRole("dialog", { name: "New account" });
      await user.type(await within(dialog).findByLabelText("Name"), "Discarded");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      // The form is dirty, so Cancel asks before discarding.
      await user.click(
        within(await screen.findByRole("dialog", { name: "Discard changes?" })).getByRole(
          "button",
          { name: "Discard" },
        ),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.queryByText(/account "Discarded"/)).toBeNull();
      expect(await t.repos.ledger.listAccounts()).toHaveLength(before);
    });

    it("disables New account and account Edit when the book is read-only", async () => {
      const user = userEvent.setup();
      const root = await t.repos.ledger.getSystemAccount("root_asset");
      await t.repos.ledger.insertAccount({
        name: "Savings",
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      });
      const button = await openNewAccountDialog(t.repos, user, true);
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(button.getAttribute("title")).toBe("This book is read-only.");
      await user.click(await waitFor(() => rowFor("Accounts", "Savings")));
      const edit = screen.getByRole("button", { name: "Edit Savings" }) as HTMLButtonElement;
      expect(edit.disabled).toBe(true);
      expect(edit.getAttribute("title")).toBe("This book is read-only.");
      // Payee actions stay available.
      await openTab(user, "Payees");
      expect(
        (screen.getAllByRole("button", { name: "New payee" })[0] as HTMLButtonElement).disabled,
      ).toBe(false);
    });
  });

  it("closes the dialog with Cancel without saving", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await user.click(screen.getByRole("button", { name: "New payee" }));
    const dialog = screen.getByRole("dialog", { name: "New payee" });
    await user.type(within(dialog).getByLabelText("Name"), "Nobody");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Nobody")).toBeNull();
  });

  it("creates and edits payees and categories through dialogs", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await user.click(screen.getByRole("button", { name: "New payee" }));
    const payeeDialog = screen.getByRole("dialog", { name: "New payee" });
    await user.type(within(payeeDialog).getByLabelText("Name"), "Water Co");
    await user.selectOptions(within(payeeDialog).getByLabelText("Default account"), "1");
    await user.type(within(payeeDialog).getByLabelText("Notes"), "monthly");
    await user.click(within(payeeDialog).getByRole("button", { name: "Create payee" }));
    await screen.findByText("Payee created.");
    await rowAction(user, "Payees", "Water Co", "Edit");
    const editPayee = screen.getByRole("dialog", { name: "Edit payee" });
    expect((within(editPayee).getByLabelText("Notes") as HTMLInputElement).value).toBe("monthly");
    await user.click(within(editPayee).getByRole("button", { name: "Save payee" }));
    await screen.findByText("Payee updated.");

    await openTab(user, "Categories");
    await user.click(screen.getByRole("button", { name: "New category" }));
    const categoryDialog = screen.getByRole("dialog", { name: "New category" });
    await user.type(within(categoryDialog).getByLabelText("Name"), "Fuel");
    expect(within(categoryDialog).getByLabelText("Parent category")).toBeTruthy();
    await user.click(within(categoryDialog).getByRole("button", { name: "Create category" }));
    await screen.findByText("Category created.");

    // A new category has no activity yet: show those too, then edit it.
    await user.click(screen.getByRole("checkbox", { name: "Show entities without activity" }));
    await screen.findByRole("option", { name: "Fuel" });
    await rowAction(user, "Categories", "Fuel", "Edit");
    expect(
      within(screen.getByRole("dialog", { name: "Edit category" })).getByLabelText(
        "Parent category",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save category" }));
    await screen.findByText("Category updated.");
  });

  it("asks for confirmation before deleting and deletes on confirm", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();
    await openTab(user, "Accounts");

    await rowAction(user, "Accounts", "Cash Wallet", "Delete");
    const confirm = screen.getByRole("dialog", { name: "Delete account?" });
    expect(within(confirm).getByText(/Cash Wallet/)).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rowFor("Accounts", "Cash Wallet")).toBeTruthy();

    await rowAction(user, "Accounts", "Cash Wallet", "Delete");
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete account?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Account deleted.");
    await waitFor(() => expect(screen.queryByRole("option", { name: "Cash Wallet" })).toBeNull());
  });

  it("shows user-facing delete-blocked error when account delete throws EntityInUseError", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos({ blockedAccountDeleteIds: [1] })} />);
    await waitForEntitiesReady();
    await openTab(user, "Accounts");

    await rowAction(user, "Accounts", "Checking", "Delete");
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete account?" })).getByRole("button", {
        name: "Delete",
      }),
    );

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Cannot delete this account because payment history references it. Close the account instead.",
    );
  });

  it("deletes a payee and a category after confirmation", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await rowAction(user, "Payees", "ACME Power LLC", "Delete");
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete payee?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Payee deleted.");

    await openTab(user, "Categories");
    await rowAction(user, "Categories", "Groceries", "Delete");
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete category?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Category deleted.");
  });

  it("archives a payee", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();
    await rowAction(user, "Payees", "Acme Power", "Archive");
    await screen.findByText("Payee archived.");
  });

  it("merges payees and archives the source payee", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await rowAction(user, "Payees", "ACME Power LLC", "Merge into another payee");
    const mergeDialog = screen.getByRole("dialog", { name: "Merge payee" });
    const mergeButton = within(mergeDialog).getByRole("button", { name: "Merge payees" });
    expect((mergeButton as HTMLButtonElement).disabled).toBe(true);
    await user.selectOptions(within(mergeDialog).getByLabelText("Merge into"), "1");
    expect(
      within(mergeDialog).getByText(/Merge “ACME Power LLC” into “Acme Power”\?/),
    ).toBeTruthy();
    await user.click(mergeButton);

    await screen.findByText("Payees merged. Reassigned 2 payments and archived the source payee.");
    // The archived source leaves the list until archived payees are shown.
    await waitFor(() =>
      expect(
        within(screen.getByRole("listbox", { name: "Payees" })).queryByRole("option", {
          name: "ACME Power LLC",
        }),
      ).toBeNull(),
    );
    await user.click(screen.getByRole("checkbox", { name: /^Only archived payees/ }));
    await waitFor(() =>
      expect(within(rowFor("Payees", "ACME Power LLC")).getByText(/Archived/)).toBeTruthy(),
    );
    expect(
      within(screen.getByRole("listbox", { name: "Payees" })).queryByRole("option", {
        name: "Acme Power",
      }),
    ).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: /^Only archived payees/ }));
    // The archived payee is not offered as a merge target any more.
    await rowAction(user, "Payees", "Acme Power", "Merge into another payee");
    expect(
      within(screen.getByLabelText("Merge into")).queryByRole("option", { name: "ACME Power LLC" }),
    ).toBeNull();
  });

  it("shows merge failure message when payee merge throws", async () => {
    const user = userEvent.setup();
    render(
      <EntityManagementPage
        repos={createMockRepos({ mergeFailureMessage: "Cannot merge into an archived payee." })}
      />,
    );
    await waitForEntitiesReady();

    await rowAction(user, "Payees", "ACME Power LLC", "Merge into another payee");
    await user.selectOptions(screen.getByLabelText("Merge into"), "1");
    await user.click(screen.getByRole("button", { name: "Merge payees" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Cannot merge into an archived payee.",
    );
  });
  it("shows the invalid-default-reference message on a foreign key violation", async () => {
    const user = userEvent.setup();
    const repos = createMockRepos();
    repos.payees.insert = async () => {
      throw new ForeignKeyViolationError("FOREIGN KEY constraint failed");
    };
    render(<EntityManagementPage repos={repos} />);
    await waitForEntitiesReady();

    await user.click(screen.getByRole("button", { name: "New payee" }));
    const dialog = screen.getByRole("dialog", { name: "New payee" });
    await user.type(within(dialog).getByLabelText("Name"), "Broken");
    await user.click(within(dialog).getByRole("button", { name: "Create payee" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "A selected default reference is invalid. Choose an existing account/category and try again.",
    );
  });

  it("never offers the payee itself as its merge target and keeps Merge disabled until one is chosen", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await rowAction(user, "Payees", "Acme Power", "Merge into another payee");
    const target = screen.getByLabelText("Merge into");
    expect(within(target).queryByRole("option", { name: "Acme Power" })).toBeNull();
    expect(within(target).getByRole("option", { name: "ACME Power LLC" })).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Merge payees" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.selectOptions(target, "2");
    expect(
      (screen.getByRole("button", { name: "Merge payees" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("saves a changed default category on a payee and restores it when editing again", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await rowAction(user, "Payees", "Acme Power", "Edit");
    const dialog = screen.getByRole("dialog", { name: "Edit payee" });
    const category = within(dialog).getByLabelText("Default category") as HTMLSelectElement;
    expect(category.value).toBe("1");
    await user.selectOptions(category, "2");
    await user.click(within(dialog).getByRole("button", { name: "Save payee" }));
    await screen.findByText("Payee updated.");

    await rowAction(user, "Payees", "Acme Power", "Edit");
    expect(
      (
        within(screen.getByRole("dialog", { name: "Edit payee" })).getByLabelText(
          "Default category",
        ) as HTMLSelectElement
      ).value,
    ).toBe("2");
  });
});

describe("EntityManagementPage accounts and account changes (real book)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => {
    cleanup();
    t.close();
  });

  async function seed(name: string, subtype: "bank" | "credit_card" | null) {
    const liability = subtype === "credit_card";
    const root = await t.repos.ledger.getSystemAccount(liability ? "root_liability" : "root_asset");
    return t.repos.ledger.insertAccount({
      name,
      type: liability ? "LIABILITY" : "ASSET",
      subtype,
      parent_id: root!.id,
    });
  }

  async function showAccounts(user: ReturnType<typeof userEvent.setup>) {
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
    await openTab(user, "Accounts");
  }

  async function confirmClose(
    user: ReturnType<typeof userEvent.setup>,
    noun: "account" | "category" = "account",
  ) {
    const dialog = await screen.findByRole("dialog", { name: `Close ${noun}` });
    await user.click(within(dialog).getByRole("button", { name: `Close ${noun}` }));
  }

  function Host(props: {
    onBump: (bump: () => void) => void;
    notify?: () => void;
    readOnly?: boolean;
  }) {
    const [version, setVersion] = useState(0);
    props.onBump(() => setVersion((n) => n + 1));
    return (
      <BookReadOnlyContext.Provider value={props.readOnly ?? false}>
        <AccountChangesContext.Provider
          value={{ version, notify: props.notify ?? (() => setVersion((n) => n + 1)) }}
        >
          <EntityManagementPage repos={t.repos} />
        </AccountChangesContext.Provider>
      </BookReadOnlyContext.Provider>
    );
  }

  // Fails if the column still says Kind or is derived from kind, which cannot tell a plain
  // account from a bank one.
  it("lists the subtype in words, with Not set when there is none", async () => {
    const user = userEvent.setup();
    await seed("Plain Asset", null);
    await seed("Main Bank", "bank");
    await seed("Main Card", "credit_card");
    render(<EntityManagementPage repos={t.repos} />);
    await showAccounts(user);
    const second = (name: string) =>
      rowFor("Accounts", name).querySelector(".entity-row__sub")?.textContent;
    expect(second("Plain Asset")).toBe("Not set");
    expect(second("Main Bank")).toBe("Bank");
    expect(second("Main Card")).toBe("Credit card");
  });

  // Fails if Close or Delete stay enabled on a read-only book.
  it("disables account Close and Delete on a read-only book", async () => {
    const user = userEvent.setup();
    await seed("Read Only Bank", "bank");
    render(<Host onBump={() => {}} readOnly />);
    await showAccounts(user);
    await user.click(await waitFor(() => rowFor("Accounts", "Read Only Bank")));
    // The reason is written next to the actions, and each menu item is disabled with it.
    expect(screen.getByText("This book is read-only.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    for (const name of ["Close", "Delete"]) {
      const item = screen.getByRole("menuitem", { name }) as HTMLButtonElement;
      expect(item.disabled).toBe(true);
      expect(item.getAttribute("title")).toBe("This book is read-only.");
    }
  });

  // Fails if closing or deleting an account does not announce the change.
  it("announces an account close and delete", async () => {
    const user = userEvent.setup();
    await seed("Announce Bank", "bank");
    await seed("Announce Card", "credit_card");
    const notify = vi.fn();
    render(<Host onBump={() => {}} notify={notify} />);
    await showAccounts(user);
    await rowAction(user, "Accounts", "Announce Bank", "Close");
    await confirmClose(user);
    await screen.findByText("Account closed.");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await rowAction(user, "Accounts", "Announce Card", "Delete");
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete account?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Account deleted.");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
  });

  // Fails if archiving or deleting a payee is not announced: open pages (Receipts, Statements,
  // Insurance) would keep offering it in their payee pickers.
  it("announces a payee archive and delete", async () => {
    const user = userEvent.setup();
    await t.repos.payees.insert({ name: "Fabrikam Rentals" });
    await t.repos.payees.insert({ name: "Wingtip Florist" });
    const notify = vi.fn();
    render(<Host onBump={() => {}} notify={notify} />);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
    // New payees have no activity yet, so they are listed only when asked for.
    await user.click(screen.getByRole("checkbox", { name: "Show entities without activity" }));
    await screen.findByRole("option", { name: "Fabrikam Rentals" });
    await rowAction(user, "Payees", "Fabrikam Rentals", "Archive");
    await screen.findByText("Payee archived.");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await rowAction(user, "Payees", "Wingtip Florist", "Delete");
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete payee?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Payee deleted.");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
  });

  async function showPayees(user: ReturnType<typeof userEvent.setup>, first: string) {
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
    await user.click(screen.getByRole("checkbox", { name: "Show entities without activity" }));
    await screen.findByRole("option", { name: first });
  }

  const payeeNames = () =>
    within(screen.queryByRole("listbox", { name: "Payees" }) ?? document.body)
      .queryAllByRole("option")
      .map((r) => r.querySelector(".entity-row__name")?.textContent);

  // Fails if a search only looks at payees with activity in the period: a payee whose
  // transactions were moved away (or are in another year) could not be found to delete.
  it("finds a payee without activity when searching for it", async () => {
    const user = userEvent.setup();
    await t.repos.payees.insert({ name: "Northwind.com*7Q2XK91 Bellevue WA" });
    render(<Host onBump={() => {}} notify={vi.fn()} />);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
    expect(payeeNames()).not.toContain("Northwind.com*7Q2XK91 Bellevue WA");
    await user.type(screen.getByRole("searchbox", { name: "Search payees" }), "northwind");
    await waitFor(() => expect(payeeNames()).toContain("Northwind.com*7Q2XK91 Bellevue WA"));
  });

  // Fails if archived payees stay mixed into the list, or cannot be made active again.
  it("hides archived payees until asked, and unarchives one", async () => {
    const user = userEvent.setup();
    await t.repos.payees.insert({ name: "Active Florist" });
    const old = await t.repos.payees.insert({ name: "Retired Printer" });
    await t.repos.payees.archive(old.id);
    const notify = vi.fn();
    render(<Host onBump={() => {}} notify={notify} />);
    await showPayees(user, "Active Florist");
    expect(payeeNames()).not.toContain("Retired Printer");
    // The archived view lists only archived payees, with or without activity.
    await user.click(screen.getByRole("checkbox", { name: "Only archived payees (1)" }));
    await waitFor(() => expect(payeeNames()).toEqual(["Retired Printer"]));
    expect(
      (screen.getByRole("checkbox", { name: "Show entities without activity" }) as HTMLInputElement)
        .disabled,
    ).toBe(true);
    await rowAction(user, "Payees", "Retired Printer", "Unarchive");
    await screen.findByText("Payee unarchived.");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect((await t.repos.payees.list()).map((p) => p.name)).toContain("Retired Printer");

    // Active again: it leaves the archived view (now empty) and is back among the others.
    expect(await screen.findByText("No archived payees.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show all payees" }));
    await waitFor(() => expect(payeeNames()).toContain("Retired Printer"));
    expect(payeeNames()).toContain("Active Florist");
  });

  // Fails if the details do not say what keeps a payee, or that an unused one can be deleted.
  it("says what uses the selected payee", async () => {
    const user = userEvent.setup();
    const used = await t.repos.payees.insert({ name: "Busy Garage" });
    await t.repos.payees.insert({ name: "Unused Bakery" });
    const card = await t.repos.accounts.insert({ name: "Usage Card", kind: "credit" });
    await t.repos.payments.insert({
      payee_id: used.id,
      account_id: card.id,
      category_id: null,
      date: new Date().toISOString().slice(0, 10),
      amount_cents: 1_500,
      memo: null,
      source: "manual",
    });
    render(<Host onBump={() => {}} />);
    await showPayees(user, "Unused Bakery");

    await user.click(rowFor("Payees", "Busy Garage"));
    expect(await screen.findByText("Used by 1 transaction")).toBeTruthy();
    await user.click(rowFor("Payees", "Unused Bakery"));
    expect(
      await screen.findByText("Not used by any transaction, bill or policy: it can be deleted"),
    ).toBeTruthy();
  });

  // Fails if copies that differ only in case or punctuation are not found together.
  it("lists only possible duplicates, grouped, to merge them", async () => {
    const user = userEvent.setup();
    await t.repos.payees.insert({ name: "Blue Heron Cafe" });
    await t.repos.payees.insert({ name: "BLUE HERON CAFE." });
    await t.repos.payees.insert({ name: "Northwind Supply" });
    const archivedCopy = await t.repos.payees.insert({ name: "Northwind supply" });
    await t.repos.payees.archive(archivedCopy.id);
    render(<Host onBump={() => {}} />);
    await showPayees(user, "Northwind Supply");

    const filter = screen.getByRole("checkbox", { name: "Only possible duplicates (1)" });
    await user.click(filter);
    await waitFor(() => expect(payeeNames()).toEqual(["Blue Heron Cafe", "BLUE HERON CAFE."]));
    expect(screen.getByText("Blue Heron Cafe · 2 copies")).toBeTruthy();
    // The two "only" views exclude each other.
    await user.click(screen.getByRole("checkbox", { name: "Only archived payees (1)" }));
    await waitFor(() => expect(payeeNames()).toEqual(["Northwind supply"]));
    expect(
      (screen.getByRole("checkbox", { name: "Only possible duplicates (1)" }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    await user.click(screen.getByRole("checkbox", { name: "Only possible duplicates (1)" }));
    await waitFor(() => expect(payeeNames()).toEqual(["Blue Heron Cafe", "BLUE HERON CAFE."]));

    await rowAction(user, "Payees", "BLUE HERON CAFE.", "Merge into another payee");
    const dialog = screen.getByRole("dialog", { name: "Merge payee" });
    await user.selectOptions(within(dialog).getByLabelText("Merge into"), "Blue Heron Cafe");
    await user.click(within(dialog).getByRole("button", { name: "Merge payees" }));
    expect(await screen.findByText("No possible duplicates.")).toBeTruthy();
    expect(screen.queryByRole("listbox", { name: "Payees" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show all payees" }));
    await waitFor(() => expect(payeeNames()).toContain("Blue Heron Cafe"));
  });

  // Fails if the mounted page ignores the account version, or if the reload clears the
  // status message or the selected row.
  it("reloads for a change made elsewhere and keeps its message and selection", async () => {
    const user = userEvent.setup();
    const bank = await seed("Before Rename", "bank");
    await seed("Other Account", "bank");
    let bump = () => {};
    render(<Host onBump={(b) => (bump = b)} />);
    await showAccounts(user);
    await rowAction(user, "Accounts", "Other Account", "Close");
    await confirmClose(user);
    await screen.findByText("Account closed.");
    await user.click(rowFor("Accounts", "Before Rename"));
    await t.repos.ledger.updateAccount(bank.id, { name: "After Rename" });
    act(() => bump());
    await waitFor(() => expect(rowFor("Accounts", "After Rename")).toBeTruthy());
    expect(screen.getByText("Account closed.")).toBeTruthy();
    expect(rowFor("Accounts", "After Rename").getAttribute("aria-selected")).toBe("true");
  });

  // Fails if Entities closes without asking, or the closed row stays in the default list.
  it("asks first, then closes an account, hides it, and reopens it from the switch", async () => {
    const user = userEvent.setup();
    await seed("Wallet Two", "bank");
    render(<Host onBump={() => {}} />);
    await showAccounts(user);
    await rowAction(user, "Accounts", "Wallet Two", "Close");
    const dialog = await screen.findByRole("dialog", { name: "Close account" });
    expect(dialog.textContent).toMatch(/hidden from lists, keeps its history/);
    await user.click(within(dialog).getByRole("button", { name: "Keep open" }));
    expect(rowFor("Accounts", "Wallet Two")).toBeTruthy();

    await rowAction(user, "Accounts", "Wallet Two", "Close");
    await confirmClose(user);
    await screen.findByText("Account closed.");
    await waitFor(() => expect(screen.queryByRole("option", { name: "Wallet Two" })).toBeNull());

    // The closed view lists only closed accounts.
    await user.click(screen.getByRole("checkbox", { name: "Only closed accounts (1)" }));
    const row = await waitFor(() => rowFor("Accounts", "Wallet Two"));
    expect(within(row).getByText(/Closed/)).toBeTruthy();
    expect(
      within(screen.getByRole("listbox", { name: "Accounts" }))
        .getAllByRole("option")
        .every((o) => /Closed/.test(o.textContent ?? "")),
    ).toBe(true);
    await rowAction(user, "Accounts", "Wallet Two", "Reopen");
    await screen.findByText("Account reopened.");
    // Reopened: it leaves the (now empty) closed view and is back among the open accounts.
    expect(await screen.findByText("No closed accounts.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show all accounts" }));
    await waitFor(() =>
      expect(within(rowFor("Accounts", "Wallet Two")).queryByText(/Closed/)).toBeNull(),
    );
  });

  // Fails if an account with an open subaccount can be closed from Entities.
  it("refuses to close an account that still has an open subaccount", async () => {
    const user = userEvent.setup();
    const parent = await seed("Parent Bank", "bank");
    await t.repos.ledger.insertAccount({
      name: "Child Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: parent.id,
    });
    render(<Host onBump={() => {}} />);
    await showAccounts(user);
    await rowAction(user, "Accounts", "Parent Bank", "Close");
    await confirmClose(user);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Close its open subaccounts first: Child Bank/,
    );
    expect((await t.repos.ledger.getAccount(parent.id))?.archived).toBe(false);
  });

  // Fails if categories skip the close confirmation, the switch or the subcategory refusal.
  it("closes a category with the same rules and a Show closed switch", async () => {
    const user = userEvent.setup();
    const parent = await t.repos.categories.insert({ name: "Parent Cat" });
    await t.repos.categories.insert({ name: "Child Cat", parent_id: parent.id });
    const solo = await t.repos.categories.insert({ name: "Solo Cat" });
    render(<Host onBump={() => {}} />);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await openTab(user, "Categories");
    await user.click(screen.getByRole("checkbox", { name: "Show entities without activity" }));

    await screen.findByRole("option", { name: "Parent Cat" });
    await rowAction(user, "Categories", "Parent Cat", "Close");
    await confirmClose(user, "category");
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Close its open subcategories first: Child Cat/,
    );

    await rowAction(user, "Categories", "Solo Cat", "Close");
    await confirmClose(user, "category");
    await screen.findByText("Category closed.");
    await waitFor(() => expect(screen.queryByRole("option", { name: "Solo Cat" })).toBeNull());
    // The closed view lists only closed categories.
    await user.click(screen.getByRole("checkbox", { name: /^Only closed categories \(\d+\)$/ }));
    expect(
      within(await waitFor(() => rowFor("Categories", "Solo Cat"))).getByText(/Closed/),
    ).toBeTruthy();
    const listed = within(screen.getByRole("listbox", { name: "Categories" }))
      .getAllByRole("option")
      .map((r) => r.querySelector(".entity-row__name")?.textContent);
    expect(listed).toContain("Solo Cat");
    expect(listed).not.toContain("Parent Cat");
    expect(listed).not.toContain("Child Cat");
    expect((await t.repos.ledger.getAccount(solo.id))?.archived).toBe(true);
    // Reopen from the closed view: it leaves the view and is back among the others.
    await rowAction(user, "Categories", "Solo Cat", "Reopen");
    await screen.findByText("Category reopened.");
    await waitFor(() => expect(screen.queryByRole("option", { name: "Solo Cat" })).toBeNull());
    await user.click(screen.getByRole("checkbox", { name: /^Only closed categories/ }));
    await screen.findByRole("option", { name: "Solo Cat" });
  });

  // Fails if a payee's closed default is silently hidden or other closed accounts are offered.
  it("lists a payee's closed default account marked (closed) and no other closed one", async () => {
    const user = userEvent.setup();
    const kept = await seed("Kept Bank", "bank");
    const other = await seed("Other Bank", "bank");
    await t.repos.payees.insert({ name: "Sample Payee", default_account_id: kept.id });
    await t.repos.accounts.archive(kept.id);
    await t.repos.accounts.archive(other.id);
    render(<Host onBump={() => {}} />);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    await user.click(
      await screen.findByRole("checkbox", { name: "Show entities without activity" }),
    );
    await screen.findByRole("option", { name: "Sample Payee" });
    await rowAction(user, "Payees", "Sample Payee", "Edit");
    const picker = within(screen.getByRole("dialog", { name: "Edit payee" })).getByLabelText(
      "Default account",
    ) as HTMLSelectElement;
    expect(picker.selectedOptions[0].textContent).toBe("Kept Bank (closed)");
    expect(within(picker).queryByRole("option", { name: /Other Bank/ })).toBeNull();
  });

  // Fails if the database-locked message is lost when closing.
  it("shows the database-locked message when the book is locked", async () => {
    const user = userEvent.setup();
    await seed("Locked Bank", "bank");
    t.repos.ledger.updateAccount = async () => {
      throw new DatabaseLockedError("database is locked");
    };
    render(<Host onBump={() => {}} />);
    await showAccounts(user);
    await rowAction(user, "Accounts", "Locked Bank", "Close");
    await confirmClose(user);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /^Database is locked by another program/,
    );
  });
});
