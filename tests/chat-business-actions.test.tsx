// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
} from "../src/core";
import { setModuleInstalled } from "../src/core";
import { createBusiness, createCustomer } from "../src/core/business/businesses";
import { createDraft } from "../src/core/business/invoices";
import type { AiSettings } from "../src/ai-settings";
import { openTestDb, type TestDb } from "./support/test-db";

type Step = { events?: LlmStreamEvent[]; content?: string; toolCalls?: LlmToolCall[] };

class FakeProvider implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(public steps: Step[]) {}
  async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    const step = this.steps.shift();
    if (!step) throw new Error("fake provider script exhausted");
    for (const e of step.events ?? []) onEvent(e);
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

vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0.9.1",
    baseUrl: SETTINGS.baseUrl,
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [
    {
      name: "qwen3.5:9b",
      digest: "x",
      sizeBytes: 6e9,
      capabilities: ["completion", "tools"],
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
  return { ...actual, loadAiSettings: async () => ({ ...SETTINGS }) };
});

const filesMock = vi.hoisted(() => ({ deleteInvoiceFiles: vi.fn() }));
vi.mock("../src/modules/business/invoice-files", () => filesMock);

import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";

let t: TestDb;
let provider: FakeProvider;
let businessId: number;
let customerId: number;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 2, 15, 12, 0, 0));
  t = openTestDb();
  forgetChat(t.repos);
  const biz = await createBusiness(t.repos, { name: "Acme" });
  businessId = biz.id;
  const c = await createCustomer(t.repos, {
    business_id: biz.id,
    name: "Alpha Corp",
    external_id: "ALP",
    default_rate_cents: 8500,
  });
  customerId = c.id;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  t.close();
});

const prepareCall = (): LlmToolCall => ({
  id: "c1",
  name: "prepare_create_invoice",
  arguments: {
    customer: "Alpha",
    period_start: "2026-03-01",
    period_end: "2026-03-14",
    lines: [{ description: "Design", hours: 7.5 }],
  },
});
const prepareThenAnswer = (): FakeProvider =>
  new FakeProvider([
    { toolCalls: [prepareCall()] },
    { events: [{ kind: "token", text: "Prepared." }], content: "Prepared." },
  ]);

async function openChat() {
  const user = userEvent.setup({ advanceTimers: () => {} });
  const view = render(<ChatPage repos={t.repos} />);
  const root = within(view.container);
  const input = (await root.findByRole("textbox", {
    name: "Your question",
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  return { user, root, input, view };
}

async function ask(text = "bill alpha") {
  const ctx = await openChat();
  await ctx.user.type(ctx.input, text);
  await ctx.user.click(ctx.root.getByRole("button", { name: "Send" }));
  return ctx;
}

const invoiceCount = async (): Promise<number> =>
  (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoices"))[0].n;

async function storedAction() {
  const rows = await t.db.select<{
    id: number;
    action_status: string | null;
    action_result_json: string | null;
  }>(
    "SELECT id, action_status, action_result_json FROM chat_tool_calls WHERE tool_name LIKE 'prepare_%'",
  );
  return rows[0];
}

describe("chat business action cards", () => {
  it("renders the prepared action as a card with Confirm and Cancel and writes nothing", async () => {
    provider = prepareThenAnswer();
    const { root } = await ask();
    const confirm = await root.findByRole("button", { name: /^Confirm/ });
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    expect(root.getByRole("button", { name: /^Cancel/ })).toBeTruthy();
    const card = confirm.closest("section") as HTMLElement;
    expect(card.querySelector("dl")).not.toBeNull();
    expect(card.textContent).toContain("Alpha Corp");
    expect(await invoiceCount()).toBe(0);
    expect((await storedAction()).action_status).toBe("pending");
  });

  it("Confirm creates the invoice, persists confirmed and offers Open invoice", async () => {
    provider = prepareThenAnswer();
    const onOpen = vi.fn();
    const user = userEvent.setup({ advanceTimers: () => {} });
    const view = render(<ChatPage repos={t.repos} onOpenPage={onOpen} />);
    const root = within(view.container);
    const input = (await root.findByRole("textbox", { name: "Your question" })) as HTMLElement;
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    await user.type(input, "bill alpha");
    await user.click(root.getByRole("button", { name: "Send" }));
    await user.click(await root.findByRole("button", { name: /^Confirm/ }));
    await root.findByText("Confirmed.");
    expect(await invoiceCount()).toBe(1);
    const row = await storedAction();
    expect(row.action_status).toBe("confirmed");
    expect(JSON.parse(row.action_result_json as string).ok).toBe(true);
    expect(root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
    await user.click(root.getByRole("button", { name: "Open invoice" }));
    expect(onOpen).toHaveBeenCalledWith("invoices", { invoiceId: expect.any(Number) });
  });

  it("Cancel persists cancelled and writes nothing", async () => {
    provider = prepareThenAnswer();
    const { user, root } = await ask();
    await user.click(await root.findByRole("button", { name: /^Cancel/ }));
    await root.findByText(/Cancelled — nothing was changed/);
    expect(await invoiceCount()).toBe(0);
    expect((await storedAction()).action_status).toBe("cancelled");
    expect(root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
  });

  it("shows an alert and persists failed when the execution fails", async () => {
    provider = prepareThenAnswer();
    const { user, root } = await ask();
    const confirm = await root.findByRole("button", { name: /^Confirm/ });
    await t.db.execute("DELETE FROM customers WHERE id = ?", [customerId]);
    await user.click(confirm);
    const alert = await root.findByRole("alert");
    expect(alert.textContent).toContain("Failed");
    expect(await invoiceCount()).toBe(0);
    const row = await storedAction();
    expect(row.action_status).toBe("failed");
    expect(JSON.parse(row.action_result_json as string).ok).toBe(false);
  });

  it("restores the final state after a reload", async () => {
    provider = prepareThenAnswer();
    const first = await ask();
    await first.user.click(await first.root.findByRole("button", { name: /^Confirm/ }));
    await first.root.findByText("Confirmed.");
    cleanup();
    const second = await openChat();
    await second.root.findByText("Confirmed.");
    expect(second.root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
    expect(await invoiceCount()).toBe(1);
  });

  it("keeps a pending card actionable after a reload", async () => {
    provider = prepareThenAnswer();
    await ask();
    await waitFor(async () => expect((await storedAction())?.action_status).toBe("pending"));
    cleanup();
    const second = await openChat();
    expect(await second.root.findByRole("button", { name: /^Confirm/ })).toBeTruthy();
  });

  it("runs the executor once when two windows both click Confirm", async () => {
    provider = prepareThenAnswer();
    const first = await ask();
    const firstConfirm = await first.root.findByRole("button", { name: /^Confirm/ });
    // A second ChatPage instance on the same book restores the same pending card.
    const second = await openChat();
    const secondConfirm = await second.root.findByRole("button", { name: /^Confirm/ });
    await Promise.all([first.user.click(firstConfirm), second.user.click(secondConfirm)]);
    await waitFor(async () => expect((await storedAction()).action_result_json).not.toBeNull());
    expect(await invoiceCount()).toBe(1);
    expect((await storedAction()).action_status).toBe("confirmed");
  });

  it("ignores a second click on the same card while it is busy", async () => {
    provider = prepareThenAnswer();
    const { user, root } = await ask();
    await user.dblClick(await root.findByRole("button", { name: /^Confirm/ }));
    await root.findByText("Confirmed.");
    expect(await invoiceCount()).toBe(1);
  });

  it("deletes archived files before finalizing and persists file errors across a reload", async () => {
    const inv = await createDraft(t.repos, {
      business_id: businessId,
      customer_id: customerId,
      lines: [{ kind: "item", description: "S", quantity_milli: 1000, unit_price_cents: 5000 }],
    });
    await t.db.execute(
      "INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256) VALUES (?, 'pdf', ?, 'abc')",
      [inv.id, "/book/invoices/a.pdf"],
    );
    filesMock.deleteInvoiceFiles.mockReset();
    filesMock.deleteInvoiceFiles.mockResolvedValue([
      { path: "/book/invoices/a.pdf", status: "error", message: "permission denied" },
    ]);
    const finalize = vi.spyOn(t.repos.chat, "finalizeToolCallAction");
    provider = new FakeProvider([
      {
        toolCalls: [
          { id: "d1", name: "prepare_delete_invoice", arguments: { invoice_id: inv.id } },
        ],
      },
      { events: [{ kind: "token", text: "Prepared." }], content: "Prepared." },
    ]);
    const { user, root } = await ask("delete it");
    await user.click(await root.findByRole("button", { name: /^Confirm/ }));
    await root.findByText(/permission denied/);
    expect(filesMock.deleteInvoiceFiles).toHaveBeenCalledWith(["/book/invoices/a.pdf"]);
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(filesMock.deleteInvoiceFiles.mock.invocationCallOrder[0]).toBeLessThan(
      finalize.mock.invocationCallOrder[0],
    );
    const row = await storedAction();
    expect(row.action_status).toBe("confirmed");
    expect(row.action_result_json).toContain("permission denied");
    expect(await invoiceCount()).toBe(0);
    cleanup();
    const again = await openChat();
    await again.root.findByText(/permission denied/);
    expect(again.root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
  });

  it("does not execute when another window already claimed the action", async () => {
    provider = prepareThenAnswer();
    const { user, root } = await ask();
    const confirm = await root.findByRole("button", { name: /^Confirm/ });
    const row = await storedAction();
    expect(await t.repos.chat.setToolCallAction(row.id, "confirmed", null)).toBe(true);
    await user.click(confirm);
    await root.findByText(/Confirmed — outcome not recorded; check Invoices/);
    expect(await invoiceCount()).toBe(0);
    expect(root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
  });

  it("renders outcome-not-recorded without buttons for a claimed row with no result", async () => {
    provider = prepareThenAnswer();
    await ask();
    await waitFor(async () => expect((await storedAction())?.action_status).toBe("pending"));
    const row = await storedAction();
    await t.repos.chat.setToolCallAction(row.id, "confirmed", null);
    cleanup();
    const second = await openChat();
    await second.root.findByText(/Confirmed — outcome not recorded; check Invoices/);
    expect(second.root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
    expect(second.root.queryByRole("button", { name: /^Cancel/ })).toBeNull();
  });

  it("shows the not-saved message and no buttons when the turn was not persisted", async () => {
    provider = prepareThenAnswer();
    vi.spyOn(t.repos.chat, "appendMessage").mockRejectedValue(new Error("read-only"));
    const { root } = await ask();
    await root.findByText(/This action can't be confirmed because the conversation wasn't saved/);
    expect(root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
    expect(await invoiceCount()).toBe(0);
  });

  it("includes the action outcome line in the next turn's history", async () => {
    provider = prepareThenAnswer();
    const { user, root, input } = await ask();
    await user.click(await root.findByRole("button", { name: /^Confirm/ }));
    await root.findByText("Confirmed.");
    provider.steps.push({ events: [{ kind: "token", text: "Done." }], content: "Done." });
    await user.type(input, "thanks");
    await user.click(root.getByRole("button", { name: "Send" }));
    await root.findByText("Done.");
    const last = provider.requests[provider.requests.length - 1];
    expect(last.messages.some((m) => m.role === "user" && m.content === "bill alpha")).toBe(true);
    const toolMsg = last.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toMatch(/\[action create_invoice: confirmed; .+\]/);
  });

  it("offers business tools only when a non-archived business exists", async () => {
    provider = new FakeProvider([{ events: [{ kind: "token", text: "ok" }], content: "ok" }]);
    const withBiz = await ask("hello");
    await withBiz.root.findByText("ok");
    expect((provider.requests[0].tools ?? []).map((x) => x.name)).toContain(
      "prepare_create_invoice",
    );
    cleanup();
    await t.db.execute("UPDATE businesses SET archived = 1 WHERE id = ?", [businessId]);
    forgetChat(t.repos);
    provider = new FakeProvider([{ events: [{ kind: "token", text: "ok2" }], content: "ok2" }]);
    const without = await ask("hello again");
    await without.root.findByText("ok2");
    expect((provider.requests[0].tools ?? []).map((x) => x.name)).not.toContain(
      "prepare_create_invoice",
    );
  });
  it("keeps a removed module's saved action as text with a note instead of the card", async () => {
    provider = prepareThenAnswer();
    const first = await ask();
    await first.root.findByRole("button", { name: /^Confirm/ });
    first.view.unmount();

    // The user removes Business: the saved conversation stays, its card does not.
    await setModuleInstalled(t.repos.bookSettings, "business", false);
    const { root } = await openChat();
    expect(await root.findByText("Business is not installed.")).toBeTruthy();
    expect(root.queryByRole("button", { name: /^Confirm/ })).toBeNull();
    expect(root.getByText("Prepared.")).toBeTruthy();
    expect((await storedAction()).action_status).toBe("pending");
    expect(await invoiceCount()).toBe(0);
  });
});
