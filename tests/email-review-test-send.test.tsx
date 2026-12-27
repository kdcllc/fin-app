// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
  bridge: {
    archiveInvoiceDocuments: vi.fn(),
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

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;

function connect() {
  h.store.set("outlook", {
    clientId: CLIENT_ID,
    connections: {
      [`/books/fin-app.db::${biz.id}`]: {
        connectionId: "c0123456789abcdef",
        address: "billing@mine.example.com",
        name: null,
      },
    },
  });
}

function sendCalls() {
  return h.invoke.mock.calls.filter(([cmd]) => cmd === "outlook_send");
}

async function issued(cents: number, daysOverdue = 0) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: cents }],
  });
  return issueInvoice(repos, d.id, { issueDate: addDaysIso(TODAY, -(30 + daysOverdue)) });
}

async function openDetail(id: number, r: Repositories = repos) {
  render(<InvoicesPage repos={r} onOpenPage={vi.fn()} focusInvoiceId={id} />);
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

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
  h.store.clear();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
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
  h.bridge.archiveStatementPdf.mockReset();
  h.bridge.archiveStatementPdf.mockResolvedValue({
    kind: "pdf",
    archivedPath: "/books/invoices/Alpha Co/2026/statement.pdf",
    sha256: "c".repeat(64),
    version: 1,
    deduplicated: false,
    specSha256: null,
  });
  t = openTestDb({ newBook: true, modules: ["business"] });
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

function addr() {
  return screen
    .getByRole("dialog")
    .querySelector('[data-testid="test-send-address"]') as HTMLInputElement;
}
function testBtn() {
  return screen
    .getByRole("dialog")
    .querySelector('[data-testid="test-send-button"]') as HTMLButtonElement;
}

describe("review dialog, Send to me", () => {
  it("sends the edited subject and message with [Test] and the attachments to the typed address, and records nothing", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    expect(addr().value).toBe("billing@mine.example.com");
    const subject = dlg.getByLabelText("Subject");
    await user.clear(subject);
    await user.type(subject, "My edited subject");
    const msg = dlg.getByLabelText("Message");
    await user.clear(msg);
    await user.type(msg, "Edited body");
    await user.clear(addr());
    await user.type(addr(), "me@test.example.com");
    await user.click(testBtn());
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    const message = (sendCalls()[0][1] as { message: Record<string, unknown> }).message;
    expect(message).toMatchObject({
      to: ["me@test.example.com"],
      cc: [],
      subject: "[Test] My edited subject",
      body: "Edited body",
      attachments: [PDF],
    });
    await dlg.findByText(/Test sent to me@test.example.com/);
    // Nothing recorded: dialog still open, invoice not sent, file not marked emailed.
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
    const docs = await repos.invoices.listDocuments(inv.id);
    expect(docs.length).toBeGreaterThan(0);
    expect(docs.every((d) => d.emailed_at === null)).toBe(true);
    expect(screen.queryByText(/sent with Outlook/)).toBeNull();
  });

  it("an invalid address disables the button and sends nothing", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    await user.clear(addr());
    await user.type(addr(), "not-an-address");
    expect(testBtn().disabled).toBe(true);
    expect(dlg.getByText(/Enter one email address/)).toBeTruthy();
    await user.click(testBtn());
    expect(sendCalls()).toHaveLength(0);
    await user.clear(addr());
    await user.type(addr(), "a@b.example.com, c@d.example.com");
    expect(testBtn().disabled).toBe(true);
  });

  it("is hidden when the mail program is used (no Outlook connection)", async () => {
    const inv = await issued(10000);
    await openDetail(inv.id);
    await review("Send");
    expect(screen.queryByTestId("test-send")).toBeNull();
    expect(screen.queryByTestId("test-send-button")).toBeNull();
  });

  it("an Outlook failure shows the error text and records nothing", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    h.invoke.mockRejectedValueOnce({ code: "offline", message: "x" });
    const { user, dlg } = await review("Send");
    await user.click(testBtn());
    await dlg.findByText(/Test not sent: Could not reach Microsoft/);
    expect(sendCalls()).toHaveLength(1);
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
    expect(testBtn().disabled).toBe(false);
  });

  it("a test send does not stop a later real send, which still records and marks the file", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    await user.click(testBtn());
    await dlg.findByText(/Test sent to/);
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/sent with Outlook to ap@alpha.example.com/);
    expect(sendCalls()).toHaveLength(2);
    const real = (sendCalls()[1][1] as { message: { subject: string } }).message;
    expect(real.subject.startsWith("[Test]")).toBe(false);
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).not.toBeNull();
    await waitFor(async () => {
      const docs = await repos.invoices.listDocuments(inv.id);
      expect(docs.some((d) => d.emailed_at !== null)).toBe(true);
    });
  });
});
