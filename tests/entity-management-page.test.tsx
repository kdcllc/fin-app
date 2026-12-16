// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  EntityInUseError,
  PayeeMergeError,
  DatabaseLockedError,
  ForeignKeyViolationError,
  type Account,
  type Category,
  type Payee,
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
      async insert(input) {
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
      async update(id: number, patch) {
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
      async insert(input) {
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
      async update(id: number, patch) {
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
      async insert(input) {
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
      async update(id: number, patch) {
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
    importLog: {} as Repositories["importLog"],
    ledger: {} as Repositories["ledger"],
    payments: {} as Repositories["payments"],
    recurringBills: {} as Repositories["recurringBills"],
    async withTransaction<T>(work: (txRepos: Repositories) => Promise<T>): Promise<T> {
      return work(repos as Repositories);
    },
  };

  return repos as Repositories;
}

async function waitForEntitiesReady() {
  await screen.findByRole("cell", { name: "Acme Power" }, { timeout: 10_000 });
}

async function openTab(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("tab", { name }));
}

function rowFor(tableName: string, text: string): HTMLElement {
  const table = screen.getByRole("table", { name: tableName });
  const row = within(table)
    .getAllByRole("row")
    .find((candidate) => within(candidate).queryByText(text, { selector: "td" }) !== null);
  if (!row) throw new Error(`Could not locate row with text: ${text}`);
  return row;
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
    expect(screen.getByRole("table", { name: "Payees" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Accounts" })).toBeNull();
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
        parent_id: root?.id ?? null,
      });
      await openNewAccountDialog(t.repos, user);
      const row = await waitFor(() => rowFor("Accounts", "Savings"));
      await user.click(within(row).getByRole("button", { name: "Edit Savings" }));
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
        parent_id: root?.id ?? null,
      });
      const button = await openNewAccountDialog(t.repos, user, true);
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(button.getAttribute("title")).toBe("This book is read-only.");
      const row = await waitFor(() => rowFor("Accounts", "Savings"));
      const edit = within(row).getByRole("button", { name: "Edit Savings" }) as HTMLButtonElement;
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
    await user.click(
      within(await waitFor(() => rowFor("Payees", "Water Co"))).getByRole("button", {
        name: "Edit Water Co",
      }),
    );
    const editPayee = screen.getByRole("dialog", { name: "Edit payee" });
    expect((within(editPayee).getByLabelText("Notes") as HTMLInputElement).value).toBe("monthly");
    await user.click(within(editPayee).getByRole("button", { name: "Save payee" }));
    await screen.findByText("Payee updated.");

    await openTab(user, "Categories");
    await user.click(screen.getByRole("button", { name: "New category" }));
    const categoryDialog = screen.getByRole("dialog", { name: "New category" });
    await user.type(within(categoryDialog).getByLabelText("Name"), "Fuel");
    await user.selectOptions(within(categoryDialog).getByLabelText("Parent category"), "1");
    await user.click(within(categoryDialog).getByRole("button", { name: "Create category" }));
    await screen.findByText("Category created.");
    const fuelRow = await waitFor(() => rowFor("Categories", "Fuel"));
    expect(within(fuelRow).getByText("Utilities")).toBeTruthy();

    await user.click(within(fuelRow).getByRole("button", { name: "Edit Fuel" }));
    const parentSelect = within(
      screen.getByRole("dialog", { name: "Edit category" }),
    ).getByLabelText("Parent category");
    expect(within(parentSelect).queryByRole("option", { name: "Fuel" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save category" }));
    await screen.findByText("Category updated.");
  });

  it("asks for confirmation before deleting and deletes on confirm", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();
    await openTab(user, "Accounts");

    await user.click(
      within(rowFor("Accounts", "Cash Wallet")).getByRole("button", { name: "Delete Cash Wallet" }),
    );
    const confirm = screen.getByRole("dialog", { name: "Delete account?" });
    expect(within(confirm).getByText(/Cash Wallet/)).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rowFor("Accounts", "Cash Wallet")).toBeTruthy();

    await user.click(
      within(rowFor("Accounts", "Cash Wallet")).getByRole("button", { name: "Delete Cash Wallet" }),
    );
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete account?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Account deleted.");
    await waitFor(() =>
      expect(
        within(screen.getByRole("table", { name: "Accounts" })).queryByText("Cash Wallet"),
      ).toBeNull(),
    );
  });

  it("shows user-facing delete-blocked error when account delete throws EntityInUseError", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos({ blockedAccountDeleteIds: [1] })} />);
    await waitForEntitiesReady();
    await openTab(user, "Accounts");

    await user.click(
      within(rowFor("Accounts", "Checking")).getByRole("button", { name: "Delete Checking" }),
    );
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

    await user.click(
      within(rowFor("Payees", "ACME Power LLC")).getByRole("button", {
        name: "Delete ACME Power LLC",
      }),
    );
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete payee?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Payee deleted.");

    await openTab(user, "Categories");
    await user.click(
      within(rowFor("Categories", "Groceries")).getByRole("button", { name: "Delete Groceries" }),
    );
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
    await user.click(
      within(rowFor("Payees", "Acme Power")).getByRole("button", { name: "Archive Acme Power" }),
    );
    await screen.findByText("Payee archived.");
  });

  it("merges payees and archives the source payee", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    const mergeButton = screen.getByRole("button", { name: "Merge payees" });
    expect((mergeButton as HTMLButtonElement).disabled).toBe(true);
    await user.selectOptions(screen.getByLabelText("Survivor"), "1");
    await user.selectOptions(screen.getByLabelText("Source to merge"), "2");
    await user.click(mergeButton);

    await screen.findByText("Payees merged. Reassigned 2 payments and archived the source payee.");
    await waitFor(() =>
      expect(within(rowFor("Payees", "ACME Power LLC")).getByText("Archived")).toBeTruthy(),
    );
    await waitFor(() => {
      expect(
        within(screen.getByLabelText("Survivor")).queryByRole("option", { name: "ACME Power LLC" }),
      ).toBeNull();
      expect(
        within(screen.getByLabelText("Source to merge")).queryByRole("option", {
          name: "ACME Power LLC",
        }),
      ).toBeNull();
    });
  });

  it("shows merge failure message when payee merge throws", async () => {
    const user = userEvent.setup();
    render(
      <EntityManagementPage
        repos={createMockRepos({ mergeFailureMessage: "Cannot merge into an archived payee." })}
      />,
    );
    await waitForEntitiesReady();

    await user.selectOptions(screen.getByLabelText("Survivor"), "1");
    await user.selectOptions(screen.getByLabelText("Source to merge"), "2");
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

  it("keeps Merge payees disabled when survivor and source are the same payee", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await user.selectOptions(screen.getByLabelText("Survivor"), "1");
    await user.selectOptions(screen.getByLabelText("Source to merge"), "1");
    expect(
      (screen.getByRole("button", { name: "Merge payees" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.selectOptions(screen.getByLabelText("Source to merge"), "2");
    expect(
      (screen.getByRole("button", { name: "Merge payees" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("saves a changed default category on a payee and restores it when editing again", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await user.click(screen.getByRole("button", { name: "Edit Acme Power" }));
    const dialog = screen.getByRole("dialog", { name: "Edit payee" });
    const category = within(dialog).getByLabelText("Default category") as HTMLSelectElement;
    expect(category.value).toBe("1");
    await user.selectOptions(category, "2");
    await user.click(within(dialog).getByRole("button", { name: "Save payee" }));
    await screen.findByText("Payee updated.");

    await user.click(screen.getByRole("button", { name: "Edit Acme Power" }));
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
      parent_id: root?.id ?? null,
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
    const table = screen.getByRole("table", { name: "Accounts" });
    expect(within(table).getByRole("columnheader", { name: "Subtype" })).toBeTruthy();
    expect(within(table).queryByRole("columnheader", { name: "Kind" })).toBeNull();
    const cells = (name: string) =>
      within(rowFor("Accounts", name))
        .getAllByRole("cell")
        .map((c) => c.textContent);
    expect(cells("Plain Asset")[1]).toBe("Not set");
    expect(cells("Main Bank")[1]).toBe("Bank");
    expect(cells("Main Card")[1]).toBe("Credit card");
  });

  // Fails if Close or Delete stay enabled on a read-only book.
  it("disables account Close and Delete on a read-only book", async () => {
    const user = userEvent.setup();
    await seed("Read Only Bank", "bank");
    render(<Host onBump={() => {}} readOnly />);
    await showAccounts(user);
    const row = await waitFor(() => rowFor("Accounts", "Read Only Bank"));
    for (const name of ["Close Read Only Bank", "Delete Read Only Bank"]) {
      const button = within(row).getByRole("button", { name }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("title")).toBe("This book is read-only.");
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
    await user.click(
      within(await waitFor(() => rowFor("Accounts", "Announce Bank"))).getByRole("button", {
        name: "Close Announce Bank",
      }),
    );
    await confirmClose(user);
    await screen.findByText("Account closed.");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await user.click(
      within(rowFor("Accounts", "Announce Card")).getByRole("button", {
        name: "Delete Announce Card",
      }),
    );
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete account?" })).getByRole("button", {
        name: "Delete",
      }),
    );
    await screen.findByText("Account deleted.");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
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
    await user.click(
      within(await waitFor(() => rowFor("Accounts", "Other Account"))).getByRole("button", {
        name: "Close Other Account",
      }),
    );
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
    await user.click(
      within(await waitFor(() => rowFor("Accounts", "Wallet Two"))).getByRole("button", {
        name: "Close Wallet Two",
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Close account" });
    expect(dialog.textContent).toMatch(/hidden from lists, keeps its history/);
    await user.click(within(dialog).getByRole("button", { name: "Keep open" }));
    expect(rowFor("Accounts", "Wallet Two")).toBeTruthy();

    await user.click(
      within(rowFor("Accounts", "Wallet Two")).getByRole("button", { name: "Close Wallet Two" }),
    );
    await confirmClose(user);
    await screen.findByText("Account closed.");
    await waitFor(() =>
      expect(
        within(screen.getByRole("table", { name: "Accounts" })).queryByText("Wallet Two"),
      ).toBeNull(),
    );

    await user.click(screen.getByRole("checkbox", { name: "Show closed accounts" }));
    const row = await waitFor(() => rowFor("Accounts", "Wallet Two"));
    expect(within(row).getByText("Closed")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Reopen Wallet Two" }));
    await screen.findByText("Account reopened.");
    await waitFor(() =>
      expect(within(rowFor("Accounts", "Wallet Two")).getByText("Active")).toBeTruthy(),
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
    await user.click(
      within(await waitFor(() => rowFor("Accounts", "Parent Bank"))).getByRole("button", {
        name: "Close Parent Bank",
      }),
    );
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

    await user.click(await screen.findByRole("button", { name: "Close Parent Cat" }));
    await confirmClose(user, "category");
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Close its open subcategories first: Child Cat/,
    );

    await user.click(
      within(rowFor("Categories", "Solo Cat")).getByRole("button", { name: "Close Solo Cat" }),
    );
    await confirmClose(user, "category");
    await screen.findByText("Category closed.");
    await waitFor(() =>
      expect(
        within(screen.getByRole("table", { name: "Categories" })).queryByText("Solo Cat"),
      ).toBeNull(),
    );
    await user.click(screen.getByRole("checkbox", { name: "Show closed categories" }));
    expect(
      within(await waitFor(() => rowFor("Categories", "Solo Cat"))).getByText("Closed"),
    ).toBeTruthy();
    expect((await t.repos.ledger.getAccount(solo.id))?.archived).toBe(true);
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
    await screen.findByRole("cell", { name: "Sample Payee" });
    await user.click(
      within(rowFor("Payees", "Sample Payee")).getByRole("button", { name: "Edit Sample Payee" }),
    );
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
    await user.click(
      within(await waitFor(() => rowFor("Accounts", "Locked Bank"))).getByRole("button", {
        name: "Close Locked Bank",
      }),
    );
    await confirmClose(user);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /^Database is locked by another program/,
    );
  });
});
