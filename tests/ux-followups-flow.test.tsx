// @vitest-environment jsdom
/**
 * Cross-task flows of goal ux-followups-dashboard: dashboard tiles, monthly anchor + void pause,
 * metal product price source, and the test-send lock/alias. Invented values only.
 */
import React, { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ValidationError,
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  createMetalProduct,
  createRecurringSchedule,
  generateDueRecurringDrafts,
  getInvoiceDetail,
  issueInvoice,
  listRecurringSchedules,
  memoryAttemptLog,
  refreshPrices,
  voidInvoice,
  type Business,
  type Customer,
  type PriceQuotePort,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { SendInProgressError, testSendErrorText } from "../src/components/EmailReviewDialog";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";
import { DashboardWidgets } from "../src/pages/dashboard/DashboardWidgets";
import { LAYOUT_STORAGE_KEY, type WidgetInfo } from "../src/pages/dashboard/dashboard-layout";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
  control: { props: null as null | { send: (to: string) => Promise<void> } },
  bridge: {
    archiveInvoiceDocuments: vi.fn(),
    archiveStatementPdf: vi.fn(),
    attachInvoiceFile: vi.fn(),
    deleteInvoiceFiles: vi.fn(),
  },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("../src/components/TestSendControl", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/components/TestSendControl")>();
  return {
    TestSendControl: (p: React.ComponentProps<typeof real.TestSendControl>) => {
      h.control.props = p;
      return <real.TestSendControl {...p} />;
    },
  };
});
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => h.store.get(k),
      set: async (k: string, v: unknown) => void h.store.set(k, structuredClone(v)),
      save: async () => undefined,
    };
  }),
}));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/fin-app.db" }),
}));
vi.mock("../src/modules/business/invoice-files", () => h.bridge);
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: () => null,
}));
vi.mock("../src/modules/business/pages/InvoiceXlsxImportWizard", () => ({
  InvoiceXlsxImportWizard: () => null,
}));

let t: TestDb | null = null;
afterEach(() => {
  cleanup();
  t?.close();
  t = null;
  window.localStorage.clear();
});

// ---------------------------------------------------------------------------------------------
describe("flow 1: dashboard tiles", () => {
  const WIDGETS: WidgetInfo[] = [
    { id: "alpha", label: "Alpha", defaultSize: "full" },
    { id: "bravo", label: "Bravo", defaultSize: "half" },
    { id: "charlie", label: "Charlie", defaultSize: "half" },
  ];
  const control = { fill: () => {} };

  function Late() {
    const [ready, setReady] = useState(false);
    useEffect(() => {
      control.fill = () => setReady(true);
    });
    return ready ? <p>bravo content</p> : null;
  }

  function Harness() {
    const [customizing, setCustomizing] = useState(false);
    return (
      <>
        <button onClick={() => setCustomizing((v) => !v)}>Toggle</button>
        <DashboardWidgets
          widgets={WIDGETS}
          renderWidget={(id) => (id === "bravo" ? <Late /> : <p>{`body of ${id}`}</p>)}
          customizing={customizing}
          onDone={() => setCustomizing(false)}
        />
      </>
    );
  }

  const order = () =>
    Array.from(document.querySelectorAll<HTMLElement>(".dash-grid > .dash-widget")).map(
      (el) => el.dataset.widget ?? "",
    );

  it("a late tile shows without Customize, and a keyboard move persists across a remount", async () => {
    window.localStorage.clear();
    const user = userEvent.setup();
    const first = render(<Harness />);
    const tile = document.querySelector('[data-widget="bravo"]') as HTMLElement;
    expect(tile.hasAttribute("data-empty")).toBe(true);
    await act(async () => {
      control.fill();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("bravo content")).toBeTruthy();
    expect(tile.hasAttribute("data-empty")).toBe(false);
    expect(order()).toEqual(["alpha", "bravo", "charlie"]);

    await user.click(screen.getByRole("button", { name: "Toggle" }));
    const moveRight = screen.getByRole("button", { name: "Move Bravo right" });
    moveRight.focus();
    await user.keyboard("{Enter}");
    expect(order()).toEqual(["alpha", "charlie", "bravo"]);
    await user.click(screen.getByRole("button", { name: "Toggle" }));

    const stored = JSON.parse(window.localStorage.getItem(LAYOUT_STORAGE_KEY) ?? "[]");
    expect(stored.map((i: { id: string }) => i.id)).toEqual(["alpha", "charlie", "bravo"]);

    first.unmount();
    render(<Harness />);
    expect(order()).toEqual(["alpha", "charlie", "bravo"]);
    for (const text of ["body of alpha", "body of charlie"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("flow 2: monthly schedule anchored on the 31st", () => {
  it("generates 31st/28th/31st, pauses when the source is voided, then makes no drafts", async () => {
    t = openTestDb({ newBook: true, modules: ["business"] });
    const repos = t.repos;
    const biz = await createBusiness(repos, { name: "Sample Studio" });
    const cust = await createCustomer(repos, { business_id: biz.id, name: "Sample Client" });
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Retainer", quantity_milli: 1000, unit_price_cents: 5000 },
      ],
    });
    const src = await issueInvoice(repos, draft.id, { issueDate: "2026-01-31" });
    const schedule = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "monthly",
      next_run_date: "2026-01-31",
    });
    expect(schedule.anchor_day).toBe(31);

    const run = await generateDueRecurringDrafts(repos, "2026-03-31");
    expect(run.skipped).toEqual([]);
    const dates: string[] = [];
    for (const c of run.created) {
      dates.push((await getInvoiceDetail(repos, c.invoice_id))!.issue_date as string);
    }
    expect(dates).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    const [after] = await listRecurringSchedules(repos, biz.id);
    expect(after.next_run_date).toBe("2026-04-30");

    await voidInvoice(repos, src.id, "billed in error");
    const [paused] = await listRecurringSchedules(repos, biz.id);
    expect(paused.active).toBe(false);
    expect(paused.paused_reason).toBe("source_voided");
    expect(await generateDueRecurringDrafts(repos, "2026-06-30")).toEqual({
      created: [],
      skipped: [],
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe("flow 3: metal product price source", () => {
  it("refuses a live price source and a refresh skips the product, leaving its price unset", async () => {
    t = openTestDb();
    const { repos } = t;
    const { commodity } = await createMetalProduct(repos, {
      name: "Invented one-ounce round",
      metal: "silver",
      form: "round",
      finenessPpm: 999_000,
      weightUnit: "troy_oz",
      fineWeight: 999_000,
    });
    await expect(
      repos.commodities.update(commodity.id, { quote_source: "goldprice" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      repos.commodities.update(commodity.id, { quote_source: "goldprice" }),
    ).rejects.toThrow(/cannot use a live price source/);
    expect((await repos.commodities.get(commodity.id))?.quote_source).not.toBe("goldprice");

    // A legacy row that already carries a live source is still skipped by a refresh.
    await t.db.execute("UPDATE commodities SET quote_source = 'goldprice' WHERE id = ?", [
      commodity.id,
    ]);
    const log = memoryAttemptLog();
    const fetch = vi.fn(async (provider: "goldprice" | "yahoo" | "tiingo", symbols: string[]) => ({
      provider,
      quotes: symbols.map((symbol) => ({
        symbol,
        price: "30",
        date: "2026-12-22",
        asOf: "2026-12-23T01:55:00Z",
      })),
      failures: [],
      usage: { provider, keyed: false, windows: [], blockedUntil: null },
    }));
    const port = {
      keyStatus: async () => ({ storeAvailable: true, keys: { tiingo: false, goldprice: false } }),
      fetch,
      loadAttempts: () => log.loadAttempts(),
      saveAttempts: (r: unknown) => log.saveAttempts(r as never),
    } as unknown as PriceQuotePort;
    const summary = await refreshPrices(repos, port, {
      now: new Date("2026-12-23T02:00:00Z"),
      writable: true,
    });
    expect(summary.skipped).toContainEqual({ commodityId: commodity.id, reason: "metal_product" });
    expect(summary.updated.map((u) => u.commodityId)).not.toContain(commodity.id);
    expect(await repos.prices.listByCommodity(commodity.id)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("flow 4: test send from the business review dialog", () => {
  const TODAY = "2026-12-15";
  let repos: Repositories;
  let biz: Business;
  let alpha: Customer;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
    h.store.clear();
    h.invoke.mockReset();
    h.invoke.mockResolvedValue(undefined);
    h.bridge.archiveInvoiceDocuments.mockReset();
    h.bridge.archiveInvoiceDocuments.mockResolvedValue([
      {
        kind: "pdf",
        archivedPath: "/books/invoices/Alpha Co/2026/INV-0001-v1.pdf",
        sha256: "a".repeat(64),
        version: 1,
        deduplicated: false,
        specSha256: "b".repeat(64),
      },
    ]);
    t = openTestDb({ newBook: true, modules: ["business"] });
    repos = t.repos;
    biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
    alpha = await createCustomer(repos, {
      business_id: biz.id,
      name: "Alpha Co",
      billing_emails: "ap@alpha.example.com",
    });
  });
  afterEach(() => vi.useRealTimers());

  function connect(sendAs?: string) {
    h.store.set("outlook", {
      clientId: "11111111-2222-3333-4444-555555555555",
      connections: {
        [`/books/fin-app.db::${biz.id}`]: {
          connectionId: "c0123456789abcdef",
          address: "billing@mine.example.com",
          name: null,
          ...(sendAs ? { sendAs } : {}),
        },
      },
    });
  }
  const sendCalls = () => h.invoke.mock.calls.filter(([cmd]) => cmd === "outlook_send");

  async function openReview() {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 10000 }],
    });
    const inv = await issueInvoice(repos, d.id, { issueDate: addDaysIso(TODAY, -30) });
    render(<InvoicesPage repos={repos} onOpenPage={vi.fn()} focusInvoiceId={inv.id} />);
    await screen.findByRole("region", { name: "Invoice detail" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Send" }));
    const dlg = await screen.findByRole("dialog");
    return { user, dlg: within(dlg), dialog: dlg };
  }

  it("defaults the test address to the send-as alias when one is set", async () => {
    connect("alias@mine.example.com");
    const { dialog } = await openReview();
    const addr = () =>
      dialog.querySelector('[data-testid="test-send-address"]') as HTMLInputElement;
    await waitFor(() => expect(addr().value).toBe("alias@mine.example.com"));
  });

  it("defaults to the account address without an alias", async () => {
    connect();
    const { dialog } = await openReview();
    const addr = dialog.querySelector('[data-testid="test-send-address"]') as HTMLInputElement;
    await waitFor(() => expect(addr.value).toBe("billing@mine.example.com"));
  });

  it("a test send while another send holds the dialog says it is in progress and sends nothing", async () => {
    connect();
    h.invoke.mockImplementation((cmd) =>
      cmd === "outlook_send" ? new Promise<never>(() => {}) : Promise.resolve(undefined),
    );
    const { user, dlg } = await openReview();
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    const err = await h.control.props!.send("me@test.example.com").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendInProgressError);
    expect(testSendErrorText(err)).toBe("Another send is in progress — try again in a moment.");
    expect(sendCalls()).toHaveLength(1);
  });
});
