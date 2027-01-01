/**
 * Task 14 cross-feature flow: the assistant prepares business actions through the real agent
 * loop (scripted provider, default 16384 context), the user confirms, and the core executor
 * applies them to a real test database with per-customer numbering.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRenderSpec,
  createBusiness,
  createTimeEntry,
  getBusiness,
  getCustomer,
  getInvoiceDetail,
  markSent,
  recordInvoiceDocument,
  type Business,
  type Customer,
} from "../../src/core";
import { createAgentToolCatalog } from "../../src/core/agent-tools";
import {
  BUSINESS_PROMPT,
  BUSINESS_TOOL_PREFIX,
  createBusinessToolCatalog,
} from "../../src/core/business/agent-business-tools";
import { runAgentTurn, type AgentEvent, type AgentLoopDeps } from "../../src/core/agent-loop";
import type {
  BusinessAction,
  BusinessActionOutcome,
} from "../../src/core/business/business-action-types";
import { executeBusinessAction } from "../../src/core/business/business-actions";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmToolCall,
} from "../../src/core/llm-types";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-03-15";
const NUM_CTX = 16384; // src/ai-settings.ts default

let t: TestDb;
let biz: Business;

beforeEach(async () => {
  t = openTestDb();
  biz = await createBusiness(t.repos, {
    name: "Studio",
    number_pattern: "{CUST}-{SEQ:3}",
    seq_scope: "customer",
  });
});
afterEach(() => t.close());

/** One tool-call round, then a final text answer without figures. */
class Scripted implements LlmProvider {
  requests: LlmChatRequest[] = [];
  constructor(private readonly round: LlmToolCall[]) {}
  async chat(req: LlmChatRequest): Promise<LlmChatResult> {
    this.requests.push(req);
    if (this.requests.length === 1) {
      return {
        message: { role: "assistant", content: "", toolCalls: this.round },
        cancelled: false,
      };
    }
    return {
      message: { role: "assistant", content: "Prepared. Please review and confirm the card." },
      cancelled: false,
    };
  }
  async cancel(): Promise<void> {}
}

interface Prepared {
  action: BusinessAction;
  toolCallId: number;
  failure: string | null;
}

let reqN = 0;
/** Runs one persisted agent turn calling a single prepare tool; returns the prepared action. */
async function prepare(name: string, args: Record<string, unknown>): Promise<Prepared> {
  const provider = new Scripted([{ id: `c-${name}`, name, arguments: args }]);
  const deps: AgentLoopDeps = {
    provider,
    tools: createAgentToolCatalog({
      sqlToolEnabled: false,
      moduleTools: createBusinessToolCatalog(),
    }),
    toolContext: { repos: t.repos, today: TODAY, sqlTool: null },
    chat: t.repos.chat,
    newRequestId: () => `req-${(reqN += 1)}`,
    actionTools: [{ prefix: BUSINESS_TOOL_PREFIX, prompt: BUSINESS_PROMPT }],
  };
  const events: AgentEvent[] = [];
  const answer = await runAgentTurn(
    {
      conversationId: null,
      userText: "do it",
      model: "scripted",
      numCtx: NUM_CTX,
      persist: true,
    },
    deps,
    (e) => events.push(e),
  );
  expect(answer.persisted).toBe(true);
  const result = events.find((e) => e.kind === "toolResult");
  if (!result || result.kind !== "toolResult") throw new Error("no tool result");
  if (!result.result.ok) {
    return { action: undefined as never, toolCallId: 0, failure: result.result.error.message };
  }
  const messages = await t.repos.chat.getMessages(answer.conversationId as number);
  const assistant = messages.filter((m) => m.role === "assistant").at(-1)!;
  const [stored] = await t.repos.chat.listToolCalls(assistant.id);
  const data = result.result.data as { action: BusinessAction };
  return { action: data.action, toolCallId: stored.id, failure: null };
}

/** The card's Confirm: pending -> confirmed, then the core executor runs the action. */
async function confirm(p: Prepared): Promise<BusinessActionOutcome> {
  expect(await t.repos.chat.setToolCallAction(p.toolCallId, "confirmed", null)).toBe(true);
  const outcome = await executeBusinessAction(t.repos, p.action, TODAY);
  await t.repos.chat.finalizeToolCallAction(
    p.toolCallId,
    outcome.ok ? "confirmed" : "failed",
    JSON.stringify(outcome),
  );
  return outcome;
}

async function okOutcome(p: Prepared) {
  const out = await confirm(p);
  if (!out.ok) throw new Error(`action failed: ${out.message}`);
  return out;
}

async function addCustomer(name: string, code: string, rate: number): Promise<Customer> {
  const p = await prepare("prepare_create_customer", {
    name,
    customer_code: code,
    default_rate: rate,
  });
  const out = await okOutcome(p);
  return (await getCustomer(t.repos, out.customerId as number))!;
}

describe("business UX + AI flow", () => {
  it("[AI create-customer] an unknown client is created with its code and default rate only after confirm", async () => {
    const p = await prepare("prepare_create_customer", {
      name: "Acme Co",
      customer_code: "ACME",
      default_rate: 100,
    });
    expect(p.action.kind).toBe("create_customer");
    expect(await t.repos.businesses.listCustomers(biz.id, true)).toHaveLength(0);

    const out = await okOutcome(p);
    const customer = (await getCustomer(t.repos, out.customerId as number))!;
    expect(customer.name).toBe("Acme Co");
    expect(customer.external_id).toBe("ACME");
    expect(customer.default_rate_cents).toBe(10000);
  });

  it("[per-customer numbering] issuing from hours uses {CUST}-{SEQ:3}, bumps only the customer counter", async () => {
    const acme = await addCustomer("Acme Co", "ACME", 100);
    const globex = await addCustomer("Globex", "GLOBEX", 80);

    const p = await prepare("prepare_create_invoice", {
      customer: "Acme",
      period_start: "2026-03-01",
      period_end: "2026-03-14",
      lines: [{ description: "Design", hours: 2.5 }],
      issue: true,
    });
    expect(p.action).toMatchObject({ kind: "create_invoice", issue: true });
    const out = await okOutcome(p);
    const inv = (await getInvoiceDetail(t.repos, out.invoiceId as number))!;
    expect(inv.number).toBe("ACME-001");
    expect(inv.status).toBe("sent");
    expect(inv.total_cents).toBe(25000); // 2.5 h at the default 100.00 rate

    expect((await getCustomer(t.repos, acme.id))!.next_seq).toBe(2);
    expect((await getCustomer(t.repos, globex.id))!.next_seq).toBe(1);
    const after: Business = (await getBusiness(t.repos, biz.id))!;
    expect(after.next_seq).toBe(biz.next_seq);

    const second = await okOutcome(
      await prepare("prepare_create_invoice", {
        customer: "Globex",
        period_start: "2026-03-01",
        period_end: "2026-03-14",
        lines: [{ description: "Build", hours: 1 }],
        issue: true,
      }),
    );
    expect((await getInvoiceDetail(t.repos, second.invoiceId as number))!.number).toBe(
      "GLOBEX-001",
    );
    expect((await getBusiness(t.repos, biz.id))!.next_seq).toBe(biz.next_seq);
  });

  it("[payment] recording the open balance leaves balance 0 and a paid render status", async () => {
    await addCustomer("Acme Co", "ACME", 100);
    const created = await okOutcome(
      await prepare("prepare_create_invoice", {
        customer: "Acme",
        period_start: "2026-03-01",
        period_end: "2026-03-14",
        lines: [{ description: "Design", hours: 2 }],
        issue: true,
      }),
    );
    const id = created.invoiceId as number;
    const pay = await prepare("prepare_record_invoice_payment", { invoice: "ACME-001" });
    expect(pay.action).toMatchObject({ kind: "record_invoice_payment", amount_cents: 20000 });
    await okOutcome(pay);

    const inv = (await getInvoiceDetail(t.repos, id))!;
    expect(inv.balance_cents).toBe(0);
    expect(inv.paid_cents).toBe(20000);
    expect((await buildRenderSpec(t.repos, id)).status).toBe("paid");
  });

  it("[delete rules] a paid invoice cannot be deleted; a fresh sent one is, returning its documents and unbilling time", async () => {
    const acme = await addCustomer("Acme Co", "ACME", 100);
    // Paid invoice.
    const paid = await okOutcome(
      await prepare("prepare_create_invoice", {
        customer: "Acme",
        period_start: "2026-03-01",
        period_end: "2026-03-14",
        lines: [{ description: "Design", hours: 1 }],
        issue: true,
      }),
    );
    await okOutcome(await prepare("prepare_record_invoice_payment", { invoice: "ACME-001" }));

    const blocked = await prepare("prepare_delete_invoice", { invoice: "ACME-001" });
    // Whether the prepare step or the executor refuses, the paid invoice must survive.
    if (blocked.failure === null) {
      const out = await confirm(blocked);
      expect(out.ok).toBe(false);
      expect(out.message).toMatch(/payments/);
    } else {
      expect(blocked.failure).toMatch(/payment/i);
    }
    // Defense in depth: even a hand-built action cannot delete it through the executor.
    const direct = await executeBusinessAction(
      t.repos,
      { kind: "delete_invoice", businessId: biz.id, invoiceId: paid.invoiceId as number },
      TODAY,
    );
    expect(direct).toEqual({
      ok: false,
      message: "invoice has payments: delete its payments first",
    });
    expect(await getInvoiceDetail(t.repos, paid.invoiceId as number)).not.toBeNull();

    // Fresh sent invoice billed from time, with an archived document.
    const entry = await createTimeEntry(t.repos, {
      business_id: biz.id,
      customer_id: acme.id,
      work_date: "2026-03-10",
      hours_milli: 3000,
      description: "Workshop",
    });
    const fresh = await okOutcome(
      await prepare("prepare_create_invoice", {
        customer: "Acme",
        period_start: "2026-03-01",
        period_end: "2026-03-14",
        from_unbilled_time: true,
        issue: true,
      }),
    );
    const freshId = fresh.invoiceId as number;
    await markSent(t.repos, freshId);
    expect(await t.repos.timeLog.listUnbilledForCustomer(acme.id, "2026-03-31")).toHaveLength(0);
    await recordInvoiceDocument(t.repos, freshId, {
      kind: "pdf",
      archived_path: "/book/invoices/2026/ACME-002.pdf",
      sha256: "a".repeat(64),
      version: 1,
      original_name: null,
      spec_sha256: null,
    });

    const del = await prepare("prepare_delete_invoice", { invoice: "ACME-002" });
    const out = await okOutcome(del);
    expect(out.deletedDocumentPaths).toEqual(["/book/invoices/2026/ACME-002.pdf"]);
    expect(await getInvoiceDetail(t.repos, freshId)).toBeNull();
    const unbilled = await t.repos.timeLog.listUnbilledForCustomer(acme.id, "2026-03-31");
    expect(unbilled.map((e) => e.id)).toEqual([entry.id]);
    // The paid invoice is untouched.
    expect((await getInvoiceDetail(t.repos, paid.invoiceId as number))!.balance_cents).toBe(0);
  });

  it("[card state] chat_tool_calls go pending -> confirmed via setToolCallAction, once", async () => {
    const p = await prepare("prepare_create_customer", { name: "Acme Co", customer_code: "ACME" });
    const read = async () => {
      const row = await t.db.select<{
        action_status: string | null;
        action_result_json: string | null;
      }>("SELECT action_status, action_result_json FROM chat_tool_calls WHERE id = ?", [
        p.toolCallId,
      ]);
      return row[0];
    };
    expect((await read()).action_status).toBe("pending");
    expect(await t.repos.chat.setToolCallAction(p.toolCallId, "confirmed", null)).toBe(true);
    expect((await read()).action_status).toBe("confirmed");
    // A second confirm (double click) must not re-run: the pending guard rejects it.
    expect(await t.repos.chat.setToolCallAction(p.toolCallId, "confirmed", null)).toBe(false);
    expect(await t.repos.chat.setToolCallAction(p.toolCallId, "cancelled", null)).toBe(false);
    expect((await read()).action_status).toBe("confirmed");
  });
});
