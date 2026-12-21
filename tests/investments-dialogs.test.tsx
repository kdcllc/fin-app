// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addHolding,
  createBrokerageAccount,
  investmentInputOf,
  recordBuy,
  recordDividend,
  recordStockSplit,
  type InvestmentEntry,
  type LedgerAccount,
} from "../src/core";
import { ActivityDialog, type ActivityKind } from "../src/modules/investments/ActivityDialog";
import { InvestmentEditDialog } from "../src/modules/investments/InvestmentEditDialog";
import { SellDialog } from "../src/modules/investments/SellDialog";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented brokerages, symbols, quantities and prices only (CLAUDE.md rule 6).
const SH = 1_000_000;
type User = ReturnType<typeof userEvent.setup>;

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

async function book(kind: "stock" | "mutual_fund" = "stock", method?: "average") {
  const a = await createBrokerageAccount(t.repos, {
    name: "Sample Brokerage",
    kind: "brokerage",
    ...(method === undefined ? {} : { costBasisMethod: method }),
  });
  const b = await createBrokerageAccount(t.repos, { name: "Other Brokerage", kind: "brokerage" });
  const c = await t.repos.commodities.create({ kind, name: "Example Corp", symbol: "EXA" });
  const holding: LedgerAccount = await addHolding(t.repos, a.account.id, c.id);
  await recordBuy(t.repos, {
    holdingAccountId: holding.id,
    date: "2025-01-02",
    quantity: 10 * SH,
    costCents: 10_000,
  });
  return { a, b, holding };
}

async function fill(user: User, scope: HTMLElement, label: RegExp, text: string) {
  const input = within(scope).getByLabelText(label);
  await user.clear(input);
  await user.type(input, text);
}

async function latest(): Promise<InvestmentEntry> {
  const rows = await t.db.select<{ id: number }>("SELECT MAX(id) AS id FROM transactions");
  return investmentInputOf(t.repos, rows[0].id);
}

async function saveActivity(
  kind: ActivityKind,
  holdingId: number,
  fields: [RegExp, string][],
): Promise<InvestmentEntry> {
  const user = userEvent.setup();
  const onSaved = vi.fn();
  render(
    <ActivityDialog
      repos={t.repos}
      kind={kind}
      holdingAccountId={holdingId}
      onClose={() => undefined}
      onSaved={onSaved}
    />,
  );
  const dialog = await screen.findByRole("dialog");
  const select = within(dialog).getAllByRole("combobox")[0] as HTMLSelectElement;
  await waitFor(() => expect(select.value).not.toBe(""));
  await fill(user, dialog, /^Date/, "2025-02-01");
  for (const [label, text] of fields) await fill(user, dialog, label, text);
  await fill(user, dialog, /^Memo/, "Invented memo");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  return latest();
}

const base = { date: "2025-02-01", memo: "Invented memo", payeeId: null };

describe("activity dialogs save exact values", () => {
  it("dividend", async () => {
    const { a, holding } = await book();
    expect(await saveActivity("dividend", holding.id, [[/^Amount/, "7.5"]])).toEqual({
      kind: "dividend",
      input: { ...base, accountId: a.account.id, amountCents: 750 },
    });
  });

  it("interest", async () => {
    const { a, holding } = await book();
    expect(await saveActivity("interest", holding.id, [[/^Amount/, "12.34"]])).toEqual({
      kind: "interest",
      input: { ...base, accountId: a.account.id, amountCents: 1_234 },
    });
  });

  it("fee", async () => {
    const { a, holding } = await book();
    expect(await saveActivity("fee", holding.id, [[/^Amount/, "5"]])).toEqual({
      kind: "fee",
      input: { ...base, accountId: a.account.id, amountCents: 500 },
    });
  });

  it("capital gain distribution", async () => {
    const { a, holding } = await book();
    const entry = await saveActivity("capital_gain_distribution", holding.id, [
      [/^Short-term/, "1.25"],
      [/^Long-term/, "3"],
    ]);
    expect(entry).toEqual({
      kind: "capital_gain_distribution",
      input: { ...base, accountId: a.account.id, shortTermCents: 125, longTermCents: 300 },
    });
  });

  it("reinvested dividend", async () => {
    const { holding } = await book();
    const entry = await saveActivity("reinvested_dividend", holding.id, [
      [/^Amount/, "20"],
      [/^Shares/, "1.5"],
    ]);
    expect(entry).toEqual({
      kind: "reinvested_dividend",
      input: { ...base, holdingAccountId: holding.id, amountCents: 2_000, quantity: 1.5 * SH },
    });
  });

  it("return of capital", async () => {
    const { holding } = await book();
    expect(await saveActivity("return_of_capital", holding.id, [[/^Amount/, "10"]])).toEqual({
      kind: "return_of_capital",
      input: { ...base, holdingAccountId: holding.id, amountCents: 1_000 },
    });
  });

  it("split: 3 for 1 of 10 shares adds 20", async () => {
    const { holding } = await book();
    const entry = await saveActivity("stock_split", holding.id, [
      [/^New shares/, "3"],
      [/^Old shares/, "1"],
    ]);
    expect(entry).toEqual({
      kind: "stock_split",
      input: { ...base, holdingAccountId: holding.id, quantityChange: 20 * SH },
    });
  });

  it("transfer in kind", async () => {
    const { b, holding } = await book();
    const entry = await saveActivity("transfer_in_kind", holding.id, [[/^Shares/, "4"]]);
    expect(entry).toEqual({
      kind: "transfer_in_kind",
      input: {
        ...base,
        fromHoldingAccountId: holding.id,
        toBrokerageId: b.account.id,
        quantity: 4 * SH,
      },
    });
  });
});

describe("editing", () => {
  it("edits a dividend's amount from its stored values", async () => {
    const user = userEvent.setup();
    const { a } = await book();
    const div = await recordDividend(t.repos, {
      date: "2025-03-01",
      accountId: a.account.id,
      amountCents: 1_000,
    });
    const onSaved = vi.fn();
    render(
      <InvestmentEditDialog
        repos={t.repos}
        transactionId={div.id}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit dividend" });
    await waitFor(() =>
      expect((within(dialog).getByLabelText(/^Amount/) as HTMLInputElement).value).toBe("10.00"),
    );
    await fill(user, dialog, /^Amount/, "17.25");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("Dividend updated."));
    expect((await latest()).input).toMatchObject({ amountCents: 1_725, memo: "Dividend" });
    expect(await t.repos.ledger.getTransaction(div.id)).toBeNull();
  });

  it("edits a split's ratio, prefilled as new for old", async () => {
    const user = userEvent.setup();
    const { holding } = await book();
    const split = await recordStockSplit(t.repos, {
      date: "2025-03-01",
      holdingAccountId: holding.id,
      quantityChange: 10 * SH,
    });
    render(
      <InvestmentEditDialog
        repos={t.repos}
        transactionId={split.id}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit split" });
    await waitFor(() =>
      expect((within(dialog).getByLabelText(/^New shares/) as HTMLInputElement).value).toBe("2"),
    );
    expect((within(dialog).getByLabelText(/^Old shares/) as HTMLInputElement).value).toBe("1");
    await fill(user, dialog, /^New shares/, "4");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(async () =>
      expect((await latest()).input).toMatchObject({ quantityChange: 30 * SH }),
    );
    const lots = await t.repos.lots.listByAccount(holding.id);
    expect(lots.map((l) => [l.quantity, l.cost_cents])).toEqual([[40 * SH, 10_000]]);
  });
});

describe("SellDialog default lots label", () => {
  it("names average cost for an average-cost account", async () => {
    const { holding } = await book("mutual_fund", "average");
    render(
      <SellDialog
        repos={t.repos}
        holdingAccountId={holding.id}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Sell" });
    const average = await within(dialog).findByLabelText("Average cost");
    expect((average as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByLabelText("Choose lots")).toBeTruthy();
  });

  it("names FIFO otherwise", async () => {
    const { holding } = await book();
    render(
      <SellDialog
        repos={t.repos}
        holdingAccountId={holding.id}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Sell" });
    expect(await within(dialog).findByLabelText("Oldest first (FIFO)")).toBeTruthy();
  });
});
