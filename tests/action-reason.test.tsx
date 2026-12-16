// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  postTransaction,
  createCustomer,
  createDraft,
  issueInvoice,
  recordManualPayment,
  setDepositAccounts,
} from "../src/core";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { DepositMatchingPage } from "../src/pages/business/DepositMatchingPage";
import { QuickBooksPage } from "../src/pages/QuickBooksPage";
import { EntryRow } from "../src/pages/register/EntryRow";
import { makeBlankDraft } from "../src/pages/register/draft";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;

/**
 * A register opens on the current month. These tests use older dates, so this clicks "Show all
 * dates" as soon as that button is enabled, once per open register (`count` of them).
 */
let showAllEpoch = 0;
afterEach(() => {
  showAllEpoch += 1; // a waiter left over from one test must not click in the next
});

function showAllDatesSoon(count = 1) {
  const epoch = showAllEpoch;
  void waitFor(
    () => {
      if (epoch !== showAllEpoch) return;
      const enabled = screen
        .getAllByRole("button", { name: "Show all dates", hidden: true })
        .filter((b) => !(b as HTMLButtonElement).disabled);
      if (enabled.length < count) throw new Error("Show all dates is not ready");
      enabled.forEach((b) => fireEvent.click(b));
    },
    { timeout: 4000 },
  ).catch(() => {});
}

beforeEach(() => {
  t = openTestDb();
});

afterEach(() => {
  cleanup();
  t.close();
});

/** The element the button's aria-describedby points at. */
function describedBy(button: HTMLElement): HTMLElement | null {
  const id = button.getAttribute("aria-describedby");
  return id === null ? null : document.getElementById(id);
}

describe("Merge payees reason", () => {
  async function setup() {
    await t.repos.payees.insert({ name: "Alpha Supply" });
    await t.repos.payees.insert({ name: "Beta Hardware" });
    render(<EntityManagementPage repos={t.repos} />);
    await screen.findAllByRole("option", { name: "Beta Hardware" }, { timeout: 10_000 });
    return userEvent.setup();
  }

  it(
    "explains each blocked case and clears when the merge is available",
    { timeout: 20_000 },
    async () => {
      const user = await setup();
      const button = screen.getByRole("button", { name: "Merge payees" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(describedBy(button)?.textContent).toBe(
        "Choose the payee to keep and the one to merge into it.",
      );

      await user.selectOptions(screen.getByLabelText("Survivor"), "Alpha Supply");
      expect(describedBy(button)?.textContent).toBe(
        "Choose the payee to keep and the one to merge into it.",
      );
      await user.selectOptions(screen.getByLabelText("Source to merge"), "Alpha Supply");
      expect(describedBy(button)?.textContent).toBe("Choose two different payees.");

      await user.selectOptions(screen.getByLabelText("Source to merge"), "Beta Hardware");
      expect(button.disabled).toBe(false);
      expect(button.hasAttribute("aria-describedby")).toBe(false);
      expect(screen.queryByText("Choose two different payees.")).toBeNull();
    },
  );
});

describe("Link payment reason", () => {
  it("asks for a deposit until one is chosen", async () => {
    const biz = await createBusiness(t.repos, { name: "Acme Studio", payment_terms_days: 30 });
    const cust = await createCustomer(t.repos, {
      business_id: biz.id,
      name: "Alpha Co",
      payer_match: "ALPHA",
    });
    const root = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
        "root_asset",
      ])
    )[0].id;
    const incomeRoot = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
        "root_income",
      ])
    )[0].id;
    const bank = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        "Business Checking",
        "ASSET",
        root,
      ])
    ).lastInsertId;
    const sales = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        "Sales",
        "INCOME",
        incomeRoot,
      ])
    ).lastInsertId;
    await setDepositAccounts(t.repos, biz.id, [bank]);
    const draft = await createDraft(t.repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 40000 },
      ],
    });
    const inv = await issueInvoice(t.repos, draft.id, { issueDate: "2026-01-05" });
    await recordManualPayment(t.repos, inv.id, { amount_cents: 40000, paid_date: "2026-01-21" });
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", ["2026-01-22"]);
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [txn.lastInsertId, bank, 40000, txn.lastInsertId, sales, -40000],
    );

    render(<DepositMatchingPage repos={t.repos} onOpenPage={vi.fn()} />);
    const table = await screen.findByRole("table", { name: "Payments not linked to a deposit" });
    await userEvent.click(within(table).getByRole("button", { name: "Link deposit" }));
    const dialog = await screen.findByRole("dialog");
    const button = within(dialog).getByRole("button", { name: "Link payment" });
    const reason = describedBy(button);
    expect(reason?.textContent).toBe("Choose a deposit to link.");
    expect(dialog.contains(reason)).toBe(true);

    const select = within(dialog).getByLabelText("Deposit") as HTMLSelectElement;
    await userEvent.selectOptions(select, String(txn.lastInsertId));
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    expect(within(dialog).queryByText("Choose a deposit to link.")).toBeNull();
  });
});

describe("QuickBooks review reason and Remove", () => {
  const JOURNAL = [
    ",Cedar Lane Bakery",
    ",Journal",
    ',"March 2026"',
    "",
    ",Trans #,Type,Date,Num,Adj,Name,Memo,Account,Debit,Credit",
    ",7,Check,03/01/2026,1003,,Corner Shop,Display case,Mystery Fixtures,80.00,",
    ",,,,,,Corner Shop,Display case,10100 · Checking,,80.00",
    ",,,,,,,,,80.00,80.00",
    "",
    "TOTAL,,,,,,,,,80.00,80.00",
    "",
  ].join("\n");

  function renderPage() {
    render(
      <QuickBooksPage
        repos={t.repos}
        pickFiles={async () => ["/in/journal.csv"]}
        readFile={async () => ({ name: "journal.csv", kind: "text", text: JOURNAL })}
        backup={async () => {}}
      />,
    );
  }

  it("shows the Remove button as secondary", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    const remove = await screen.findByRole("button", { name: "Remove journal.csv" });
    expect(remove.className).toContain("ui-button--secondary");
    expect(remove.className).not.toContain("ui-button--ghost");
  });

  it("describes the disabled import button with the blocked reason", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    await user.click(screen.getByRole("button", { name: "Review import" }));
    await screen.findByRole("heading", { level: 2, name: "Review import" });
    const button = screen.getByRole("button", { name: /^Back up and import/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(describedBy(button)?.textContent).toMatch(
      /^Choose a type for 2 accounts before importing: .*Mystery Fixtures/,
    );

    await user.selectOptions(screen.getByRole("combobox", { name: "Type for Checking" }), [
      "ASSET",
    ]);
    expect(button.disabled).toBe(true);
    expect(describedBy(button)?.textContent).toMatch(/^Choose a type for 1 account before/);
    await user.selectOptions(screen.getByRole("combobox", { name: "Type for Mystery Fixtures" }), [
      "EXPENSE",
    ]);
    expect(button.disabled).toBe(false);
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    expect(screen.queryByText(/Choose a type for/)).toBeNull();
  });
});

describe("Register Enter button and the imbalance text", () => {
  it("EntryRow puts imbalanceId on the imbalance status only when given", () => {
    const base = {
      prefix: "New" as const,
      draft: { ...makeBlankDraft("2026-01-02"), splitView: true },
      error: null,
      columns: { first: "Deposit", second: "Withdrawal" },
      payeeOptions: [],
      transferOptions: [],
      splitOptions: [],
      placement: "up" as const,
      imbalanceCents: 500,
      imbalanceInvalid: false,
      onChange: () => {},
      onSplitChange: () => {},
      onRemoveSplit: () => {},
      onKeyDown: () => {},
    };
    const props = base;
    const { rerender } = render(
      <table>
        <tbody>
          <EntryRow {...props} />
        </tbody>
      </table>,
    );
    expect(screen.getByTestId("imbalance-new").hasAttribute("id")).toBe(false);
    rerender(
      <table>
        <tbody>
          <EntryRow {...props} imbalanceId="why-imbalance" />
        </tbody>
      </table>,
    );
    expect(screen.getByTestId("imbalance-new").id).toBe("why-imbalance");
  });

  it("points Enter at the imbalance text while the splits are not ready", async () => {
    const root = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
        "root_asset",
      ])
    )[0].id;
    const acct = await t.repos.ledger.insertAccount({
      name: "Checking R",
      type: "ASSET",
      subtype: "bank",
      parent_id: root,
    });
    const user = userEvent.setup();
    function Host() {
      const [v] = useState(0);
      return <RegisterPage key={v} repos={t.repos} initialAccountId={acct.id} />;
    }
    render(<Host />);
    showAllDatesSoon();
    await screen.findByRole("button", { name: "Split" });
    await user.click(screen.getByRole("button", { name: "Split" }));
    const enter = screen.getByRole("button", { name: /^Enter/ });
    // The splits balance, so Enter needs no description.
    expect(enter.hasAttribute("aria-describedby")).toBe(false);

    const amount = await screen.findByLabelText("New split 1 deposit");
    await user.type(amount, "12.34");
    await waitFor(() => {
      const target = describedBy(screen.getByRole("button", { name: /^Enter/ }));
      expect(target?.textContent).toContain("the splits must balance before you can save");
      expect(target?.getAttribute("data-testid")).toBe("imbalance-new");
    });
  });

  it("points Enter at the edit row's imbalance text, and drops it once balanced", async () => {
    const ledger = t.repos.ledger;
    const asset = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
        "root_asset",
      ])
    )[0].id;
    const expense = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
        "root_expense",
      ])
    )[0].id;
    const bank = await ledger.insertAccount({
      name: "Checking R",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset,
    });
    const food = await ledger.insertAccount({
      name: "Groceries R",
      type: "EXPENSE",
      parent_id: expense,
    });
    const tx = await postTransaction(ledger, {
      date: "2020-02-01",
      memo: "Food",
      splits: [
        { account_id: food.id, amount_cents: 3000 },
        { account_id: bank.id, amount_cents: -3000 },
      ],
    });
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={bank.id} />);
    showAllDatesSoon();
    const row = (await screen.findByTestId(`balance-${tx.id}`)).closest("tr") as HTMLElement;
    await user.click(row);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Split" }));
    const amount = (await screen.findByLabelText("Edit split 1 withdrawal")) as HTMLInputElement;
    expect(amount.value).toBe("30.00");
    await user.clear(amount);
    await user.type(amount, "31.00");
    await waitFor(() => {
      const target = describedBy(screen.getByRole("button", { name: /^Enter/ }));
      expect(target?.getAttribute("data-testid")).toBe("imbalance-edit");
      expect(target?.textContent).toContain("the splits must balance before you can save");
    });
    await user.clear(amount);
    await user.type(amount, "30.00");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Enter/ }).hasAttribute("aria-describedby")).toBe(
        false,
      ),
    );
  });
});
