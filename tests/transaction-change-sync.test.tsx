// @vitest-environment jsdom
/**
 * Pages stay mounted behind one change provider and never re-mount: a transaction written on
 * one page shows on the others, announces exactly once, and the register refuses a stale save.
 */
import React, { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  deleteTransaction,
  formatLocalIsoDate,
  stageChangeSet,
  updateTransaction,
  type LedgerAccount,
  type Payee,
  type Transaction,
} from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { RegisterPage } from "../src/pages/RegisterPage";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { BillsGridPage } from "../src/pages/BillsGridPage";
import { ReconcilePage } from "../src/pages/ReconcilePage";
import { ProposalsPage } from "../src/pages/ProposalsPage";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { openTestDb, type TestDb } from "./support/test-db";

type User = ReturnType<typeof userEvent.setup>;

let t: TestDb;
let checking: LedgerAccount;
let utilities: LedgerAccount;
let water: LedgerAccount;
let payee: Payee;
let seeded: Transaction;
let versionNow = 0;
let notifyNow: () => void = () => {};
const today = formatLocalIsoDate(new Date());
const year = Number(today.slice(0, 4));

beforeEach(async () => {
  window.localStorage.clear();
  window.localStorage.setItem("finapp.bills.statusFilter", "[]"); // these tests cover other grid behavior
  window.localStorage.setItem("finapp.bills.showAll", "true");
  t = openTestDb();
  const bank = await t.repos.accounts.insert({ name: "Sync Checking", kind: "checking" });
  const cat = await t.repos.categories.insert({ name: "Sync Utilities" });
  await t.repos.categories.insert({ name: "Sync Water" });
  payee = await t.repos.payees.insert({
    name: "Sync Power Co",
    default_account_id: bank.id,
    default_category_id: cat.id,
  });
  const created = await t.repos.payments.insert({
    payee_id: payee.id,
    account_id: bank.id,
    category_id: cat.id,
    date: today,
    amount_cents: 4321,
    memo: "first memo",
    source: "manual",
  });
  const accounts = await t.repos.ledger.listAccounts();
  checking = accounts.find((a) => a.name === "Sync Checking")!;
  utilities = accounts.find((a) => a.name === "Sync Utilities")!;
  water = accounts.find((a) => a.name === "Sync Water")!;
  seeded = (await t.repos.ledger.getTransaction(created.id))!;
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  t.close();
});

/** Provider that exposes the version it hands out, so a test can count announcements. */
function Provider({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    versionNow = version;
  }, [version]);
  useEffect(() => {
    notifyNow = () => setVersion((n) => n + 1);
  }, []);
  return (
    <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
      {children}
    </AccountChangesContext.Provider>
  );
}

function mountAll() {
  render(
    <Provider>
      <div data-testid="reg">
        <RegisterPage repos={t.repos} initialAccountId={checking.id} />
      </div>
      <div data-testid="pay">
        <PaymentsPage repos={t.repos} />
      </div>
      <div data-testid="bills">
        <BillsGridPage repos={t.repos} initialYear={year} />
      </div>
    </Provider>,
  );
}

const reg = () => within(screen.getByTestId("reg"));
const pay = () => within(screen.getByTestId("pay"));
const bills = () => within(screen.getByTestId("bills"));

async function ready() {
  await reg().findByTestId(`balance-${seeded.id}`);
  await pay().findByText("first memo");
}

async function openRegisterEdit(user: User) {
  const row = document.querySelector(`tr[data-transaction-id="${seeded.id}"]`) as HTMLElement;
  await user.click(within(row).getByText(seeded.date));
  await user.click(reg().getByRole("button", { name: "Edit" }));
  return (await reg().findByLabelText("Edit memo")) as HTMLInputElement;
}

async function typeMemo(user: User, field: HTMLInputElement, text: string) {
  await user.clear(field);
  await user.type(field, text);
}

describe("register and payments stay in step while both are mounted", () => {
  // Fails if a register save is not announced or Payments ignores the announcement.
  it("a register save shows in Payments, announced once", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const before = versionNow;
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "register memo{Enter}");
    await pay().findByText("register memo");
    expect(versionNow).toBe(before + 1);
    expect(reg().queryByRole("alert")).toBeNull();
  });

  // Fails if a register delete is not announced.
  it("a register delete removes the payment and the bills line", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    await waitFor(() => expect(bills().getAllByText("$43.21").length).toBeGreaterThan(0));
    const before = versionNow;
    const row = document.querySelector(`tr[data-transaction-id="${seeded.id}"]`) as HTMLElement;
    await user.click(within(row).getByText(seeded.date));
    await user.click(reg().getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(pay().queryByText("first memo")).toBeNull());
    await waitFor(() => expect(bills().queryAllByText("$43.21")).toHaveLength(0));
    expect(versionNow).toBe(before + 1);
  });

  // Fails if a Payments save is not announced to Register and Bills.
  it("a Payments save shows in Register and Bills, announced once", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const before = versionNow;
    await user.click(pay().getByRole("button", { name: "Edit" }));
    const amount = await pay().findByLabelText("Withdrawal");
    await user.clear(amount);
    await user.type(amount, "50.00");
    await user.click(pay().getByRole("button", { name: "Save transaction" }));
    await pay().findByText("Payment updated.");
    await waitFor(() => expect(reg().getAllByText("$50.00").length).toBeGreaterThan(0));
    await waitFor(() => expect(bills().getAllByText("$50.00").length).toBeGreaterThan(0));
    expect(versionNow).toBe(before + 1);
  });

  // Fails if a Payments delete is not announced to Register and Bills.
  it("a Payments delete removes the row from Register and Bills, announced once", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const before = versionNow;
    await user.click(pay().getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Delete payment" }));
    await pay().findByText("Payment deleted.");
    await waitFor(() =>
      expect(document.querySelector(`tr[data-transaction-id="${seeded.id}"]`)).toBeNull(),
    );
    await waitFor(() => expect(bills().queryAllByText("$43.21")).toHaveLength(0));
    expect(versionNow).toBe(before + 1);
  });

  // Fails if Payments keeps a checked id whose payment another page deleted.
  it("drops a checked payment that another page deleted", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    await user.click(pay().getByRole("checkbox", { name: /Select payment on/ }));
    expect(pay().getByText(/1 selected|1 payment selected/i)).toBeTruthy();
    const row = document.querySelector(`tr[data-transaction-id="${seeded.id}"]`) as HTMLElement;
    await user.click(within(row).getByText(seeded.date));
    await user.click(reg().getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(pay().queryByText("first memo")).toBeNull());
    expect(pay().queryByText(/1 selected|1 payment selected/i)).toBeNull();
  });

  // Fails if a Bills delete is not announced to Payments.
  it("a Bills delete removes the payment, announced once", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const before = versionNow;
    const month = new Date().toLocaleString("en-US", { month: "long" });
    await user.click(
      await bills().findByRole("button", { name: `Open Sync Power Co ${month} ${year}` }),
    );
    const item = (await bills().findAllByRole("listitem")).find((li) =>
      li.textContent?.includes("$43.21"),
    )!;
    await user.click(within(item).getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Delete payment" }));
    await waitFor(() => expect(pay().queryByText("first memo")).toBeNull());
    expect(versionNow).toBe(before + 1);
  });

  // Fails if a write that throws still announces.
  it("a failed register save does not announce", async () => {
    const user = userEvent.setup();
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        if (prop === "replaceTransaction") return () => Promise.reject(new Error("write boom"));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    render(
      <Provider>
        <div data-testid="reg">
          <RegisterPage repos={{ ...t.repos, ledger }} initialAccountId={checking.id} />
        </div>
      </Provider>,
    );
    await reg().findByTestId(`balance-${seeded.id}`);
    const before = versionNow;
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "never saved{Enter}");
    await reg().findByText(/write boom/);
    expect(versionNow).toBe(before);
  });
});

describe("register edit conflict", () => {
  async function outsideCategoryChange() {
    await updateTransaction(t.repos.ledger, seeded.id, {
      date: seeded.date,
      payee_id: seeded.payee_id,
      memo: seeded.memo,
      splits: [
        { account_id: water.id, amount_cents: 4321 },
        { account_id: checking.id, amount_cents: -4321 },
      ],
    });
  }

  // Fails if a stale edit overwrites, loses the typed text, creates the payee or hides Reload.
  it("keeps the typed text, writes nothing, creates no payee, and Reload then Save works", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "typed over");
    const payeeField = reg().getByLabelText("Edit description") as HTMLInputElement;
    await user.clear(payeeField);
    await user.type(payeeField, "Brand New Payee");
    await outsideCategoryChange();
    const stored = await t.repos.ledger.getTransaction(seeded.id);
    const payeesBefore = (await t.repos.payees.list({ includeArchived: true })).length;
    await user.click(reg().getByRole("button", { name: /Enter/ }));
    await reg().findByText("This transaction was changed somewhere else.");
    expect((reg().getByLabelText("Edit memo") as HTMLInputElement).value).toBe("typed over");
    expect(await t.repos.ledger.getTransaction(seeded.id)).toEqual(stored);
    expect((await t.repos.payees.list({ includeArchived: true })).length).toBe(payeesBefore);

    await user.click(reg().getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect((reg().getByLabelText("Edit memo") as HTMLInputElement).value).toBe("first memo"),
    );
    expect(reg().queryByText("This transaction was changed somewhere else.")).toBeNull();
    await typeMemo(
      user,
      reg().getByLabelText("Edit memo") as HTMLInputElement,
      "after reload{Enter}",
    );
    await pay().findByText("after reload");
    expect((await t.repos.ledger.getTransaction(seeded.id))?.memo).toBe("after reload");
  });

  // Fails if a delete overwrites a changed transaction or hides the sentence.
  it("a stale delete says so, deletes nothing and reloads", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const row = document.querySelector(`tr[data-transaction-id="${seeded.id}"]`) as HTMLElement;
    await user.click(within(row).getByText(seeded.date));
    await outsideCategoryChange();
    await user.click(reg().getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Confirm delete" }));
    await reg().findByText("This transaction was changed somewhere else.");
    expect(await t.repos.ledger.getTransaction(seeded.id)).not.toBeNull();
  });

  async function lockSeeded() {
    await t.db.execute(
      "UPDATE splits SET reconcile_state = 'y' WHERE transaction_id = ? AND account_id = ?",
      [seeded.id, checking.id],
    );
  }

  async function unreconcileInEdit(user: User) {
    await user.click(
      await reg().findByRole("button", {
        name: "Need to change the amount or date? Un-reconcile",
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Confirm un-reconcile" }));
    await reg().findByText("Transaction un-reconciled.");
  }

  // Fails if the page's own un-reconcile makes its snapshot stale.
  it("an own un-reconcile during an edit gives no conflict", async () => {
    const user = userEvent.setup();
    await lockSeeded();
    mountAll();
    await ready();
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "after unlock");
    await unreconcileInEdit(user);
    await user.click(reg().getByRole("button", { name: /Enter/ }));
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(seeded.id))?.memo).toBe("after unlock"),
    );
    expect(reg().queryByText("This transaction was changed somewhere else.")).toBeNull();
  });

  // Fails if patching the snapshot for an un-reconcile also hides an outside category change.
  it("an outside category change before an own un-reconcile still conflicts", async () => {
    const user = userEvent.setup();
    await lockSeeded();
    mountAll();
    await ready();
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "should not save");
    await t.db.execute(
      "UPDATE splits SET account_id = ? WHERE transaction_id = ? AND account_id <> ?",
      [water.id, seeded.id, checking.id],
    );
    await unreconcileInEdit(user);
    await user.click(reg().getByRole("button", { name: /Enter/ }));
    await reg().findByText("This transaction was changed somewhere else.");
    expect((await t.repos.ledger.getTransaction(seeded.id))?.memo).toBe("first memo");
  });
});

describe("reconcile follows the book", () => {
  // Fails if Reconcile ignores a change made on another page, or loses the typed statement.
  it("reloads candidates on an outside change and keeps the typed statement", async () => {
    const user = userEvent.setup();
    render(
      <Provider>
        <div data-testid="rec">
          <ReconcilePage repos={t.repos} accountId={checking.id} onClose={() => {}} />
        </div>
        <div data-testid="reg">
          <RegisterPage repos={t.repos} initialAccountId={checking.id} />
        </div>
      </Provider>,
    );
    const rec = within(screen.getByTestId("rec"));
    const dateField = (await rec.findByLabelText("Statement date")) as HTMLInputElement;
    const balance = rec.getByLabelText(
      /Statement ending balance|Ending balance/i,
    ) as HTMLInputElement;
    await user.clear(balance);
    await user.type(balance, "12.34");
    await user.click(rec.getByRole("button", { name: "Start" }));
    await rec.findByText("first memo");
    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: (await t.repos.accounts.list()).find((a) => a.name === "Sync Checking")!.id,
      category_id: null,
      date: today,
      amount_cents: 999,
      memo: "arrived later",
      source: "manual",
    });
    expect(rec.queryByText("arrived later")).toBeNull();
    await user.click(reg().getByRole("button", { name: "Show all dates" }).closest("button")!);
    // Another page announces a change (a register save).
    const row = document.querySelector(`tr[data-transaction-id="${seeded.id}"]`) as HTMLElement;
    await user.click(within(row).getByText(seeded.date));
    await user.click(reg().getByRole("button", { name: "Edit" }));
    const memo = (await reg().findByLabelText("Edit memo")) as HTMLInputElement;
    await typeMemo(user, memo, "poke{Enter}");
    await rec.findByText("arrived later");
    expect(balance.value).toBe("12.34");
    expect(dateField.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    void utilities;
  });
});

describe("an open edit survives outside changes", () => {
  // Fails if Reload drops a payee this page had not loaded (Save would then store none).
  it("Reload keeps a payee created elsewhere, and Save stores it", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "typed text");
    const late = await t.repos.payees.insert({ name: "Sync Late Payee" });
    await updateTransaction(t.repos.ledger, seeded.id, {
      date: seeded.date,
      payee_id: late.id,
      memo: seeded.memo,
      splits: [
        { account_id: utilities.id, amount_cents: 4321 },
        { account_id: checking.id, amount_cents: -4321 },
      ],
    });
    // No announcement: this page has not seen the new payee.

    await user.click(reg().getByRole("button", { name: /Enter/ }));
    await reg().findByText("This transaction was changed somewhere else.");
    await user.click(reg().getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect((reg().getByLabelText("Edit description") as HTMLInputElement).value).toBe(
        "Sync Late Payee",
      ),
    );
    await typeMemo(
      user,
      reg().getByLabelText("Edit memo") as HTMLInputElement,
      "after reload{Enter}",
    );
    await waitFor(async () =>
      expect((await t.repos.ledger.getTransaction(seeded.id))?.memo).toBe("after reload"),
    );
    expect((await t.repos.ledger.getTransaction(seeded.id))?.payee_id).toBe(late.id);
  });

  // Fails if an outside delete makes the typed text vanish or disables Enter.
  it("an outside delete keeps the typed text and Save says it no longer exists", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "typed text");
    await deleteTransaction(t.repos.ledger, seeded.id);
    act(() => notifyNow());
    await waitFor(() => expect(pay().queryByText("first memo")).toBeNull());
    expect((reg().getByLabelText("Edit memo") as HTMLInputElement).value).toBe("typed text");
    const enter = reg().getByRole("button", { name: /Enter/ }) as HTMLButtonElement;
    expect(enter.disabled).toBe(false);
    await user.click(enter);
    await reg().findByText("That transaction no longer exists.");
    expect((reg().getByLabelText("Edit memo") as HTMLInputElement).value).toBe("typed text");
  });

  // Fails if Delete during an edit compares against the reloaded row, not the edit's snapshot.
  it("Delete during an edit that changed elsewhere reports the conflict", async () => {
    const user = userEvent.setup();
    mountAll();
    await ready();
    const memo = await openRegisterEdit(user);
    await typeMemo(user, memo, "typed text");
    await updateTransaction(t.repos.ledger, seeded.id, {
      date: seeded.date,
      payee_id: seeded.payee_id,
      memo: seeded.memo,
      splits: [
        { account_id: utilities.id, amount_cents: 5000 },
        { account_id: checking.id, amount_cents: -5000 },
      ],
    });
    act(() => notifyNow());
    await waitFor(() => expect(pay().getAllByText("$50.00").length).toBeGreaterThan(0));
    await user.click(reg().getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Confirm delete" }));
    await reg().findByText("This transaction was changed somewhere else.");
    expect(await t.repos.ledger.getTransaction(seeded.id)).not.toBeNull();
  });
});

describe("other writers announce once, and only on success", () => {
  // Fails if a Reconcile tick is not announced, or announces twice.
  it("a Reconcile tick announces once", async () => {
    const user = userEvent.setup();
    render(
      <Provider>
        <ReconcilePage repos={t.repos} accountId={checking.id} onClose={() => {}} />
      </Provider>,
    );
    const balance = await screen.findByLabelText("Ending balance");
    await user.clear(balance);
    await user.type(balance, "43.21");
    await user.click(screen.getByRole("button", { name: "Start" }));
    await screen.findByText("first memo");
    const before = versionNow;
    await user.click(screen.getByRole("checkbox", { name: /^Clear / }));
    await waitFor(() => expect(versionNow).toBe(before + 1));
  });

  async function stageOne() {
    return stageChangeSet(t.repos, {
      title: "Sync memos",
      origin: "agent",
      conversation_id: null,
      items: [
        {
          kind: "edit_transaction_memo",
          transaction_id: seeded.id,
          split_index: null,
          account_id: null,
          before: { memo: "first memo" },
          after: { memo: "proposed memo" },
        },
      ],
    });
  }

  // Fails if a Proposals commit is not announced, or a stale one is.
  it("a Proposals commit announces once; a stale commit does not", async () => {
    const user = userEvent.setup();
    await stageOne();
    render(
      <Provider>
        <div data-testid="reg">
          <RegisterPage repos={t.repos} initialAccountId={checking.id} />
        </div>
        <div data-testid="prop">
          <ProposalsPage repos={t.repos} focusChangeSetId={null} />
        </div>
      </Provider>,
    );
    const prop = within(screen.getByTestId("prop"));
    await prop.findByRole("button", { name: "Accept all" });
    // Changed elsewhere first: the commit is refused and nothing is announced.
    await t.db.execute("UPDATE transactions SET memo = 'moved on' WHERE id = ?", [seeded.id]);
    const before = versionNow;
    await user.click(prop.getByRole("button", { name: "Accept all" }));
    await user.click(prop.getByRole("button", { name: "Commit accepted" }));
    await prop.findByRole("alert");
    expect(versionNow).toBe(before);
    await t.db.execute("UPDATE transactions SET memo = 'first memo' WHERE id = ?", [seeded.id]);
    await user.click(prop.getByRole("button", { name: "Commit accepted" }));
    await prop.findByText(/Applied 1 change/);
    expect(versionNow).toBe(before + 1);
    // The register, mounted all along, shows the committed memo.
    await waitFor(() => expect(reg().getAllByText("proposed memo").length).toBeGreaterThan(0));
  });

  // Fails if a payee merge is not announced.
  it("a payee merge announces once", async () => {
    const user = userEvent.setup();
    await t.repos.payees.insert({ name: "Sync Other Payee" });
    render(
      <Provider>
        <EntityManagementPage repos={t.repos} />
      </Provider>,
    );
    await screen.findByRole("option", { name: "Sync Power Co" }, { timeout: 10_000 });
    const before = versionNow;
    await user.click(screen.getByRole("option", { name: "Sync Power Co" }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Merge into another payee" }));
    const dialog = screen.getByRole("dialog", { name: "Merge payee" });
    const other = (await t.repos.payees.list()).find((p) => p.name === "Sync Other Payee")!;
    await user.selectOptions(within(dialog).getByLabelText("Merge into"), String(other.id));
    await user.click(within(dialog).getByRole("button", { name: "Merge payees" }));
    await screen.findByText(/Payees merged\./);
    expect(versionNow).toBe(before + 1);
  });

  // Fails if finishing a reconcile is not announced, or announces twice.
  it("a Reconcile finish announces once", async () => {
    const user = userEvent.setup();
    render(
      <Provider>
        <ReconcilePage repos={t.repos} accountId={checking.id} onClose={() => {}} />
      </Provider>,
    );
    const balance = await screen.findByLabelText("Ending balance");
    await user.clear(balance);
    await user.type(balance, "-43.21");
    await user.click(screen.getByRole("button", { name: "Start" }));
    await user.click(await screen.findByRole("checkbox", { name: /^Clear / }));
    const finish = screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement;
    await waitFor(() => expect(finish.disabled).toBe(false));
    const before = versionNow;
    await user.click(finish);
    await screen.findByText(/Reconciled 1 transaction/);
    expect(versionNow).toBe(before + 1);
  });

  // Fails if a payee merge that throws still announces.
  it("a failed payee merge does not announce", async () => {
    const user = userEvent.setup();
    await t.repos.payees.insert({ name: "Sync Other Payee" });
    const payees = new Proxy(t.repos.payees, {
      get(target, prop, receiver) {
        if (prop === "merge") return () => Promise.reject(new Error("merge boom"));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    render(
      <Provider>
        <EntityManagementPage repos={{ ...t.repos, payees }} />
      </Provider>,
    );
    await screen.findByRole("option", { name: "Sync Power Co" }, { timeout: 10_000 });
    const before = versionNow;
    await user.click(screen.getByRole("option", { name: "Sync Power Co" }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Merge into another payee" }));
    const dialog = screen.getByRole("dialog", { name: "Merge payee" });
    const other = (await t.repos.payees.list()).find((p) => p.name === "Sync Other Payee")!;
    await user.selectOptions(within(dialog).getByLabelText("Merge into"), String(other.id));
    await user.click(within(dialog).getByRole("button", { name: "Merge payees" }));
    await screen.findByText(/merge boom/);
    expect(versionNow).toBe(before);
  });
});
