// @vitest-environment jsdom
import React, { useState } from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBusiness, createCustomer, createDraft, stageChangeSet } from "../src/core";
import { AccountsPage } from "../src/pages/AccountsPage";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { ProposalsPage } from "../src/pages/ProposalsPage";
import { ReportsPage } from "../src/pages/ReportsPage";
import { GnuCashImportPanel } from "../src/pages/gnucash/GnuCashImportPanel";
import { GnuCashSetupSection } from "../src/pages/gnucash/GnuCashSetupSection";
import { FullImportTab } from "../src/pages/gnucash/FullImportTab";
import { ImportTab } from "../src/pages/gnucash/ImportTab";
import { LinkTab } from "../src/pages/gnucash/LinkTab";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
}));
const gnucash = vi.hoisted(() => ({
  state: vi.fn(),
  update: vi.fn(),
  probe: vi.fn(),
  accounts: vi.fn(),
  transactions: vi.fn(),
  readBook: vi.fn(),
}));
vi.mock("../src/gnucash-book", () => ({
  loadGnucashBookState: () => gnucash.state(),
  updateGnucashBookState: (patch: unknown) => gnucash.update(patch),
  gnucashProbeBook: (path: string) => gnucash.probe(path),
  gnucashListAccounts: (path: string) => gnucash.accounts(path),
  gnucashListTransactions: (...args: unknown[]) => gnucash.transactions(...args),
  gnucashReadBook: (path: string) => gnucash.readBook(path),
}));
vi.mock("echarts", () => ({
  init: () => ({ setOption: vi.fn(), dispose: vi.fn(), resize: vi.fn(), getDataURL: () => "" }),
}));
vi.mock("../src/backup", () => ({ backupNow: vi.fn(async () => ({})) }));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ backups: { retention: 7 } }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

let t: TestDb;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
  t = openTestDb();
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

function setup() {
  return userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
}

function pass(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("toast adoption on other pages", () => {
  it("Payments: the saved message goes away after its time", async () => {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const utilities = await t.repos.categories.insert({ name: "Utilities" });
    await t.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
      default_category_id: utilities.id,
    });
    const user = setup();
    render(<PaymentsPage repos={t.repos} />);
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    await user.click(screen.getByRole("button", { name: "Quick add (N)" }));
    const dialog = await screen.findByRole("dialog", { name: "New payment" });
    await user.type(within(dialog).getByLabelText("Payee"), "Power Co");
    await user.type(within(dialog).getByLabelText("Amount"), "40.05");
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    await screen.findByText("Payment saved.");
    pass(4000);
    expect(screen.queryByText("Payment saved.")).not.toBeNull();
    pass(6500);
    expect(screen.queryByText("Payment saved.")).toBeNull();
  });

  it("Payments: a page error can be closed with its Dismiss button", async () => {
    const failing = {
      ...t.repos,
      payments: {
        ...t.repos.payments,
        list: async () => {
          throw new Error("payments unavailable");
        },
      },
    } as typeof t.repos;
    const user = setup();
    render(<PaymentsPage repos={failing} />);
    const message = "payments unavailable";
    const alert = (await screen.findByText(message)).closest('[role="alert"]') as HTMLElement;
    await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(message)).toBeNull();
  });

  it("Accounts: the added message goes away after its time", async () => {
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const user = setup();
    render(<AccountsPage repos={t.repos} onOpenRegister={vi.fn()} />);
    await screen.findByRole("treegrid");
    await user.click(screen.getByRole("button", { name: "New" }));
    const form = await screen.findByRole("form", { name: "Account form" });
    await user.type(within(form).getByLabelText("Name"), "Rainy Day");
    await user.selectOptions(within(form).getByLabelText("Parent"), String(root!.id));
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await screen.findByText('Added account "Rainy Day".');
    pass(4000);
    expect(screen.queryByText('Added account "Rainy Day".')).not.toBeNull();
    pass(6500);
    expect(screen.queryByText('Added account "Rainy Day".')).toBeNull();
  });

  it("Invoices: the deleted message goes away after its time", async () => {
    const biz = await createBusiness(t.repos, { name: "Acme Studio", payment_terms_days: 30 });
    const customer = await createCustomer(t.repos, {
      business_id: biz.id,
      name: "Alpha Co",
      default_rate_cents: 10000,
      line_prefix: "Consulting",
    });
    const draft = await createDraft(t.repos, {
      business_id: biz.id,
      customer_id: customer.id,
      lines: [
        {
          kind: "item",
          description: "Work",
          quantity_milli: 1000,
          unit_price_cents: 5000,
          taxable: false,
        },
      ],
    });
    const user = setup();
    render(<InvoicesPage repos={t.repos} onOpenPage={vi.fn()} focusInvoiceId={draft.id} />);
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(screen.getByRole("button", { name: "Edit draft" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    await user.click(screen.getByRole("button", { name: "Delete draft" }));
    const confirm = await screen.findByRole("dialog");
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    const message = await screen.findByText(/deleted\./);
    expect(message).toBeTruthy();
    pass(4000);
    expect(screen.queryByText(/deleted\./)).not.toBeNull();
    pass(6500);
    expect(screen.queryByText(/deleted\./)).toBeNull();
  });

  it("Proposals: the rejected message goes away after 10 seconds", async () => {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const food = await t.repos.categories.insert({ name: "Food" });
    const tx = await t.repos.ledger.insertTransaction({
      date: "2026-01-05",
      memo: "one",
      splits: [
        { account_id: checking.id, amount_cents: -500 },
        { account_id: food.id, amount_cents: 500 },
      ],
    });
    await stageChangeSet(t.repos, {
      title: "Tidy memos",
      origin: "agent",
      conversation_id: null,
      items: [
        {
          kind: "edit_transaction_memo",
          transaction_id: tx.id,
          split_index: null,
          account_id: null,
          before: { memo: "one" },
          after: { memo: "ONE" },
        },
      ],
    });
    const user = setup();
    render(<ProposalsPage repos={t.repos} />);
    await user.click(await screen.findByRole("button", { name: "Reject set" }));
    await user.click(await screen.findByRole("button", { name: "Confirm reject" }));
    await screen.findByText("Rejected “Tidy memos”");
    pass(9000);
    expect(screen.queryByText("Rejected “Tidy memos”")).not.toBeNull();
    pass(1500);
    expect(screen.queryByText("Rejected “Tidy memos”")).toBeNull();
  });

  it("Reports: an export error can be closed with its Dismiss button", async () => {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const payee = await t.repos.payees.insert({ name: "Power Co" });
    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: checking.id,
      date: "2026-12-02",
      amount_cents: 4005,
      source: "manual",
    });
    const user = setup();
    render(
      <ReportsPage
        repos={t.repos}
        pickSavePath={async () => "/tmp/sample-report.csv"}
        exportReportCsvFn={async () => {
          throw new Error("Disk is full.");
        }}
      />,
    );
    const csv = await screen.findByTestId("export-report-table-csv");
    await vi.waitFor(() => expect((csv as HTMLButtonElement).disabled).toBe(false));
    await user.click(csv);
    const alert = (await screen.findByText(/Disk is full\./)).closest(
      '[role="alert"]',
    ) as HTMLElement;
    await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/Disk is full\./)).toBeNull();
  });
});

/** Holds the page-level message like the GnuCash hooks do, and lets a test close and reopen the tab. */
function TabHarness({
  initial,
  tab,
}: {
  initial: string;
  tab: (message: string | null, clear: () => void) => React.ReactNode;
}) {
  const [message, setMessage] = useState<string | null>(initial);
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button onClick={() => setOpen((o) => !o)}>Switch tab</button>
      {open ? tab(message, () => setMessage(null)) : null}
    </div>
  );
}

const PLAN_STUB = {
  new: [],
  updated: [],
  mergeCandidates: [],
  unmappable: [],
  unreadable: [],
};

const GNUCASH_TABS: Array<[string, string, (m: string | null, c: () => void) => React.ReactNode]> =
  [
    [
      "Link",
      "GnuCash book linked successfully.",
      (m, c) => (
        <LinkTab
          link={
            {
              bookState: null,
              bookPath: null,
              probe: null,
              accountCount: null,
              linkLoading: false,
              linkError: null,
              linkNotice: m,
              clearLinkNotice: c,
              probing: false,
            } as never
          }
          onChoose={vi.fn()}
        />
      ),
    ],
    [
      "Full import",
      "Imported 3 accounts and 12 transactions.",
      (m, c) => (
        <FullImportTab
          full={
            {
              fullPlan: null,
              overlapActions: {},
              fullLoading: false,
              fullCommitting: false,
              fullConfirming: false,
              fullError: null,
              fullResult: m,
              clearFullResult: c,
            } as never
          }
          bookPath="/books/sample.gnucash"
          onOpenLink={vi.fn()}
        />
      ),
    ],
    [
      "Import",
      "Import complete: 4 new.",
      (m, c) => (
        <ImportTab
          imp={
            {
              importStep: "review",
              importPlan: PLAN_STUB,
              importError: null,
              importStatus: m,
              clearImportStatus: c,
              approvedNew: new Set(),
              approvedUpdates: new Set(),
              approvedMerges: new Set(),
              confirmedPayeeIds: {},
              payees: [],
              importCommitting: false,
            } as never
          }
          gnucashAccounts={[]}
          blocked={false}
          blockingReason={null}
          onRelink={vi.fn()}
        />
      ),
    ],
  ];

describe("GnuCash tab messages", () => {
  for (const [name, text, tab] of GNUCASH_TABS) {
    it(`${name}: the message goes away after its time`, async () => {
      render(<TabHarness initial={text} tab={tab} />);
      expect(await screen.findByText(text)).toBeTruthy();
      pass(4000);
      expect(screen.queryByText(text)).not.toBeNull();
      pass(6500);
      expect(screen.queryByText(text)).toBeNull();
    });
  }
});

const FIXTURE = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "./fixtures/gnucash/reader-output.json"),
    "utf8",
  ),
) as { probe: unknown; accounts: unknown[] };

describe("GnuCash tab messages through the setup section and import panel", () => {
  beforeEach(() => {
    const linked = {
      bookPath: "/tmp/sample-book.gnucash",
      importAccountGuids: ["a0000000000000000000000000000002"],
      lastImportAt: null,
    };
    gnucash.state.mockReset().mockResolvedValue(linked);
    gnucash.update.mockReset().mockImplementation(async (patch) => ({ ...linked, ...patch }));
    gnucash.probe.mockReset().mockResolvedValue(FIXTURE.probe);
    gnucash.accounts.mockReset().mockResolvedValue(FIXTURE.accounts);
    gnucash.transactions.mockReset().mockResolvedValue({ transactions: [], errors: [] });
    gnucash.readBook.mockReset().mockResolvedValue({
      format: "sqlite",
      root_guid: "root-guid",
      accounts: [
        {
          guid: "root-guid",
          name: "Root Account",
          account_type: "ROOT",
          parent_guid: null,
          placeholder: false,
          hidden: false,
          description: "",
          commodity_namespace: "",
          commodity_mnemonic: "",
          commodity_fraction: 0,
          full_path: "",
        },
        {
          guid: "g-Savings",
          name: "Savings",
          account_type: "BANK",
          parent_guid: "root-guid",
          placeholder: false,
          hidden: false,
          description: "",
          commodity_namespace: "CURRENCY",
          commodity_mnemonic: "USD",
          commodity_fraction: 100,
          full_path: "Savings",
        },
      ],
      transactions: [],
      skipped: [],
      counts: {
        accounts: 2,
        transactions: 0,
        prices: 0,
        scheduled_transactions: 0,
        budgets: 0,
      },
    });
  });

  function openSetup() {
    const user = setup();
    render(
      <GnuCashSetupSection repos={t.repos} pickBookPath={async () => "/tmp/new-book.gnucash"} />,
    );
    return user;
  }
  async function openPanel() {
    const user = setup();
    // A date-range import needs a saved account mapping (invented guid, used by no row).
    await t.repos.accounts.insert({
      name: "Mapped Sample",
      kind: "checking",
      gnucash_guid: "f0000000000000000000000000000001",
    });
    render(
      <GnuCashImportPanel
        db={t.db}
        repos={t.repos}
        paths={["/tmp/sample-book.gnucash"]}
        onStageChange={() => {}}
      />,
    );
    return user;
  }
  const tab = (name: string) => screen.getByRole("tab", { name });
  const choice = async (name: string) => screen.findByRole("button", { name });

  type User = ReturnType<typeof setup>;
  interface Case {
    name: string;
    text: string;
    open: () => Promise<User> | User;
    produce: (user: User) => Promise<void>;
    /** Shows something else, then the message's own place again. */
    away: (user: User) => Promise<void>;
    back: (user: User) => Promise<void>;
  }

  const CASES: Case[] = [
    {
      name: "Link",
      text: "GnuCash book linked successfully.",
      open: openSetup,
      produce: async (user) => {
        const choose = await screen.findByRole("button", { name: "Choose / re-link book" });
        await vi.waitFor(() => expect((choose as HTMLButtonElement).disabled).toBe(false));
        await user.click(choose);
        await user.click(await screen.findByRole("button", { name: "Use this book" }));
      },
      away: async (user) => user.click(tab("Account mapping")),
      back: async (user) => user.click(tab("Link book")),
    },
    {
      name: "Full import",
      text: "Imported 0 transactions",
      open: openPanel,
      produce: async (user) => {
        await user.click(await choice("Full import"));
        await user.click(screen.getByRole("button", { name: "Load book" }));
        await screen.findByRole("heading", { name: "Preview" });
        await user.click(screen.getByRole("button", { name: "Back up and import" }));
        await user.click(screen.getByRole("button", { name: "Confirm" }));
      },
      away: async (user) => user.click(await choice("Import a date range")),
      back: async (user) => user.click(await choice("Full import")),
    },
    {
      name: "Import",
      text: "Import complete:",
      open: openPanel,
      produce: async (user) => {
        await user.click(await choice("Import a date range"));
        await user.click(await screen.findByRole("button", { name: "Plan import" }));
        await user.click(await screen.findByRole("button", { name: "Commit import" }));
      },
      away: async (user) => user.click(await choice("Full import")),
      back: async (user) => user.click(await choice("Import a date range")),
    },
  ];

  for (const { name, text, open, produce, away, back } of CASES) {
    it(`${name}: the message does not come back when its place is opened again`, async () => {
      const user = await open();
      await produce(user);
      expect(await screen.findByText(new RegExp(`^${text}`))).toBeTruthy();
      await away(user);
      expect(screen.queryByText(new RegExp(`^${text}`))).toBeNull();
      await back(user);
      expect(screen.queryByText(new RegExp(`^${text}`))).toBeNull();
    });
  }
});
