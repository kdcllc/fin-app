// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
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
            "Cannot delete this account because payment history references it. Archive the account instead.",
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
    expect(screen.getByRole("status").textContent).toContain("Refreshing entities");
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

  it("supports create/edit flow for accounts in a dialog", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();
    await openTab(user, "Accounts");

    await user.click(screen.getByRole("button", { name: "New account" }));
    const dialog = screen.getByRole("dialog", { name: "New account" });
    await user.type(within(dialog).getByLabelText("Name"), "Travel Card");
    await user.selectOptions(within(dialog).getByLabelText("Kind"), "credit");
    await user.type(within(dialog).getByLabelText("Last 4 (optional)"), "1111");
    await user.click(within(dialog).getByRole("button", { name: "Create account" }));

    await screen.findByText("Account created.");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const accountRow = await waitFor(() => rowFor("Accounts", "Travel Card"));
    expect(within(accountRow).getByText("credit")).toBeTruthy();

    await user.click(within(accountRow).getByRole("button", { name: "Edit Travel Card" }));
    const editDialog = screen.getByRole("dialog", { name: "Edit account" });
    const last4Input = within(editDialog).getByLabelText("Last 4 (optional)") as HTMLInputElement;
    expect(last4Input.value).toBe("1111");
    await user.clear(last4Input);
    await user.type(last4Input, "2222");
    await user.click(within(editDialog).getByRole("button", { name: "Save account" }));

    await screen.findByText("Account updated.");
    await user.click(
      within(await waitFor(() => rowFor("Accounts", "Travel Card"))).getByRole("button", {
        name: "Edit Travel Card",
      }),
    );
    expect(
      (within(screen.getByRole("dialog")).getByLabelText("Last 4 (optional)") as HTMLInputElement)
        .value,
    ).toBe("2222");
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

  it("keeps the dialog open and shows the error when saving fails", async () => {
    const user = userEvent.setup();
    const repos = createMockRepos();
    repos.accounts.insert = async () => {
      throw new Error("Account name is required.");
    };
    render(<EntityManagementPage repos={repos} />);
    await waitForEntitiesReady();
    await openTab(user, "Accounts");

    await user.click(screen.getByRole("button", { name: "New account" }));
    const dialog = screen.getByRole("dialog", { name: "New account" });
    await user.click(within(dialog).getByRole("button", { name: "Create account" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Account name is required.",
    );
    expect(screen.getByRole("dialog", { name: "New account" })).toBeTruthy();
  });

  it("archives an account and hides it from the default account picker", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={createMockRepos()} />);
    await waitForEntitiesReady();

    await user.click(screen.getByRole("button", { name: "New payee" }));
    const picker = within(screen.getByRole("dialog")).getByLabelText("Default account");
    expect(within(picker).getByRole("option", { name: "Cash Wallet" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await openTab(user, "Accounts");
    await user.click(
      within(rowFor("Accounts", "Cash Wallet")).getByRole("button", {
        name: "Archive Cash Wallet",
      }),
    );

    await screen.findByText("Account archived.");
    await waitFor(() =>
      expect(within(rowFor("Accounts", "Cash Wallet")).getByText("Archived")).toBeTruthy(),
    );
    expect(
      within(rowFor("Accounts", "Cash Wallet")).queryByRole("button", { name: /^Archive/ }),
    ).toBeNull();

    await openTab(user, "Payees");
    await user.click(screen.getByRole("button", { name: "New payee" }));
    const refreshed = within(screen.getByRole("dialog")).getByLabelText("Default account");
    expect(within(refreshed).queryByRole("option", { name: "Cash Wallet" })).toBeNull();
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
      "Cannot delete this account because payment history references it. Archive the account instead.",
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
      within(rowFor("Categories", "Groceries")).getByRole("button", { name: "Archive Groceries" }),
    );
    await screen.findByText("Category archived.");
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

  it("shows the database-locked message when the book is locked", async () => {
    const user = userEvent.setup();
    const repos = createMockRepos();
    repos.accounts.archive = async () => {
      throw new DatabaseLockedError("database is locked");
    };
    render(<EntityManagementPage repos={repos} />);
    await waitForEntitiesReady();
    await openTab(user, "Accounts");

    await user.click(
      within(rowFor("Accounts", "Checking")).getByRole("button", { name: "Archive Checking" }),
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /^Database is locked by another program/,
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
