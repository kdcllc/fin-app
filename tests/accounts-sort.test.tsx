// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { finish, getRegister, postTransaction, setCleared, startOrResume } from "../src/core";
import { AccountsPage } from "../src/pages/AccountsPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;

async function sys(role: "root_asset" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

beforeEach(async () => {
  window.localStorage.clear();
  window.localStorage.setItem(
    "finapp.accounts.columns",
    JSON.stringify(["type", "subtype", "last4", "own", "total", "reconciled"]),
  );
  t = openTestDb();
  const ledger = t.repos.ledger;
  const root = await sys("root_asset");
  const zeta = await ledger.insertAccount({
    name: "Zeta Group",
    type: "ASSET",
    parent_id: root.id,
  });
  const zChild1 = await ledger.insertAccount({
    name: "Zed Child",
    type: "ASSET",
    subtype: "bank",
    parent_id: zeta.id,
  });
  const zChild2 = await ledger.insertAccount({
    name: "Abe Child",
    type: "ASSET",
    subtype: "bank",
    parent_id: zeta.id,
  });
  const alpha = await ledger.insertAccount({
    name: "Alpha Savings",
    type: "ASSET",
    subtype: "savings",
    parent_id: root.id,
  });
  const opening = (await ledger.getSystemAccount("opening_balances"))!;
  for (const [acc, cents] of [
    [zChild1, 900],
    [zChild2, 100],
    [alpha, 5000],
  ] as const) {
    await postTransaction(ledger, {
      date: "2020-01-02",
      splits: [
        { account_id: acc.id, amount_cents: cents },
        { account_id: opening.id, amount_cents: -cents },
      ],
    });
  }
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  t.close();
});

function renderPage() {
  return render(<AccountsPage repos={t.repos} onOpenRegister={vi.fn()} />);
}

function header(name: string): HTMLElement {
  return screen.getByRole("columnheader", { name: new RegExp(name) });
}

function names(): string[] {
  return within(screen.getByRole("treegrid"))
    .getAllByRole("row")
    .slice(1)
    .map(
      (row) =>
        within(row)
          .getAllByRole("button")
          .find((b) => !b.hasAttribute("aria-label"))?.textContent ?? "",
    )
    .filter((n) => ["Assets", "Zeta Group", "Zed Child", "Abe Child", "Alpha Savings"].includes(n));
}

async function ready() {
  await screen.findByRole("button", { name: "Zeta Group" });
}

describe("Accounts header sorting", () => {
  it("cycles ascending, descending, off with aria-sort on the sorted header", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    expect(header("Account").getAttribute("aria-sort")).toBe("none");
    const button = within(header("Account")).getByRole("button");

    await user.click(button);
    expect(header("Account").getAttribute("aria-sort")).toBe("ascending");
    expect(names()).toEqual(["Assets", "Alpha Savings", "Zeta Group", "Abe Child", "Zed Child"]);

    await user.click(button);
    expect(header("Account").getAttribute("aria-sort")).toBe("descending");
    expect(names()).toEqual(["Assets", "Zeta Group", "Zed Child", "Abe Child", "Alpha Savings"]);

    await user.click(button);
    expect(header("Account").getAttribute("aria-sort")).toBe("none");
    expect((screen.getByLabelText("Sort accounts") as HTMLSelectElement).value).toBe("tree");
  });

  it("maps the Total header to balance and keeps children under their parent", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    const button = within(header("Total")).getByRole("button");
    await user.click(button);
    await user.click(button);
    expect(header("Total").getAttribute("aria-sort")).toBe("descending");
    expect((screen.getByLabelText("Sort accounts") as HTMLSelectElement).value).toBe("balance");
    // Alpha (5000) outranks Zeta Group (1000); Zed (900) outranks Abe (100) inside Zeta.
    expect(names()).toEqual(["Assets", "Alpha Savings", "Zeta Group", "Zed Child", "Abe Child"]);
  });

  it("is keyboard operable via Enter on the header button", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    within(header("Subtype")).getByRole("button").focus();
    await user.keyboard("{Enter}");
    expect(header("Subtype").getAttribute("aria-sort")).toBe("ascending");
  });

  it("keeps the ViewsBar select and direction toggle in sync with header sorting", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    const button = within(header("Own balance")).getByRole("button");
    await user.click(button);
    await user.click(button);
    expect((screen.getByLabelText("Sort accounts") as HTMLSelectElement).value).toBe("own");
    expect(screen.getByText("Descending")).toBeTruthy();
    await user.click(screen.getByLabelText("Sort direction"));
    expect(header("Own balance").getAttribute("aria-sort")).toBe("ascending");
    await user.selectOptions(screen.getByLabelText("Sort accounts"), "last4");
    expect(header("Last 4").getAttribute("aria-sort")).toBe("ascending");
    expect(header("Own balance").getAttribute("aria-sort")).toBe("none");
  });

  it("persists the sort and restores it after remount", async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await ready();
    await user.click(within(header("Account")).getByRole("button"));
    await waitFor(async () =>
      expect((await t.repos.accountViews.getState()).sort).toEqual({
        key: "name",
        direction: "asc",
      }),
    );
    first.unmount();

    renderPage();
    await ready();
    await waitFor(() => expect(header("Account").getAttribute("aria-sort")).toBe("ascending"));
    expect(names()[1]).toBe("Alpha Savings");
  });

  it("sorts the Reconciled header by the page's reconciled cents, not by name or balance", async () => {
    const ledger = t.repos.ledger;
    const find = async (name: string) =>
      (await ledger.listAccounts()).find((a) => a.name === name)!;
    const zed = await find("Zed Child");
    const abe = await find("Abe Child");
    const opening = (await ledger.getSystemAccount("opening_balances"))!;
    const post = (accountId: number, date: string, cents: number) =>
      postTransaction(ledger, {
        date,
        splits: [
          { account_id: accountId, amount_cents: cents },
          { account_id: opening.id, amount_cents: -cents },
        ],
      });
    // Zed: cleared +900 and -1000 (reconciled -100), plus an uncleared +2000 (balance 1900).
    const out = await post(zed.id, "2020-01-03", -1000);
    await post(zed.id, "2020-01-04", 2000);
    const seeded = (await getRegister(ledger, zed.id, {})).find((r) => r.date === "2020-01-02")!;
    await setCleared(ledger, zed.id, seeded.transaction_id, true);
    await setCleared(ledger, zed.id, out.id, true);
    await startOrResume(ledger, zed.id, "2020-02-01", -100);
    await finish(ledger, zed.id);
    // Abe: reconciled 100, balance 100.
    await setCleared(
      ledger,
      abe.id,
      (await getRegister(ledger, abe.id, {}))[0].transaction_id,
      true,
    );
    await startOrResume(ledger, abe.id, "2020-02-01", 100);
    await finish(ledger, abe.id);

    const user = userEvent.setup();
    renderPage();
    await ready();
    await user.click(within(header("Reconciled")).getByRole("button"));
    expect(header("Reconciled").getAttribute("aria-sort")).toBe("ascending");
    // Reconciled asc puts Zed (-100) before Abe (100); name and balance asc both put Abe first.
    expect(names()).toEqual(["Assets", "Alpha Savings", "Zeta Group", "Zed Child", "Abe Child"]);
  });
});
