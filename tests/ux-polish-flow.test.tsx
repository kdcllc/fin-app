// @vitest-environment jsdom
// Cross-feature flows for the December 2026 UX polish goal, on a real test DB.
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
  PdfPort,
  PdfTextDocument,
  Repositories,
} from "../src/core";
import type { AiSettings } from "../src/ai-settings";
import type { AppSettings } from "../src/settings";
import { forgetChat } from "../src/pages/chat-session";
import { formatCents } from "../src/ui-format";
import { openTestDb, type TestDb } from "./support/test-db";

/** Scripted provider: records every request; waits for a gate unless `auto`. */
class ScriptedProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  gates: ((answer: string) => void)[] = [];
  auto = false;
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    const answer = this.auto
      ? "auto answer"
      : await new Promise<string>((resolveGate) => {
          this.gates.push(resolveGate);
        });
    onEvent({ kind: "token", text: answer });
    return { message: { role: "assistant", content: answer }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

const LIGHT = "light-m";
const VISION = "vision-m";

let t: TestDb;
let provider: ScriptedProvider;
let repos: Repositories;
let aiSettings: AiSettings;
let persistedSettings: AppSettings;
const dbStub = { marker: "db" };
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos }));

vi.mock("../src/book", () => ({ openBook: (path: string) => openBookMock(path) }));
vi.mock("../src/backup", () => ({ runScheduledBackupIfDue: async () => ({ status: "skipped" }) }));
vi.mock("../src/updater", () => ({ checkForUpdate: async () => ({ status: "none" }) }));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ ...persistedSettings }),
  updateSettings: async (patch: Partial<AppSettings>) => {
    persistedSettings = { ...persistedSettings, ...patch };
    return { ...persistedSettings };
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0",
    baseUrl: "",
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [
    {
      name: "light-m",
      digest: "light-m",
      sizeBytes: 6e9,
      capabilities: ["completion", "tools"],
      contextLength: null,
      parameterSize: "9B",
      quantization: "Q4_K_M",
      family: null,
      license: null,
      remote: false,
    },
    {
      name: "vision-m",
      digest: "vision-m",
      sizeBytes: 6e9,
      capabilities: ["completion", "vision"],
      contextLength: null,
      parameterSize: "9B",
      quantization: "Q4_K_M",
      family: null,
      license: null,
      remote: false,
    },
  ],
  hardwareProfile: async () => ({}),
  createOllamaProvider: () => provider,
  createReadonlySqlPort: () => null,
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: async () => ({ ...aiSettings }) };
});
vi.mock("../src/pages/DashboardPage", () => ({
  DashboardPage: () => (
    <section>
      <h1>Dashboard</h1>
    </section>
  ),
}));
vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));

import App from "../src/App";
import { ChatPage } from "../src/pages/ChatPage";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { StatementsPage } from "../src/pages/StatementsPage";

beforeEach(() => {
  // Only Date is faked so timers, promises and user-event keep working.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
  forgetChat();
  t = openTestDb();
  repos = t.repos;
  provider = new ScriptedProvider();
  aiSettings = {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: LIGHT,
    numCtx: 16384,
    sqlToolEnabled: false,
  } as AiSettings;
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  } as AppSettings;
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

async function seedPayment(date: string, cents: number, memo: string) {
  const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
  const utilities = await t.repos.categories.insert({ name: "Utilities" });
  const groceries = await t.repos.categories.insert({ name: "Groceries" });
  const power = await t.repos.payees.insert({ name: "Power Co" });
  const payment = await t.repos.payments.insert({
    payee_id: power.id,
    account_id: checking.id,
    category_id: utilities.id,
    date,
    amount_cents: cents,
    memo,
    source: "manual",
  });
  return { checking, utilities, groceries, power, payment };
}

const nav = () => screen.getByRole("navigation", { name: "Main" });
const go = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(within(nav()).getByRole("button", { name }));

describe("ux-polish flows", () => {
  it("flow A: recategorizing a reconciled December payment keeps it reconciled and moves it in Manage Entities", async () => {
    const s = await seedPayment("2026-12-03", 9000, "electric");
    await t.db.execute(
      `UPDATE splits SET reconcile_state = 'y'
       WHERE transaction_id = ? AND account_id IN
         (SELECT id FROM accounts WHERE type IN ('ASSET', 'LIABILITY'))`,
      [s.payment.id],
    );
    expect((await t.repos.payments.get(s.payment.id))?.reconcile_state).toBe("y");

    const user = userEvent.setup();
    const payments = render(<PaymentsPage repos={t.repos} />);
    const table = () => within(screen.getByRole("table", { name: "Payments" }));
    expect(screen.getByText("December 2026")).toBeTruthy();
    const row = (await table().findByText("electric")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    await user.selectOptions(within(editDialog).getByLabelText("Category"), "Groceries");
    await user.click(within(editDialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Payment updated.");

    const saved = await t.repos.payments.get(s.payment.id);
    expect(saved).toMatchObject({
      category_id: s.groceries.id,
      amount_cents: 9000,
      date: "2026-12-03",
      reconcile_state: "y",
    });
    payments.unmount();

    render(<EntityManagementPage repos={t.repos} />);
    await screen.findByRole("heading", { level: 2, name: /^Payees · 2026/ });
    await waitFor(() => expect(screen.queryByText("Loading activity…")).toBeNull());
    await user.click(screen.getByRole("tab", { name: "Categories" }));
    const cats = screen.getByRole("listbox", { name: "Categories" });
    const groceriesRow = within(cats).getByRole("option", { name: "Groceries" });
    const figures = groceriesRow.querySelector(".entity-row__figures")!.textContent;
    expect(figures).toContain("1 tx");
    expect(figures).toContain(formatCents(9000));
    expect(within(cats).queryByRole("option", { name: "Utilities" })).toBeNull();
  });

  it("flow B: an Ask request survives navigating to Payments and its answer is shown on return", async () => {
    await seedPayment("2026-12-03", 9000, "electric");
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await go(user, "Ask");
    const composer = () => screen.getByLabelText("Your question") as HTMLTextAreaElement;
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "How much on power?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.requests).toHaveLength(1));

    await go(user, "Payments");
    expect(await screen.findByText("December 2026")).toBeTruthy();
    await within(screen.getByRole("table", { name: "Payments" })).findByText("electric");

    provider.gates[0]?.("You spent a little on power.");
    await waitFor(async () => expect(await repos.chat.listConversations()).toHaveLength(1));

    await go(user, "Ask");
    expect(await screen.findByText("You spent a little on power.")).toBeTruthy();
    expect(provider.requests).toHaveLength(1);
  });

  it("flow C: Statements requests the Statements model and Ask requests the Ask model", async () => {
    aiSettings = { ...aiSettings, primaryModel: LIGHT, statementsModel: VISION } as AiSettings;
    provider.auto = true;
    const user = userEvent.setup();

    // Ask
    const ask = render(<ChatPage repos={t.repos} />);
    const composer = () => screen.getByLabelText("Your question") as HTMLTextAreaElement;
    await waitFor(() => expect(composer().disabled).toBe(false));
    await user.type(composer(), "Hello");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(provider.requests.length).toBeGreaterThan(0));
    expect(provider.requests.map((r) => r.model)).toEqual(provider.requests.map(() => LIGHT));
    ask.unmount();
    const askCount = provider.requests.length;

    // Statements PDF processing (text-layer PDF whose balance check fails; no model prop, so
    // the AI settings and Ollama are probed)
    const doc = JSON.parse(
      readFileSync(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          "fixtures/statements/pdf/bank-columns-bad-total.runs.json",
        ),
        "utf8",
      ),
    ) as PdfTextDocument;
    const port: PdfPort = {
      async extractText() {
        return doc;
      },
      async renderPage() {
        return new Uint8Array([1]);
      },
      async ocrPage() {
        throw new Error("ocr not expected");
      },
      async ocrStatus() {
        return { installed: true, dir: "/m", models: [] };
      },
    } as PdfPort;
    render(
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => "/fx/bad-total.pdf"}
        pdfPort={port}
        active
      />,
    );
    // the text parser fails, so the automatic run reads the pages with the Statements model
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await waitFor(() => expect(provider.requests.length).toBeGreaterThan(askCount));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Read again" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    const statementModels = provider.requests.slice(askCount).map((r) => r.model);
    expect(statementModels.length).toBeGreaterThan(0);
    expect(statementModels.every((m) => m === VISION)).toBe(true);
    expect(statementModels).not.toContain(LIGHT);
  });
});

void React;
