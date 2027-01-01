// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  deleteTransaction,
  formatLocalIsoDate,
  getRegister,
  listHistory,
  postTransaction,
  type LedgerAccount,
} from "../src/core";
import { ReconcilePage } from "../src/pages/ReconcilePage";

const attach = vi.hoisted(() => ({ open: vi.fn(), storeStatementFile: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: attach.open, save: vi.fn() }));
vi.mock("../src/statement-library", () => ({
  storeStatementFile: attach.storeStatementFile,
  revealStatementFile: vi.fn(),
}));
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let onClose: Mock<ComponentProps<typeof ReconcilePage>["onClose"]>;

async function sys(role: "root_asset" | "root_liability" | "root_expense" | "opening_balances") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  t = openTestDb();
  onClose = vi.fn();
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card Q",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
  const groceries = await ledger.insertAccount({
    name: "Groceries Q",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  const equity = (await sys("opening_balances")).id;
  const store = await t.repos.payees.insert({ name: "Corner Store" });
  await postTransaction(ledger, {
    date: "2020-01-02",
    memo: "Opening",
    splits: [
      { account_id: checking.id, amount_cents: 50000 },
      { account_id: equity, amount_cents: -50000 },
    ],
  });
  await postTransaction(ledger, {
    date: "2020-02-01",
    payee_id: store.id,
    memo: "Food",
    splits: [
      { account_id: groceries.id, amount_cents: 3000 },
      { account_id: checking.id, amount_cents: -3000 },
    ],
  });
  await postTransaction(ledger, {
    date: "2020-06-01",
    memo: "Later food",
    splits: [
      { account_id: groceries.id, amount_cents: 1000 },
      { account_id: checking.id, amount_cents: -1000 },
    ],
  });
  await postTransaction(ledger, {
    date: "2020-02-05",
    memo: "Card food",
    splits: [
      { account_id: groceries.id, amount_cents: 4000 },
      { account_id: card.id, amount_cents: -4000 },
    ],
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

function renderPage(accountId: number) {
  return render(<ReconcilePage repos={t.repos} accountId={accountId} onClose={onClose} />);
}

async function start(
  user: ReturnType<typeof userEvent.setup>,
  date: string,
  balance: string,
  label = "Start",
) {
  fireEvent.change(await screen.findByLabelText("Statement date"), { target: { value: date } });
  const input = screen.getByLabelText("Ending balance");
  await user.clear(input);
  await user.type(input, balance);
  await user.click(screen.getByRole("button", { name: label }));
}

const difference = () => screen.getByTestId("reconcile-difference").textContent;

describe("ReconcilePage", () => {
  it("starts a reconciliation and lists candidates in natural sign", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    expect(await screen.findByText("Checking Q")).toBeTruthy();
    await start(user, "2020-02-15", "470.00");
    await screen.findByLabelText(/Clear 2020-01-02/);
    expect(screen.getByLabelText(/Clear 2020-02-01 Corner Store/)).toBeTruthy();
    expect(screen.getByText("$500.00")).toBeTruthy();
    expect(screen.getByText("-$30.00")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
    expect(screen.queryByLabelText(/Clear 2020-06-01/)).toBeNull();
  });

  it("ticking changes the difference; Finish enabled only at zero; finishing records history", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await start(user, "2020-02-15", "470.00");
    const opening = await screen.findByLabelText(/Clear 2020-01-02/);
    await waitFor(() => expect(difference()).toBe("$470.00"));
    const finishBtn = screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement;
    expect(finishBtn.disabled).toBe(true);

    await user.click(opening);
    await waitFor(() => expect(difference()).toBe("-$30.00"));
    expect(finishBtn.disabled).toBe(true);

    await user.click(screen.getByLabelText(/Clear 2020-02-01/));
    await waitFor(() => expect(difference()).toBe("$0.00"));
    await waitFor(() => expect(finishBtn.disabled).toBe(false));

    await user.click(finishBtn);
    await screen.findByText("Reconciled 2 transactions");
    const history = await listHistory(t.repos.ledger, checking.id);
    expect(history).toHaveLength(1);
    expect(history[0].split_count).toBe(2);
    expect(screen.getByText("2020-02-15")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(onClose).toHaveBeenCalledWith(checking.id);
  });

  it("Save and close then reopening resumes with ticks kept", async () => {
    const user = userEvent.setup();
    const first = renderPage(checking.id);
    await start(user, "2020-02-15", "470.00");
    await user.click(await screen.findByLabelText(/Clear 2020-01-02/));
    await waitFor(() => expect(difference()).toBe("-$30.00"));
    await user.click(screen.getByRole("button", { name: "Save and close" }));
    expect(onClose).toHaveBeenCalledWith(checking.id);
    first.unmount();

    renderPage(checking.id);
    const box = (await screen.findByLabelText(/Clear 2020-01-02/)) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect((screen.getByLabelText("Statement date") as HTMLInputElement).value).toBe("2020-02-15");
    expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("470.00");
    await waitFor(() => expect(difference()).toBe("-$30.00"));
  });

  it("later toggle shows a disabled later-dated row that never changes the difference", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await start(user, "2020-02-15", "470.00");
    await screen.findByLabelText(/Clear 2020-01-02/);
    await waitFor(() => expect(difference()).toBe("$470.00"));
    expect(screen.queryByLabelText(/Clear 2020-06-01/)).toBeNull();

    await user.click(screen.getByLabelText("Show transactions after the statement date"));
    const later = (await screen.findByLabelText(/Clear 2020-06-01/)) as HTMLInputElement;
    expect(later.disabled).toBe(true);
    expect(screen.getByText(/after statement date/)).toBeTruthy();
    await user.click(later);
    expect(difference()).toBe("$470.00");
  });

  it("handles a LIABILITY account in natural sign", async () => {
    const user = userEvent.setup();
    renderPage(card.id);
    await start(user, "2020-02-28", "40.00");
    const box = await screen.findByLabelText(/Clear 2020-02-05/);
    expect(
      within(screen.getByRole("table", { name: "Transactions to reconcile" })).getByText("$40.00"),
    ).toBeTruthy();
    await waitFor(() => expect(difference()).toBe("$40.00"));
    await user.click(box);
    await waitFor(() => expect(difference()).toBe("$0.00"));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
  });

  it("shows errors in an alert for a non-reconcilable account", async () => {
    const user = userEvent.setup();
    const root = await sys("root_asset");
    renderPage(root.id);
    await start(user, "2020-02-15", "1.00");
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot be reconciled/);
  });

  it("shows $ amounts: difference, candidate amounts and history ending balance", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await start(user, "2020-02-15", "470.00");
    await screen.findByLabelText(/Clear 2020-01-02/);
    await waitFor(() => expect(difference()).toMatch(/^-?\$[\d,]+\.\d{2}$/));
    expect(screen.getByTestId("reconcile-starting").textContent).toBe("$0.00");
    await user.click(screen.getByLabelText(/Clear 2020-01-02/));
    await user.click(screen.getByLabelText(/Clear 2020-02-01/));
    await waitFor(() => expect(difference()).toBe("$0.00"));
    expect(screen.getByTestId("reconcile-cleared").textContent).toBe("$470.00");
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    await user.click(screen.getByRole("button", { name: "Finish" }));
    await screen.findByText("Reconciled 2 transactions");
    const cells = within(document.querySelector(".reconcile-history") as HTMLElement)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(cells).toEqual(["2020-02-15", "$470.00", "2 transactions"]);
  });

  it("resets the form after Finish and keeps the success line; singular history count", async () => {
    const user = userEvent.setup();
    renderPage(card.id);
    await start(user, "2020-02-28", "40.00");
    await user.click(await screen.findByLabelText(/Clear 2020-02-05/));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    await user.click(screen.getByRole("button", { name: "Finish" }));
    expect((await screen.findByRole("status")).textContent).toBe("Reconciled 1 transaction");
    expect((screen.getByLabelText("Statement date") as HTMLInputElement).value).toBe(
      formatLocalIsoDate(new Date()),
    );
    expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("button", { name: "Finish" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
    const cells = within(document.querySelector(".reconcile-history") as HTMLElement)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(cells).toEqual(["2020-02-28", "$40.00", "1 transaction"]);
  });

  it("shows splits for a pre-0.5.1 history row without a transaction count", async () => {
    const user = userEvent.setup();
    renderPage(card.id);
    await start(user, "2020-02-28", "40.00");
    await user.click(await screen.findByLabelText(/Clear 2020-02-05/));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    await user.click(screen.getByRole("button", { name: "Finish" }));
    await screen.findByText("Reconciled 1 transaction");
    cleanup();
    await t.db.execute("UPDATE reconciliations SET transaction_count = NULL");
    renderPage(card.id);
    await screen.findByText("1 split");
    cleanup();
    await t.db.execute("UPDATE reconciliations SET split_count = 3");
    renderPage(card.id);
    await screen.findByText("3 splits");
  });

  it("shows the nothing-to-reconcile refusal verbatim", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await start(user, "2020-02-15", "0.00");
    await waitFor(() => expect(difference()).toBe("$0.00"));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    await user.click(screen.getByRole("button", { name: "Finish" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Nothing to reconcile: no cleared transactions on or before 2020-02-15.",
    );
  });

  it("shows the not-found message and reloads candidates when a transaction was deleted elsewhere", async () => {
    const user = userEvent.setup();
    renderPage(checking.id);
    await start(user, "2020-02-15", "470.00");
    const box = await screen.findByLabelText(/Clear 2020-02-01 Corner Store/);
    const food = (await getRegister(t.repos.ledger, checking.id)).find((r) => r.memo === "Food");
    await deleteTransaction(t.repos.ledger, food!.transaction_id);
    await user.click(box);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That transaction no longer exists. Refresh and try again.",
    );
    await waitFor(() => expect(screen.queryByLabelText(/Clear 2020-02-01/)).toBeNull());
  });
});

describe("ReconcilePage Check # column", () => {
  async function headersAfterStart(accountId: number) {
    const user = userEvent.setup();
    renderPage(accountId);
    await start(user, "2020-12-31", "0.00");
    await screen.findByText("Memo");
    return screen.getAllByRole("columnheader").map((h) => h.textContent);
  }

  it("shows Check # before Memo for a bank account, with the number", async () => {
    const ledger = t.repos.ledger;
    const groceries = (await ledger.listAccounts()).find((a) => a.name === "Groceries Q")!;
    await postTransaction(ledger, {
      date: "2020-03-03",
      memo: "By check",
      check_number: "4417",
      splits: [
        { account_id: groceries.id, amount_cents: 500 },
        { account_id: checking.id, amount_cents: -500 },
      ],
    });
    const headers = await headersAfterStart(checking.id);
    const check = headers.indexOf("Check #");
    expect(check).toBeGreaterThan(-1);
    expect(check + 1).toBe(headers.indexOf("Memo"));
    expect(await screen.findByText("4417")).toBeTruthy();
  });

  it("does not show it for a credit card account", async () => {
    const headers = await headersAfterStart(card.id);
    expect(headers).not.toContain("Check #");
    expect(headers).toContain("Memo");
  });

  it("Attach statement stores the file with the statement month and the balance in cents", async () => {
    attach.open.mockReset();
    attach.storeStatementFile.mockReset();
    attach.open.mockResolvedValue("/invented/march.pdf");
    attach.storeStatementFile.mockResolvedValue({ file: {}, deduplicated: false });
    const user = userEvent.setup();
    renderPage(checking.id);
    await screen.findByText("Checking Q");
    fireEvent.change(await screen.findByLabelText("Statement date"), {
      target: { value: "2020-03-31" },
    });
    const input = screen.getByLabelText("Ending balance");
    await user.clear(input);
    await user.type(input, "1234.56");
    await user.click(screen.getByRole("button", { name: "Attach statement" }));
    await waitFor(() => expect(attach.storeStatementFile).toHaveBeenCalledTimes(1));
    expect(attach.storeStatementFile.mock.calls[0][0]).toMatchObject({
      accountId: checking.id,
      sourcePath: "/invented/march.pdf",
      month: "2020-03",
      endingBalanceCents: 123456,
    });
  });
});

describe("ReconcilePage toast corner (IMP-B31)", () => {
  let region: HTMLElement;
  let barHeight = 0;
  let resizeCallback: (() => void) | null = null;
  const disconnect = vi.fn();

  beforeEach(() => {
    barHeight = 120;
    resizeCallback = null;
    disconnect.mockClear();
    region = document.createElement("div");
    region.className = "ui-toast-region";
    document.body.appendChild(region);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resizeCallback = cb;
        }
        observe() {}
        disconnect() {
          disconnect();
        }
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const height = this.classList.contains("reconcile-actions") ? barHeight : 0;
      return { height, width: 0, top: 0, left: 0, right: 0, bottom: height, x: 0, y: 0 } as DOMRect;
    });
  });

  afterEach(() => {
    region.remove();
    vi.unstubAllGlobals();
  });

  it("places the toast region above the action bar, follows its height, and restores on close", async () => {
    const { unmount } = renderPage(checking.id);
    await screen.findByText("Checking Q");
    await waitFor(() => expect(region.style.getPropertyValue("bottom")).toContain("120px"));

    barHeight = 200;
    expect(resizeCallback).not.toBeNull();
    resizeCallback?.();
    expect(region.style.getPropertyValue("bottom")).toContain("200px");
    expect(region.style.getPropertyValue("bottom")).not.toContain("120px");

    unmount();
    expect(disconnect).toHaveBeenCalled();
    expect(region.style.getPropertyValue("bottom")).toBe("");
  });
});
