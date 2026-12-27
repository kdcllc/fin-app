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
import { TestSendControl } from "../src/components";
import { SendInProgressError, testSendErrorText } from "../src/components/EmailReviewDialog";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";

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
  opener: {
    openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
    revealItemInDir: vi.fn<(path: string) => Promise<void>>(async () => {}),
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

function connect(sendAs?: string) {
  h.store.set("outlook", {
    clientId: CLIENT_ID,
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

describe("TSD-10: the default recipient", () => {
  it("is the sending alias when one is set, and the account address otherwise", async () => {
    connect("alias@mine.example.com");
    const inv = await issued(10000);
    await openDetail(inv.id);
    await review("Send");
    await waitFor(() => expect(addr().value).toBe("alias@mine.example.com"));
  });
});

describe("TSD-9: a test send that cannot start, and an expired sign-in", () => {
  it("a test send while another send holds the dialog rejects with a sentence and sends nothing", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    // The real send never finishes, so it holds the dialog.
    h.invoke.mockImplementation((cmd) =>
      cmd === "outlook_send" ? new Promise<never>(() => {}) : Promise.resolve(undefined),
    );
    const { user, dlg } = await review("Send");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    const err = await h.control.props!.send("me@test.example.com").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendInProgressError);
    expect(testSendErrorText(err)).toBe("Another send is in progress — try again in a moment.");
    expect(sendCalls()).toHaveLength(1);
  });

  it("the control says so instead of reporting a sent test", async () => {
    const user = userEvent.setup();
    render(
      <TestSendControl
        defaultAddress="me@test.example.com"
        send={() => Promise.reject(new SendInProgressError())}
        errorText={testSendErrorText}
      />,
    );
    await user.click(screen.getByTestId("test-send-button"));
    expect(
      await screen.findByText(/Another send is in progress — try again in a moment/),
    ).toBeTruthy();
    expect(screen.queryByText(/Test sent to/)).toBeNull();
  });

  it("a sign_in_expired test send offers Connect again", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    h.invoke.mockRejectedValueOnce({ code: "sign_in_expired", message: "x" });
    const { user, dlg } = await review("Send");
    await user.click(testBtn());
    await dlg.findByText(/Test not sent: The Outlook sign-in has expired/);
    expect(screen.getByTestId("test-send-connect")).toBeTruthy();
  });

  it("the control calls onConnectAgain from Connect again and then drops the error", async () => {
    const user = userEvent.setup();
    const again = vi.fn(async () => undefined);
    render(
      <TestSendControl
        defaultAddress="me@test.example.com"
        send={() => Promise.reject({ code: "sign_in_expired", message: "x" })}
        errorText={testSendErrorText}
        onConnectAgain={again}
      />,
    );
    await user.click(screen.getByTestId("test-send-button"));
    await user.click(await screen.findByRole("button", { name: "Connect again" }));
    expect(again).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText(/Test not sent/)).toBeNull());
    expect(screen.queryByRole("button", { name: "Connect again" })).toBeNull();
  });

  it("without onConnectAgain there is no Connect again button", async () => {
    const user = userEvent.setup();
    render(
      <TestSendControl
        defaultAddress="me@test.example.com"
        send={() => Promise.reject({ code: "sign_in_expired", message: "x" })}
        errorText={testSendErrorText}
      />,
    );
    await user.click(screen.getByTestId("test-send-button"));
    await screen.findByText(/sign-in has expired/);
    expect(screen.queryByRole("button", { name: "Connect again" })).toBeNull();
  });
});
