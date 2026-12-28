// @vitest-environment jsdom
// Goal flow: in chat, create a card account and pay a recurring bill from it at a different
// amount; the Dashboard then shows the bill as paid with "usually about". LLM and Tauri mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmModelInfo,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
} from "../src/core";
import type { AiSettings } from "../src/ai-settings";
import { openTestDb, type TestDb } from "./support/test-db";

type Step = { content?: string; toolCalls?: LlmToolCall[] };
const script = vi.hoisted(() => ({ steps: [] as Step[] }));

class ScriptedProvider implements LlmProvider {
  async chat(_req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    const step = script.steps.shift();
    if (!step) throw new Error("scripted provider exhausted");
    if (step.content) onEvent({ kind: "token", text: step.content });
    return {
      message: { role: "assistant", content: step.content ?? "", toolCalls: step.toolCalls },
      cancelled: false,
    };
  }
  async cancel(): Promise<void> {}
}

const SETTINGS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: "qwen3.5:9b",
  numCtx: 16384,
  sqlToolEnabled: false,
};
const MODEL: LlmModelInfo = {
  name: "qwen3.5:9b",
  digest: "d",
  sizeBytes: 6e9,
  capabilities: ["completion", "tools"],
  contextLength: null,
  parameterSize: "9B",
  quantization: "Q4_K_M",
  family: null,
  license: null,
  remote: false,
};

vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0.9.1",
    baseUrl: SETTINGS.baseUrl,
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [MODEL],
  hardwareProfile: async () => ({
    os: "linux",
    arch: "x86_64",
    cpuModel: "Test CPU",
    physicalCores: 8,
    logicalCores: 16,
    totalRamBytes: 62 * 2 ** 30,
    cpuFeatures: [],
    gpus: [],
    primaryGpu: null,
  }),
  createOllamaProvider: () => new ScriptedProvider(),
  createReadonlySqlPort: () => ({ query: async () => [] }),
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: async () => ({ ...SETTINGS }) };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";
import { DashboardPage } from "../src/pages/DashboardPage";

let t: TestDb;
beforeEach(() => {
  forgetChat();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 2, 20, 12));
  t = openTestDb();
  script.steps = [];
});
afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

async function turn(user: ReturnType<typeof userEvent.setup>, text: string, toolCall: LlmToolCall) {
  script.steps.push({ toolCalls: [toolCall] }, { content: "Please confirm the card above." });
  const input = (await screen.findByRole("textbox", {
    name: "Your question",
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  await user.type(input, text);
  await user.click(screen.getByRole("button", { name: "Send" }));
  await user.click(await screen.findByRole("button", { name: /^Confirm/ }));
}

describe("chat creates a card, pays a recurring bill from it, and the Dashboard shows it paid", () => {
  it("accepts a payment that differs from the expected amount", async () => {
    const power = await t.repos.payees.insert({ name: "Sample Power Co" });
    await t.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: 5,
      expected_amount_cents: 8000,
    });
    const user = userEvent.setup();
    render(<ChatPage repos={t.repos} />);

    await turn(user, "Add a card account", {
      id: "c1",
      name: "ledger_prepare_create_account",
      arguments: {
        name: "Sample Card",
        parent: "Liabilities",
        subtype: "credit card",
        opening_balance: 250,
      },
    });
    await screen.findByText(/Created account Liabilities:Sample Card/);
    const card = (await t.repos.accounts.list()).find((a) => a.name === "Sample Card");
    expect(card).toBeDefined();
    // The invented opening balance of 250 is stored as 25000 cents owed on the new account.
    const opening = await t.db.select<{ amount_cents: number }>(
      "SELECT amount_cents FROM splits WHERE account_id = ?",
      [card?.id ?? -1],
    );
    expect(opening.map((r) => r.amount_cents)).toEqual([-25000]);

    await turn(user, "I paid the power bill", {
      id: "c2",
      name: "ledger_prepare_add_transaction",
      arguments: {
        kind: "payment",
        payee: "Sample Power Co",
        amount: 87.12,
        account: "Sample Card",
        date: "2026-03-12",
      },
    });
    await screen.findByText(/Added a \$87\.12 payment on 2026-03-12/);
    const payments = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    expect(payments.map((p) => p.amount_cents)).toEqual([8712]);
    expect(payments[0].account_id).toBe(card?.id);
    cleanup();

    render(<DashboardPage repos={t.repos} />);
    const list = await screen.findByRole("list", { name: "Recurring bills this month" });
    const row = await within(list).findByText(/usually about/);
    expect(row.parentElement?.textContent).toBe("Paid $87.12 · usually about $80.00");
    const toPay = await screen.findByRole("region", { name: "Bills to pay" });
    expect(within(toPay).getByText(/Nothing is overdue/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Record payment: Sample Power Co/ })).toBeNull();
  });
});
