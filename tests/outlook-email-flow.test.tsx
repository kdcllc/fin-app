// @vitest-environment jsdom
// The whole path with the real pages and core: enter the application ID, connect, send an invoice,
// and what is marked in the book. Only the Tauri boundary is mocked (`invoke`, the settings store,
// the opener and the archive bridge).
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  createEstimate,
  getInvoiceDetail,
  issueInvoice,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";
import { EstimatesPage } from "../src/modules/business/pages/EstimatesPage";
import { OutlookConnection } from "../src/modules/business/pages/settings/OutlookConnection";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
  bridge: {
    archiveInvoiceDocuments: vi.fn(),
    archiveEstimateDocuments: vi.fn(),
    archiveStatementPdf: vi.fn(),
    attachInvoiceFile: vi.fn(),
    deleteInvoiceFiles: vi.fn(),
  },
  opener: {
    openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
    revealItemInDir: vi.fn<(path: string) => Promise<void>>(async () => {}),
  },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => structuredClone(h.store.get(k)),
      set: async (k: string, v: unknown) => void h.store.set(k, structuredClone(v)),
      save: async () => undefined,
    };
  }),
}));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/fin-app.db" }),
}));
vi.mock("../src/modules/business/invoice-files", () => h.bridge);
vi.mock("@tauri-apps/plugin-opener", () => h.opener);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: () => null,
}));
vi.mock("../src/modules/business/pages/InvoiceXlsxImportWizard", () => ({
  InvoiceXlsxImportWizard: () => null,
}));

const TODAY = "2026-12-15";
const CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const PDF = "/books/invoices/Alpha Co/2026/INV-0001-v1.pdf";
/** Text a server could echo; it must never end up in the settings store or the book. */
const SECRET = "MARKSECRET-flow-8d41";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let onOpenPage: Mock<NonNullable<ComponentProps<typeof InvoicesPage>["onOpenPage"]>>;

function sendCalls() {
  return h.invoke.mock.calls.filter(([cmd]) => cmd === "outlook_send");
}

function callsOf(cmd: string) {
  return h.invoke.mock.calls.filter(([c]) => c === cmd);
}

/** What the Rust side would answer: connect gives an account, the rest succeed. */
function backend() {
  h.invoke.mockImplementation(async (cmd) => {
    if (cmd === "outlook_connect") return { address: "billing@mine.example.com", name: null };
    if (cmd === "outlook_has_sign_in") return true;
    return undefined;
  });
}

async function issued(cents: number, daysOverdue = 0) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: cents }],
  });
  return issueInvoice(repos, d.id, { issueDate: addDaysIso(TODAY, -(30 + daysOverdue)) });
}

/** Settings, Email tab: save the application ID and connect. */
async function enterIdAndConnect() {
  const user = userEvent.setup();
  render(<OutlookConnection businessId={biz.id} />);
  await user.type(await screen.findByLabelText("Application (client) ID"), CLIENT_ID);
  await user.click(screen.getByRole("button", { name: "Save ID" }));
  await screen.findByText("Application ID saved.");
  await user.click(screen.getByRole("button", { name: "Connect Outlook…" }));
  await screen.findByText("billing@mine.example.com");
  cleanup();
}

async function openDetail(id: number) {
  render(<InvoicesPage repos={repos} onOpenPage={onOpenPage} focusInvoiceId={id} />);
  await screen.findByRole("region", { name: "Invoice detail" });
}

async function review(buttonName: string, viaMenu = false) {
  const user = userEvent.setup();
  if (viaMenu) {
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: buttonName }));
  } else {
    await user.click(screen.getByRole("button", { name: buttonName }));
  }
  const dlg = await screen.findByRole("dialog");
  return { user, dlg: within(dlg) };
}

async function bookDump(): Promise<string> {
  const tables = await t.db.select<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  );
  const rows: unknown[] = [];
  for (const { name } of tables) rows.push(await t.db.select(`SELECT * FROM "${name}"`));
  return JSON.stringify(rows);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
  h.store.clear();
  h.invoke.mockReset();
  backend();
  h.opener.openUrl.mockReset();
  h.opener.openUrl.mockResolvedValue(undefined);
  h.opener.revealItemInDir.mockReset();
  h.bridge.archiveInvoiceDocuments.mockReset();
  h.bridge.archiveInvoiceDocuments.mockResolvedValue([
    {
      kind: "pdf",
      archivedPath: PDF,
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: "b".repeat(64),
    },
  ]);
  h.bridge.archiveEstimateDocuments.mockReset();
  h.bridge.archiveEstimateDocuments.mockResolvedValue([
    {
      kind: "pdf",
      archivedPath: "/books/invoices/Alpha Co/estimates/2026/est.pdf",
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: "b".repeat(64),
    },
  ]);
  onOpenPage = vi.fn();
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    billing_emails: "ap@alpha.example.com",
  });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("from settings to sent", () => {
  it("enter the ID, connect, send an edited email, and every page shows the invoice as sent", async () => {
    await enterIdAndConnect();
    const connectArgs = callsOf("outlook_connect")[0][1] as {
      clientId: string;
      connectionId: string;
    };
    expect(connectArgs.clientId).toBe(CLIENT_ID);

    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    expect(dlg.getByText("billing@mine.example.com")).toBeTruthy();
    const subject = dlg.getByLabelText("Subject");
    await user.clear(subject);
    await user.type(subject, "Edited subject");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/sent with Outlook to ap@alpha.example.com/);

    expect(sendCalls()).toHaveLength(1);
    expect(sendCalls()[0][1]).toEqual({
      clientId: CLIENT_ID,
      connectionId: connectArgs.connectionId,
      message: {
        to: ["ap@alpha.example.com"],
        cc: [],
        subject: "Edited subject",
        body: expect.stringContaining(inv.number as string),
        attachments: [PDF],
      },
    });
    expect(h.opener.openUrl).not.toHaveBeenCalled();
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).not.toBeNull();

    // A register opened afterwards shows it as sent.
    cleanup();
    await openDetail(inv.id);
    expect(screen.getByText(/^Sent \d{4}-\d{2}-\d{2}/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Mark sent" })).toBeNull();
  });

  it.each([
    ["offline", /Could not reach Microsoft/],
    ["send_unknown", /may have been sent/],
    ["sign_in_expired", /sign-in has expired/],
  ] as const)("%s marks nothing and keeps the text", async (code, text) => {
    await enterIdAndConnect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    const subject = dlg.getByLabelText("Subject");
    await user.clear(subject);
    await user.type(subject, "Kept subject");
    h.invoke.mockRejectedValueOnce({ code, message: `refused ${SECRET}` });
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await dlg.findByText(text);
    expect(sendCalls()).toHaveLength(1);
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
    expect((dlg.getByLabelText("Subject") as HTMLInputElement).value).toBe("Kept subject");
    cleanup();
    await openDetail(inv.id);
    expect(screen.queryByText(/^Sent \d{4}-\d{2}-\d{2}/)).toBeNull();
    expect(screen.getByRole("button", { name: "Mark sent" })).toBeTruthy();
  });

  it("after Disconnect, Send goes the mail program way and never calls Outlook", async () => {
    await enterIdAndConnect();
    const connectionId = (callsOf("outlook_connect")[0][1] as { connectionId: string })
      .connectionId;
    const user = userEvent.setup();
    render(<OutlookConnection businessId={biz.id} />);
    await user.click(await screen.findByRole("button", { name: "Disconnect" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }),
    );
    await screen.findByRole("button", { name: "Connect Outlook…" });
    expect(callsOf("outlook_disconnect")).toEqual([["outlook_disconnect", { connectionId }]]);
    cleanup();

    const inv = await issued(10000);
    await openDetail(inv.id);
    const r = await review("Send");
    expect(r.dlg.queryByRole("button", { name: "Send" })).toBeNull();
    await r.user.click(r.dlg.getByRole("button", { name: "Open in mail program" }));
    await screen.findByText(/Email opened/);
    expect(h.opener.openUrl).toHaveBeenCalledTimes(1);
    expect(sendCalls()).toHaveLength(0);
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).not.toBeNull();
  });

  it("the settings store and the book hold none of the secrets that passed through", async () => {
    await enterIdAndConnect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    // The backend's own answer carries secret text; it is shown at most, never stored.
    h.invoke.mockRejectedValueOnce({ code: "rejected", message: `Refused ${SECRET}` });
    await user.click(dlg.getByRole("button", { name: "Send" }));
    // The raw provider text is never shown, so the secret in it cannot reach the screen.
    await dlg.findByText("Outlook couldn't complete this. Try again.");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/sent with Outlook/);
    const stored = JSON.stringify([...h.store.entries()]);
    expect(stored).toContain("billing@mine.example.com");
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toMatch(/token|secret|password/i);
    expect(await bookDump()).not.toContain(SECRET);
  });
});

describe("the dialog's link to the Email tab", () => {
  it("opens Business settings, Email tab, of that business from Send", async () => {
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    await user.click(dlg.getByRole("link", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings", {
      businessId: biz.id,
      businessTab: "email",
    });
  });

  it("opens the same tab from Remind", async () => {
    const inv = await issued(10000, 5);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send reminder");
    await user.click(dlg.getByRole("link", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings", {
      businessId: biz.id,
      businessTab: "email",
    });
  });

  it("opens the same tab from an estimate", async () => {
    const est = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      issue_date: "2026-12-01",
      lines: [
        {
          kind: "item",
          description: "Design work",
          quantity_milli: 1000,
          unit_price_cents: 50000,
          taxable: true,
        },
      ],
    });
    const user = userEvent.setup();
    render(<EstimatesPage repos={repos} onOpenPage={onOpenPage} />);
    const table = await screen.findByRole("table", { name: "Estimates" });
    await user.click(await within(table).findByText(est.number ?? ""));
    await screen.findByRole("region", { name: "Estimate detail" });
    await user.click(screen.getByRole("button", { name: "Send" }));
    const dlg = within(await screen.findByRole("dialog"));
    await waitFor(() =>
      expect(dlg.getByRole("link", { name: "Open Business settings" })).toBeTruthy(),
    );
    await user.click(dlg.getByRole("link", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings", {
      businessId: biz.id,
      businessTab: "email",
    });
  });
});
