// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBrokerageAccount,
  createBusiness,
  createCustomer,
  setModuleInstalled,
  type Repositories,
} from "../src/core";
import { BookReadOnlyContext } from "../src/book-access";
import { notifyModulesChanged } from "../src/modules/use-installed-modules";
import { ExportPage } from "../src/pages/ExportPage";
import { sidebarGroups } from "../src/shell/page-registry";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let repos: Repositories;
let checking: number;
let card: number;
let food: number;
let cash: number;
let holding: number;

type Splits = [number, number][];
async function post(date: string, splits: Splits, payee?: string) {
  void payee;
  return repos.ledger.insertTransaction({
    date,
    memo: null,
    check_number: null,
    splits: splits.map(([account_id, amount_cents]) => ({ account_id, amount_cents })),
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T12:00:00") });
  t = openTestDb({ newBook: true, modules: ["business", "investments"] });
  repos = t.repos;
  const asset = (await repos.ledger.getSystemAccount("root_asset"))!.id;
  const liability = (await repos.ledger.getSystemAccount("root_liability"))!.id;
  const expense = (await repos.ledger.getSystemAccount("root_expense"))!.id;
  checking = (
    await repos.ledger.insertAccount({
      name: "Sample Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset,
    })
  ).id;
  card = (
    await repos.ledger.insertAccount({
      name: "Sample Card",
      type: "LIABILITY",
      subtype: "credit_card",
      parent_id: liability,
    })
  ).id;
  food = (
    await repos.ledger.insertAccount({ name: "Groceries", type: "EXPENSE", parent_id: expense })
  ).id;
  const brokerage = await createBrokerageAccount(repos, {
    name: "Sample Brokerage",
    kind: "brokerage",
  });
  cash = brokerage.cash.id;
  const stock = await repos.commodities.create({
    kind: "stock",
    name: "Example Corp",
    symbol: "EXA",
  });
  holding = (
    await repos.ledger.insertAccount({
      name: "EXA",
      type: "ASSET",
      parent_id: brokerage.account.id,
      commodity_id: stock.id,
    })
  ).id;
  await post("2025-03-01", [
    [food, 1250],
    [checking, -1250],
  ]);
  await post("2025-04-02", [
    [food, 800],
    [card, -800],
  ]);
  await post("2025-05-03", [
    [cash, 5000],
    [checking, -5000],
  ]);
  await post("2025-05-04", [
    [holding, 100],
    [cash, -100],
  ]);
  const b = await createBusiness(repos, { name: "Sample Studio" });
  await createCustomer(repos, { business_id: b.id, name: "Example Customer" });
  await setModuleInstalled(repos.bookSettings, "business", true);
  await setModuleInstalled(repos.bookSettings, "investments", true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  t.close();
});

function mount(opts: { readOnly?: boolean; repos?: Repositories } = {}) {
  const pick = vi.fn(async (name: string) => `/tmp/out/${name}`);
  const write = mockTaking<[string, string, string]>()(async () => undefined);
  const view = render(
    <BookReadOnlyContext.Provider value={opts.readOnly ?? false}>
      <ExportPage repos={opts.repos ?? repos} pickSavePath={pick} writeFile={write} />
    </BookReadOnlyContext.Provider>,
  );
  return { pick, write, ...view };
}

/** Waits until the installed modules' hooks have loaded (the Investments skip shows). */
async function ready() {
  await screen.findAllByText(/Sample Brokerage.*Investment account/);
}

describe("Export page", () => {
  it("sits in the Data group right after Import", () => {
    const data = sidebarGroups().find((g) => g.label === "Data");
    expect(data?.pages.map((p) => p.id)).toEqual(["import", "export", "entities"]);
    expect(data?.pages[1].label).toBe("Export");
  });

  it("writes a QIF file for the last full year and lists what was left out", async () => {
    const user = userEvent.setup();
    const { pick, write } = mount();
    await ready();
    await user.click(screen.getByRole("button", { name: "Export QIF…" }));
    await screen.findByText(/Saved fin-app-2025-01-01-to-2025-12-31\.qif: 2 transactions\./);
    expect(pick).toHaveBeenCalledWith("fin-app-2025-01-01-to-2025-12-31.qif", "qif");
    expect(write).toHaveBeenCalledTimes(1);
    const [path, text, format] = write.mock.calls[0] as unknown as [string, string, string];
    expect(path).toBe("/tmp/out/fin-app-2025-01-01-to-2025-12-31.qif");
    expect(format).toBe("qif");
    expect(text).toContain("!Type:Bank");
    const left = screen.getByText("Left out").parentElement!;
    expect(
      within(left).getByText(/Sample Brokerage.*Investment account.*2 transactions left out/),
    ).toBeTruthy();
    expect(within(left).getByText(/EXA.*Holding account.*1 transaction left out/)).toBeTruthy();
  });

  it("writes IIF with the customer list only while Business is installed", async () => {
    const user = userEvent.setup();
    const first = mount();
    await ready();
    await user.click(screen.getByRole("button", { name: "Export IIF for QuickBooks Desktop…" }));
    await screen.findByText(/Saved .*\.iif/);
    expect(first.write.mock.calls[0][1]).toContain("!CUST");
    expect(first.write.mock.calls[0][2]).toBe("iif");
    expect(screen.getByText("1 customer exported")).toBeTruthy();
    cleanup();

    await setModuleInstalled(repos.bookSettings, "business", false);
    notifyModulesChanged();
    const second = mount();
    await ready();
    await user.click(screen.getByRole("button", { name: "Export IIF for QuickBooks Desktop…" }));
    await screen.findByText(/Saved .*\.iif/);
    expect(second.write.mock.calls[0][1]).not.toContain("!CUST");
  });

  it("skips brokerage cash only while Investments is installed; holdings always", async () => {
    const user = userEvent.setup();
    await setModuleInstalled(repos.bookSettings, "investments", false);
    const { write } = mount();
    await screen.findByText(/EXA: Holding account/);
    expect(screen.queryByText(/Investment account/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Export QIF…" }));
    await screen.findByText(/Saved .*\.qif: 3 transactions\./);
    const left = screen.getByText("Left out").parentElement!;
    expect(within(left).queryByText(/Investment account/)).toBeNull();
    expect(within(left).getByText(/EXA.*Holding account/)).toBeTruthy();
    expect(write.mock.calls[0][1]).toContain("Sample Brokerage");
  });

  it("keeps the export buttons disabled until the installed-modules check completes", async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      ...repos,
      bookSettings: new Proxy(repos.bookSettings, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          return async (...args: unknown[]) => {
            await gate;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }),
    } as Repositories;
    const { write } = mount({ repos: slow });
    const qif = await screen.findByRole("button", { name: "Export QIF…" });
    await screen.findAllByText("Sample Checking");
    expect((qif as HTMLButtonElement).disabled).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Export IIF for QuickBooks Desktop…",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    release();
    await waitFor(() => expect((qif as HTMLButtonElement).disabled).toBe(false));
    await user.click(qif);
    await screen.findByText(/Saved .*\.qif/);
    const left = screen.getByText("Left out").parentElement!;
    expect(
      within(left).getAllByText(/Sample Brokerage.*Investment account/).length,
    ).toBeGreaterThan(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("does not offer always-skipped accounts in the picker, only under Always left out", async () => {
    mount();
    await ready();
    const list = document.querySelector(".export-page__account-list") as HTMLElement;
    expect(within(list).getByText("Sample Checking")).toBeTruthy();
    expect(within(list).getByText("Sample Card")).toBeTruthy();
    expect(within(list).queryByText(/Sample Brokerage/)).toBeNull();
    expect(within(list).queryByText("EXA")).toBeNull();
    const always = screen.getByTestId("export-skipped-accounts");
    expect(
      within(always).getAllByText(/Sample Brokerage.*Investment account/).length,
    ).toBeGreaterThan(0);
    expect(within(always).getByText(/EXA.*Holding account/)).toBeTruthy();
  });

  it("writes the Online CSV for the chosen bank or card account", async () => {
    const user = userEvent.setup();
    const { write } = mount();
    await ready();
    await user.selectOptions(screen.getByLabelText(/Account for the Online CSV/), "Sample Card");
    await user.click(screen.getByRole("button", { name: "Export CSV for QuickBooks Online…" }));
    await screen.findByText(/Saved .*\.csv/);
    const [, text, format] = write.mock.calls[0] as unknown as [string, string, string];
    expect(format).toBe("csv");
    expect(text.startsWith("Date,Description,Amount")).toBe(true);
    expect(text).toContain("-8.00");
    expect(screen.getByText(/sign option/)).toBeTruthy();
  });

  it("shows a plain message and writes no file when no transaction matches", async () => {
    const user = userEvent.setup();
    const empty = openTestDb({ newBook: true, modules: [] });
    try {
      const pick = vi.fn(async (n: string) => `/tmp/out/${n}`);
      const write = vi.fn(async () => undefined);
      repos = empty.repos;
      render(<ExportPage repos={repos} pickSavePath={pick} writeFile={write} />);
      await user.click(await screen.findByRole("button", { name: "Export QIF…" }));
      await screen.findByText(
        /Nothing to export for these dates and accounts\. No file was written\./,
      );
      expect(pick).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      cleanup();
      empty.close();
    }
  });

  it("writes nothing when the save dialog is cancelled", async () => {
    const user = userEvent.setup();
    const { pick, write } = mount();
    pick.mockResolvedValueOnce(null as unknown as string);
    await ready();
    await user.click(screen.getByRole("button", { name: "Export QIF…" }));
    await waitFor(() => expect(pick).toHaveBeenCalled());
    expect(write).not.toHaveBeenCalled();
    expect(screen.queryByText(/Saved/)).toBeNull();
  });

  it("shows the plain sentence, not raw text, when writing fails", async () => {
    const user = userEvent.setup();
    const { write } = mount();
    write.mockRejectedValueOnce(new Error("sqlite: disk I/O error at /home/example/book.db"));
    await ready();
    await user.click(screen.getByRole("button", { name: "Export QIF…" }));
    await screen.findByText("Something went wrong. Try again.");
    expect(screen.queryByText(/sqlite|disk I\/O/)).toBeNull();
  });

  it("exports on a read-only book", async () => {
    const user = userEvent.setup();
    const { write } = mount({ readOnly: true });
    await ready();
    await user.click(screen.getByRole("button", { name: "Export QIF…" }));
    await screen.findByText(/Saved .*\.qif/);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("opens the TXF export dialog", async () => {
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole("button", { name: "Export TXF…" }));
    expect(await screen.findByRole("dialog", { name: "Export TXF" })).toBeTruthy();
  });
});
