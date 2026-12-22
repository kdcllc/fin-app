import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createAgentToolCatalog,
  type AgentTool,
  type AgentToolContext,
  type LlmChatRequest,
  type LlmChatResult,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamEvent,
} from "../../src/core";
import { createBillToolCatalog, maskPolicyNumber } from "../../src/core/agent-bill-tools";
import { runAgentTurn } from "../../src/core/agent-loop";
import { INSTALLED_MODULES } from "../../src/modules/installed";
import { assistants } from "../../src/modules/registry";
import { billsAssistant } from "../../src/modules/bills/assistant";
import { openTestDb, type TestDb } from "../support/test-db";

const TODAY = "2026-03-15";
const POLICY_NUMBER = "HP-4455-98761234";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

function toolByName(name: string): AgentTool {
  const found = createBillToolCatalog().find((x) => x.spec.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
}

function ctx(): AgentToolContext {
  return { repos: t.repos, today: TODAY, sqlTool: null };
}

async function run(name: string, args: Record<string, unknown> = {}) {
  const result = await toolByName(name).run(args, ctx());
  if (!result.ok) throw new Error(`${name} failed: ${result.error.message}`);
  return result.data as Record<string, unknown[]>;
}

async function seed(): Promise<{ policyId: number }> {
  const power = await t.repos.payees.insert({ name: "Northwind Power" });
  const bill = await t.repos.bills.upsertBill(power.id, "2026-02");
  await t.repos.bills.updateFields(bill.id, {
    amount_due_cents: 12345,
    due_date: "2026-03-01",
    reviewed: true,
  });
  await t.repos.bills.addDocument(bill.id, {
    kind: "statement",
    archived_path: "bills/Northwind Power/2026/02-2026-statement.pdf",
    sha256: "a".repeat(64),
    original_name: "feb.pdf",
    source: "upload",
    page_count: 2,
    pages: [{ page_no: 2, text: "Late fee applies after the grace period ends." }],
  });
  const water = await t.repos.payees.insert({ name: "Contoso Water" });
  const paidBill = await t.repos.bills.upsertBill(water.id, "2026-02");
  await t.repos.bills.updateFields(paidBill.id, {
    amount_due_cents: 5000,
    due_date: "2026-03-10",
    reviewed: true,
  });
  const policy = await t.repos.insurance.createPolicy({
    insurer: "Fabrikam Mutual",
    label: "Home",
    policy_number: POLICY_NUMBER,
    term_start: "2026-01-01",
    term_end: "2026-12-31",
  });
  await t.repos.insurance.addDocument(policy.id, {
    kind: "policy",
    archived_path: "insurance/Fabrikam Mutual/Home/policy.pdf",
    sha256: "b".repeat(64),
    original_name: "policy.pdf",
    source: "upload",
    page_count: 5,
    pages_unread: 1,
    pages: [{ page_no: 4, text: "Water damage from burst pipes is covered up to the limit." }],
  });
  return { policyId: policy.id };
}

describe("bills tools", () => {
  it("documents_search returns file, page and snippet for a policy text", async () => {
    await seed();
    const data = await run("documents_search", { query: "burst pipes" });
    expect(data.hits).toHaveLength(1);
    expect(data.hits[0]).toMatchObject({
      area: "insurance",
      file: "insurance/Fabrikam Mutual/Home/policy.pdf",
      page: 4,
      policy: "Fabrikam Mutual Home",
    });
    expect(String((data.hits[0] as { snippet: string }).snippet)).toContain("burst");
  });

  it("documents_search filters by area and names the payee of a bill page", async () => {
    await seed();
    const bills = await run("documents_search", { query: "grace period", area: "bills" });
    expect(bills.hits[0]).toMatchObject({ area: "bills", page: 2, payee: "Northwind Power" });
    const none = await run("documents_search", { query: "grace period", area: "insurance" });
    expect(none.hits).toEqual([]);
    const byPayee = await run("documents_search", { query: "grace period", payee: "Contoso" });
    expect(byPayee.hits).toEqual([]);
  });

  it("documents_search returns at most 8 hits", async () => {
    const { policyId } = await seed();
    for (let i = 0; i < 12; i += 1) {
      await t.repos.insurance.addDocument(policyId, {
        kind: "other",
        archived_path: `insurance/x/doc${i}.pdf`,
        sha256: String(i).padStart(64, "c"),
        original_name: `doc${i}.pdf`,
        source: "upload",
        pages: [{ page_no: 1, text: "umbrella rider text" }],
      });
    }
    const data = await run("documents_search", { query: "umbrella" });
    expect(data.hits).toHaveLength(8);
  });

  it("bills_list shows money strings from integer cents and statuses from linked payments", async () => {
    await seed();
    const data = await run("bills_list", { year: 2026 });
    const rows = data.bills as Array<Record<string, unknown>>;
    const power = rows.find((r) => r.payee === "Northwind Power");
    expect(power).toMatchObject({
      period: "2026-02",
      due_date: "2026-03-01",
      status: "overdue",
      documents: ["feb.pdf"],
    });
    expect((power?.amount_due as { display: string }).display).toBe("$123.45");
    expect((power?.paid as { cents: number }).cents).toBe(0);
    const contoso = await run("bills_list", { year: 2026, status: "overdue", payee: "contoso" });
    expect(contoso.bills).toHaveLength(1);
    const paid = await run("bills_list", { year: 2026, status: "paid" });
    expect(paid.bills).toEqual([]);
  });

  it("insurance_policies_list masks the policy number", async () => {
    await seed();
    const result = await toolByName("insurance_policies_list").run({}, ctx());
    expect(JSON.stringify(result)).not.toContain(POLICY_NUMBER);
    const data = await run("insurance_policies_list");
    expect(data.policies[0]).toMatchObject({
      insurer: "Fabrikam Mutual",
      policy_number: "************1234",
      documents: [{ file: "insurance/Fabrikam Mutual/Home/policy.pdf", pages: 5, pages_unread: 1 }],
    });
    expect(maskPolicyNumber("AB")).toBe("**");
    expect(maskPolicyNumber(null)).toBeNull();
  });
});

describe("bills tool specs", () => {
  const specs = (): unknown[] => createBillToolCatalog().map((x) => x.spec);

  it("keeps the five specs within 5,200 characters", () => {
    expect(specs()).toHaveLength(5);
    expect(JSON.stringify(specs()).length).toBeLessThanOrEqual(5200);
  });

  it("tells the model to cite file and page, and where statuses come from", () => {
    const search = toolByName("documents_search").spec.description;
    expect(search).toMatch(/cite the file and page/i);
    expect(search).toMatch(/nothing matches/i);
    expect(toolByName("bills_list").spec.description).toMatch(/linked payments/i);
  });

  it("has exactly one action tool, and only a bill-payment result is an action", () => {
    const actions = createBillToolCatalog()
      .map((tool) => tool.spec.name)
      .filter((name) => name.startsWith(billsAssistant.toolPrefix));
    expect(actions).toEqual(["bills_prepare_record_payment"]);
    expect(billsAssistant.isAction('{"ok":true,"data":{"action":{},"summary":{}}}')).toBe(false);
    expect(
      billsAssistant.isAction(
        '{"ok":true,"data":{"action":{"kind":"record_bill_payment"},"summary":{"title":"t","lines":[],"warnings":[]}}}',
      ),
    ).toBe(true);
  });
});

class Scripted implements LlmProvider {
  requests: LlmChatRequest[] = [];
  async chat(req: LlmChatRequest, onEvent?: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
    this.requests.push(req);
    onEvent?.({ kind: "token", text: "done" });
    return { message: { role: "assistant", content: "done" }, cancelled: false };
  }
  async cancel(): Promise<void> {}
}

describe("history at the default numCtx", () => {
  const NUM_CTX = 16384;

  async function keptHistory(moduleTools: AgentTool[]): Promise<LlmMessage[]> {
    const tools = createAgentToolCatalog({
      sqlToolEnabled: false,
      proposalsEnabled: true,
      moduleTools,
    });
    const history: LlmMessage[] = [];
    for (let i = 0; i < 3; i += 1) {
      history.push({ role: "user", content: `earlier question ${i} ${"x".repeat(1500)}` });
      history.push({ role: "assistant", content: `earlier answer ${i} ${"y".repeat(1500)}` });
    }
    const provider = new Scripted();
    let n = 0;
    await runAgentTurn(
      {
        conversationId: null,
        userText: "next question",
        model: "scripted",
        numCtx: NUM_CTX,
        persist: false,
      },
      {
        provider,
        tools,
        toolContext: ctx(),
        chat: t.repos.chat,
        newRequestId: () => `r${(n += 1)}`,
      },
      () => {},
      history,
    );
    return provider.requests[0].messages.filter((m) => m.content.startsWith("earlier"));
  }

  it("keeps prior turns with every installed module tool offered", async () => {
    const all = assistants(INSTALLED_MODULES).flatMap((a) => a.createTools());
    expect(all.map((x) => x.spec.name)).toEqual(
      expect.arrayContaining(["bills_list", "documents_search", "insurance_policies_list"]),
    );
    const kept = await keptHistory(all);
    expect(kept).toHaveLength(6);
  });

  it("would lose prior turns if the bills specs were bloated (the test bites)", async () => {
    const all = assistants(INSTALLED_MODULES).flatMap((a) => a.createTools());
    const bloated = all.map((x) =>
      x.spec.name === "documents_search"
        ? { ...x, spec: { ...x.spec, description: `${x.spec.description} ${"pad ".repeat(7000)}` } }
        : x,
    );
    expect((await keptHistory(bloated)).length).toBeLessThan(6);
  });
});

describe("documents_read_page", () => {
  // Fails if the chat can see only search snippets: the full coverage wording must come back.
  it("returns the full text of a policy page, beyond the 200-character snippet", async () => {
    const { policyId } = await seed();
    const long = `Section 7 Limits. ${"The insurer pays covered loss subject to the deductible. ".repeat(10)}Exclusion: wear and tear.`;
    await t.repos.insurance.addDocument(policyId, {
      kind: "declarations",
      archived_path: "insurance/Fabrikam Mutual/Home/declarations.pdf",
      sha256: "c".repeat(64),
      original_name: "declarations.pdf",
      source: "upload",
      page_count: 2,
      pages: [
        { page_no: 1, text: "Declarations cover page." },
        { page_no: 2, text: long },
      ],
    });
    const data = (await run("documents_read_page", {
      file: "insurance/Fabrikam Mutual/Home/declarations.pdf",
      page: 2,
    })) as unknown as { area: string; pages: { page: number; text: string }[] };
    expect(data.area).toBe("insurance");
    expect(data.pages).toHaveLength(1);
    expect(data.pages[0].page).toBe(2);
    expect(data.pages[0].text.length).toBeGreaterThan(400);
    expect(data.pages[0].text).toContain("Exclusion: wear and tear.");
  });

  it("refuses a file that is not stored", async () => {
    await seed();
    const result = await toolByName("documents_read_page").run({ file: "nope.pdf" }, ctx());
    expect(result.ok).toBe(false);
  });
});
