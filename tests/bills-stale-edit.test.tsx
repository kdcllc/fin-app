// @vitest-environment jsdom
/** A Bills edit left open while the same payment changes on another page. Invented values. */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AccountChangesContext } from "../src/account-changes";
import { updateManualPayment } from "../src/core";
import { BillsGridPage } from "../src/pages/BillsGridPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let announce: () => void;
beforeEach(() => {
  window.localStorage.setItem("finapp.bills.statusFilter", "[]"); // these tests cover other grid behavior
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

function Provider({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState(0);
  const notify = () => setVersion((n) => n + 1);
  useEffect(() => void (announce = notify));
  return (
    <AccountChangesContext.Provider value={{ version, notify }}>
      {children}
    </AccountChangesContext.Provider>
  );
}

it("refuses a save over a change made elsewhere, then saves after the edit is opened again", async () => {
  const user = userEvent.setup();
  const bank = await t.repos.accounts.insert({ name: "Stale Bank", kind: "checking" });
  const payee = await t.repos.payees.insert({ name: "Stale Co", default_account_id: bank.id });
  const input = {
    payee_id: payee.id,
    account_id: bank.id,
    category_id: null,
    date: "2026-01-10",
    amount_cents: 1000,
    memo: "first",
  };
  const payment = await t.repos.payments.insert({ ...input, source: "manual" });
  render(
    <Provider>
      <BillsGridPage repos={t.repos} initialYear={2026} />
    </Provider>,
  );
  await user.click(await screen.findByRole("button", { name: "Open Stale Co January 2026" }));
  const openEdit = async () => {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const button = screen.getByRole("button", { name: "Save" });
    return within(button.closest("li") as HTMLElement);
  };
  let item = await openEdit();
  await user.type(item.getByLabelText(/Memo/), " typed");
  await updateManualPayment(t.repos, payment.id, { ...input, amount_cents: 3000 });
  act(() => announce());
  await waitFor(() => expect(screen.getAllByText("$30.00").length).toBeGreaterThan(0));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(/This transaction was changed somewhere else\./);
  expect(await t.repos.payments.get(payment.id)).toMatchObject({
    amount_cents: 3000,
    memo: "first",
  });

  await user.click(screen.getByRole("button", { name: "Cancel" }));
  item = await openEdit();
  await user.type(item.getByLabelText(/Memo/), " again");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Payment updated.");
  expect(await t.repos.payments.get(payment.id)).toMatchObject({
    amount_cents: 3000,
    memo: "first again",
  });
});
