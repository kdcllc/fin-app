import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentToolCatalog } from "../../src/core";
import type { AgentTool, ToolResult } from "../../src/core/agent-tool-types";
import {
  AGENT_SYSTEM_PROMPT,
  PROPOSAL_PROMPT,
  runAgentTurn,
  type AgentEvent,
  type AgentLoopDeps,
} from "../../src/core/agent-loop";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  LlmStreamEvent,
} from "../../src/core/llm-types";
import { openTestDb, type TestDb } from "../support/test-db";

const PROPOSE_NAMES = [
  "propose_recategorize_splits",
  "propose_edit_memos",
  "propose_set_payees",
  "propose_tax_lines",
  "propose_reconcile_marks",
];

let t: TestDb;
let bank: number;
let food: number;
let dining: number;
let txFood: number;
let txMulti: number;
let txMixed: number;
let txLocked: number;
let payeeA: number;
let taxA: number;
let tools: Map<string, AgentTool>;

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await ledger.getSystemAccount("root_asset"))!;
  const expense = (await ledger.getSystemAccount("root_expense"))!;
  bank = (
    await ledger.insertAccount({
      name: "Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    })
  ).id;
  food = (await ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense.id })).id;
  dining = (await ledger.insertAccount({ name: "Dining", type: "EXPENSE", parent_id: expense.id }))
    .id;
  payeeA = (await t.repos.payees.insert({ name: "Acme" })).id;
  taxA = (await t.repos.taxLines.list())[0].id;
  txFood = (
    await ledger.insertTransaction({
      date: "2026-01-05",
      memo: "orig",
      splits: [
        { account_id: bank, amount_cents: -500, memo: "s0" },
        { account_id: food, amount_cents: 500, memo: "s1" },
      ],
    })
  ).id;
  txMulti = (
    await ledger.insertTransaction({
      date: "2026-01-06",
      memo: "multi",
      splits: [
        { account_id: bank, amount_cents: -1000 },
        { account_id: food, amount_cents: 600 },
        { account_id: dining, amount_cents: 400 },
      ],
    })
  ).id;
  txMixed = (
    await ledger.insertTransaction({
      date: "2026-01-08",
      memo: "mixed",
      splits: [
        { account_id: bank, amount_cents: -200, reconcile_state: "c" },
        { account_id: bank, amount_cents: -100, reconcile_state: "n" },
        { account_id: food, amount_cents: 300 },
      ],
    })
  ).id;
  txLocked = (
    await ledger.insertTransaction({
      date: "2026-01-09",
      memo: "locked",
      splits: [
        { account_id: bank, amount_cents: -50 },
        { account_id: food, amount_cents: 50 },
      ],
    })
  ).id;
  const locked = (await ledger.getTransaction(txLocked))!;
  await t.db.execute("UPDATE splits SET reconcile_state = 'y' WHERE id = ?", [locked.splits[0].id]);
  tools = new Map(
    createAgentToolCatalog({ sqlToolEnabled: false, proposalsEnabled: true }).map((x) => [
      x.spec.name,
      x,
    ]),
  );
});

afterEach(() => t.close());

const ctx = () => ({ repos: t.repos, today: "2026-06-01", sqlTool: null });
const run = (name: string, args: unknown, conversationId?: number | null): Promise<ToolResult> =>
  tools.get(name)!.run(args, { ...ctx(), conversationId });

async function splitIds(txId: number): Promise<number[]> {
  const tx = (await t.repos.ledger.getTransaction(txId))!;
  return [...tx.splits].sort((a, b) => a.id - b.id).map((s) => s.id);
}

async function bookSnapshot(): Promise<string> {
  const out: unknown[] = [];
  for (const id of [txFood, txMulti, txMixed, txLocked]) {
    out.push(await t.repos.ledger.getTransaction(id));
  }
  out.push(await t.repos.taxLines.getAccountTaxLine(food));
  out.push(await t.repos.taxLines.getAccountTaxLine(dining));
  out.push(await t.repos.payees.get(payeeA));
  return JSON.stringify(out);
}

async function stagedSets() {
  return t.repos.changeSets.list();
}

function ok(result: ToolResult) {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  return result;
}

function code(result: ToolResult): string {
  if (result.ok) throw new Error("expected failure");
  return result.error.code;
}

describe("catalog", () => {
  it("default catalog has no propose tools; enabled appends the five after existing ones", () => {
    const base = createAgentToolCatalog({ sqlToolEnabled: true }).map((x) => x.spec.name);
    expect(base.some((n) => n.startsWith("propose_"))).toBe(false);
    expect(createAgentToolCatalog({ sqlToolEnabled: true, proposalsEnabled: false })).toHaveLength(
      base.length,
    );
    const on = createAgentToolCatalog({ sqlToolEnabled: true, proposalsEnabled: true }).map(
      (x) => x.spec.name,
    );
    expect(on).toEqual([...base, ...PROPOSE_NAMES]);
  });

  it("no schema property is amount-like and every object forbids extras", () => {
    const seen: string[] = [];
    const walk = (schema: Record<string, unknown>): void => {
      if (schema.type === "object") {
        expect(schema.additionalProperties).toBe(false);
        for (const [name, child] of Object.entries(
          (schema.properties ?? {}) as Record<string, Record<string, unknown>>,
        )) {
          seen.push(name);
          walk(child);
        }
      }
      if (schema.type === "array" && schema.items) walk(schema.items as Record<string, unknown>);
    };
    for (const name of PROPOSE_NAMES) {
      walk(tools.get(name)!.spec.parameters as unknown as Record<string, unknown>);
    }
    expect(seen.length).toBeGreaterThan(10);
    for (const name of seen) expect(name).not.toMatch(/amount|cents|balance|value|date/);
  });
});

describe("staging", () => {
  it("recategorize stages split-addressed items and leaves the book unchanged", async () => {
    const before = await bookSnapshot();
    const [, foodSplit] = await splitIds(txFood);
    const [, , diningSplit] = await splitIds(txMulti);
    const result = ok(
      await run("propose_recategorize_splits", {
        title: "Fix categories",
        items: [
          { split_id: foodSplit, to_account_id: dining },
          { split_id: diningSplit, to_account_id: food },
        ],
      }),
    );
    expect(await bookSnapshot()).toBe(before);
    const data = result.data as {
      change_set_id: number;
      status: string;
      item_count: number;
      items: { label: string; before: string; after: string }[];
    };
    expect(data.status).toBe("staged");
    expect(data.item_count).toBe(2);
    expect(data.items[0]).toEqual({
      label: "Recategorize split",
      before: "Expenses:Food",
      after: "Expenses:Dining",
    });
    expect(JSON.stringify(data)).not.toMatch(/\$/);
    expect(result.provenance.transactionIds).toEqual([txFood, txMulti].sort((a, b) => a - b));
    expect(result.provenance.splitIds).toEqual([foodSplit, diningSplit].sort((a, b) => a - b));
    const set = (await t.repos.changeSets.get(data.change_set_id))!;
    expect(set.status).toBe("staged");
    expect(set.origin).toBe("agent");
    expect(set.conversation_id).toBeNull();
    expect(set.items.map((i) => [i.kind, i.transaction_id, i.split_index, i.account_id])).toEqual([
      ["recategorize_split", txFood, 1, food],
      ["recategorize_split", txMulti, 2, dining],
    ]);
    expect(set.items[0].before).toMatchObject({
      account_id: food,
      guard: { split_count: 2, amount_cents: 500 },
    });
    expect(set.items[0].after).toMatchObject({
      account_id: dining,
      guard: { split_count: 2, amount_cents: 500 },
    });
  });

  it("edit_memos on a reconciled transaction stages (memo edits are allowed, D7)", async () => {
    const before = await bookSnapshot();
    const result = ok(
      await run("propose_edit_memos", {
        title: "x",
        items: [{ transaction_id: txLocked, memo: "m" }],
      }),
    );
    expect(await bookSnapshot()).toBe(before);
    const set = (await t.repos.changeSets.get(
      (result.data as { change_set_id: number }).change_set_id,
    ))!;
    expect(set.items[0]).toMatchObject({
      kind: "edit_transaction_memo",
      transaction_id: txLocked,
      before: { memo: "locked" },
      after: { memo: "m" },
    });
    expect(await stagedSets()).toHaveLength(1);
  });

  it("edit_memos edits transaction and split memos, empty string becomes null, text is sanitized", async () => {
    const before = await bookSnapshot();
    const [s0] = await splitIds(txFood);
    const conversation = await t.repos.chat.createConversation("c", "m");
    const result = ok(
      await run(
        "propose_edit_memos",
        {
          title: "Memos\u0000  tidy",
          items: [
            { transaction_id: txFood, memo: "new\u0007   memo" },
            { transaction_id: txFood, split_id: s0, memo: "" },
          ],
        },
        conversation.id,
      ),
    );
    expect(await bookSnapshot()).toBe(before);
    const data = result.data as { change_set_id: number };
    const set = (await t.repos.changeSets.get(data.change_set_id))!;
    expect(set.title).toBe("Memos tidy");
    expect(set.conversation_id).toBe(conversation.id);
    expect(set.items[0]).toMatchObject({
      kind: "edit_transaction_memo",
      split_index: null,
      before: { memo: "orig" },
      after: { memo: "new memo" },
    });
    expect(set.items[1]).toMatchObject({
      kind: "edit_split_memo",
      split_index: 0,
      before: { memo: "s0" },
      after: { memo: null },
    });
  });

  it("set_payees accepts payee_id or payee_name, reusing an existing name", async () => {
    const before = await bookSnapshot();
    const result = ok(
      await run("propose_set_payees", {
        title: "Payees",
        items: [
          { transaction_id: txFood, payee_id: payeeA },
          { transaction_id: txMulti, payee_name: "Brand New Co" },
          { transaction_id: txMixed, payee_name: "  acme " },
        ],
      }),
    );
    expect(await bookSnapshot()).toBe(before);
    const set = (await t.repos.changeSets.get(
      (result.data as { change_set_id: number }).change_set_id,
    ))!;
    expect(set.items.map((i) => i.after)).toEqual([
      { payee_id: payeeA, payee_name: "Acme" },
      { payee_id: null, payee_name: "Brand New Co" },
      { payee_id: payeeA, payee_name: "Acme" },
    ]);
    expect(set.items[0].before).toEqual({ payee_id: null, payee_name: null });
    const items = (result.data as { items: { after: string }[] }).items;
    expect(items[1].after).toBe("Brand New Co (new payee)");
  });

  it("tax_lines stages set and clear with the current mapping as before", async () => {
    await t.repos.taxLines.setAccountTaxLine(dining, taxA);
    const before = await bookSnapshot();
    const result = ok(
      await run("propose_tax_lines", {
        title: "Tax",
        items: [
          { account_id: food, tax_line_id: taxA },
          { account_id: dining, tax_line_id: null },
        ],
      }),
    );
    expect(await bookSnapshot()).toBe(before);
    expect(await t.repos.taxLines.getAccountTaxLine(food)).toBeNull();
    expect(await t.repos.taxLines.getAccountTaxLine(dining)).toBe(taxA);
    const set = (await t.repos.changeSets.get(
      (result.data as { change_set_id: number }).change_set_id,
    ))!;
    expect(set.items.map((i) => [i.kind, i.account_id, i.before, i.after])).toEqual([
      ["assign_tax_line", food, { tax_line_id: null }, { tax_line_id: taxA }],
      ["assign_tax_line", dining, { tax_line_id: taxA }, { tax_line_id: null }],
    ]);
  });

  it("reconcile_marks stages one item per n split of the account with guards", async () => {
    const before = await bookSnapshot();
    const result = ok(
      await run("propose_reconcile_marks", {
        title: "Clear",
        account_id: bank,
        transaction_ids: [txFood, txMixed],
      }),
    );
    expect(await bookSnapshot()).toBe(before);
    const set = (await t.repos.changeSets.get(
      (result.data as { change_set_id: number }).change_set_id,
    ))!;
    expect(set.items).toHaveLength(2);
    expect(set.items[0]).toMatchObject({
      kind: "reconcile_mark",
      transaction_id: txFood,
      split_index: 0,
      account_id: bank,
      before: { reconcile_state: "n", guard: { split_count: 2, amount_cents: -500 } },
      after: { reconcile_state: "c", guard: { split_count: 2, amount_cents: -500 } },
    });
    // txMixed: index 0 is already cleared, only index 1 is n.
    expect(set.items[1]).toMatchObject({ transaction_id: txMixed, split_index: 1 });
  });
});

describe("invalid proposals stage nothing", () => {
  const cases: [string, string, () => Promise<unknown>][] = [];
  const add = (label: string, tool: string, args: () => Promise<unknown>) =>
    cases.push([label, tool, args]);
  add("unknown split id", "propose_recategorize_splits", async () => ({
    title: "x",
    items: [{ split_id: 999_999, to_account_id: dining }],
  }));
  add("unknown target account", "propose_recategorize_splits", async () => ({
    title: "x",
    items: [{ split_id: (await splitIds(txFood))[1], to_account_id: 999_999 }],
  }));
  add("reconciled transaction recategorize", "propose_recategorize_splits", async () => ({
    title: "x",
    items: [{ split_id: (await splitIds(txLocked))[0], to_account_id: dining }],
  }));
  add("split of another transaction", "propose_edit_memos", async () => ({
    title: "x",
    items: [{ transaction_id: txFood, split_id: (await splitIds(txMulti))[0], memo: "m" }],
  }));
  add("unknown transaction", "propose_edit_memos", async () => ({
    title: "x",
    items: [{ transaction_id: 999_999, memo: "m" }],
  }));
  add("both payee fields", "propose_set_payees", async () => ({
    title: "x",
    items: [{ transaction_id: txFood, payee_id: payeeA, payee_name: "Acme" }],
  }));
  add("neither payee field", "propose_set_payees", async () => ({
    title: "x",
    items: [{ transaction_id: txFood }],
  }));
  add("unknown payee id", "propose_set_payees", async () => ({
    title: "x",
    items: [{ transaction_id: txFood, payee_id: 999_999 }],
  }));
  add("empty items", "propose_edit_memos", async () => ({ title: "x", items: [] }));
  add("201 items", "propose_edit_memos", async () => ({
    title: "x",
    items: Array.from({ length: 201 }, () => ({ transaction_id: txFood, memo: "m" })),
  }));
  add("extra amount property", "propose_recategorize_splits", async () => ({
    title: "x",
    items: [{ split_id: (await splitIds(txFood))[1], to_account_id: dining, amount: 5 }],
  }));
  add("extra top-level property", "propose_tax_lines", async () => ({
    title: "x",
    cents: 1,
    items: [{ account_id: food, tax_line_id: taxA }],
  }));
  add("unknown tax line", "propose_tax_lines", async () => ({
    title: "x",
    items: [{ account_id: food, tax_line_id: 999_999 }],
  }));
  add("unknown tax account", "propose_tax_lines", async () => ({
    title: "x",
    items: [{ account_id: 999_999, tax_line_id: taxA }],
  }));
  add("reconcile: no n split in account", "propose_reconcile_marks", async () => ({
    title: "x",
    account_id: dining,
    transaction_ids: [txFood],
  }));
  add("reconcile: empty list", "propose_reconcile_marks", async () => ({
    title: "x",
    account_id: bank,
    transaction_ids: [],
  }));
  add("empty title", "propose_edit_memos", async () => ({
    title: " ",
    items: [{ transaction_id: txFood, memo: "m" }],
  }));

  it.each(cases.map((c) => [c[0], c[1], c[2]] as const))("%s", async (_label, tool, build) => {
    const before = await bookSnapshot();
    const result = await run(tool, await build());
    expect(code(result)).toBe("invalid_proposal");
    expect(await bookSnapshot()).toBe(before);
    expect(await stagedSets()).toHaveLength(0);
  });

  it("names the offending transaction for a reconcile mark without an n split", async () => {
    const result = await run("propose_reconcile_marks", {
      title: "x",
      account_id: dining,
      transaction_ids: [txFood],
    });
    expect(result.ok ? "" : result.error.message).toContain(String(txFood));
  });

  it("never echoes the rejected property name", async () => {
    const result = await run("propose_tax_lines", {
      title: "x",
      items: [{ account_id: food, secret_amount_field: 1 }],
    });
    expect(result.ok ? "" : result.error.message).not.toContain("secret_amount_field");
  });
});

describe("fix cycle 1", () => {
  const message = (r: ToolResult) => (r.ok ? "" : r.error.message);

  it("set_payees reads before.payee_name from the book when the current payee is archived", async () => {
    const old = (await t.repos.payees.insert({ name: "Old Vendor" })).id;
    await t.db.execute("UPDATE transactions SET payee_id = ? WHERE id = ?", [old, txFood]);
    await t.repos.payees.archive(old);
    const result = ok(
      await run("propose_set_payees", {
        title: "x",
        items: [{ transaction_id: txFood, payee_id: payeeA }],
      }),
    );
    const set = (await t.repos.changeSets.get(
      (result.data as { change_set_id: number }).change_set_id,
    ))!;
    expect(set.items[0].before).toEqual({ payee_id: old, payee_name: "Old Vendor" });
  });

  const dupCases: [string, string, () => Promise<unknown>][] = [
    [
      "recategorize split",
      "propose_recategorize_splits",
      async () => {
        const s = (await splitIds(txFood))[1];
        return {
          title: "x",
          items: [
            { split_id: s, to_account_id: dining },
            { split_id: s, to_account_id: bank },
          ],
        };
      },
    ],
    [
      "transaction memo",
      "propose_edit_memos",
      async () => ({
        title: "x",
        items: [
          { transaction_id: txFood, memo: "a" },
          { transaction_id: txFood, memo: "b" },
        ],
      }),
    ],
    [
      "split memo",
      "propose_edit_memos",
      async () => {
        const s = (await splitIds(txFood))[0];
        return {
          title: "x",
          items: [
            { transaction_id: txFood, split_id: s, memo: "a" },
            { transaction_id: txFood, split_id: s, memo: "b" },
          ],
        };
      },
    ],
    [
      "payee transaction",
      "propose_set_payees",
      async () => ({
        title: "x",
        items: [
          { transaction_id: txFood, payee_id: payeeA },
          { transaction_id: txFood, payee_name: "Other" },
        ],
      }),
    ],
    [
      "tax account",
      "propose_tax_lines",
      async () => ({
        title: "x",
        items: [
          { account_id: food, tax_line_id: taxA },
          { account_id: food, tax_line_id: null },
        ],
      }),
    ],
    [
      "reconcile transaction",
      "propose_reconcile_marks",
      async () => ({ title: "x", account_id: bank, transaction_ids: [txFood, txFood] }),
    ],
  ];
  it.each(dupCases)("rejects a duplicate target: %s", async (_l, tool, build) => {
    const result = await run(tool, await build());
    expect(code(result)).toBe("invalid_proposal");
    expect(message(result)).toContain("Item 1: duplicate target");
    expect(await stagedSets()).toHaveLength(0);
  });

  it("rejects a memo longer than the schema limit instead of truncating", async () => {
    const spec = tools.get("propose_edit_memos")!.spec.parameters as unknown as {
      properties: { items: { items: { properties: { memo: { maxLength: number } } } } };
    };
    expect(spec.properties.items.items.properties.memo.maxLength).toBe(200);
    const result = await run("propose_edit_memos", {
      title: "x",
      items: [{ transaction_id: txFood, memo: "m".repeat(201) }],
    });
    expect(code(result)).toBe("invalid_proposal");
    expect(await stagedSets()).toHaveLength(0);
    ok(
      await run("propose_edit_memos", {
        title: "x",
        items: [{ transaction_id: txFood, memo: "m".repeat(200) }],
      }),
    );
  });

  it("resolves a payee_name matching an archived payee to it, never a duplicate new payee", async () => {
    const gone = (await t.repos.payees.insert({ name: "Gone Co" })).id;
    await t.repos.payees.archive(gone);
    const result = await run("propose_set_payees", {
      title: "x",
      items: [{ transaction_id: txFood, payee_name: "  gone CO " }],
    });
    // Staging refuses archived targets, so reuse surfaces as "archived", not a new payee.
    expect(code(result)).toBe("invalid_proposal");
    expect(message(result)).toContain("archived");
    expect(await stagedSets()).toHaveLength(0);
  });

  it("does all name lookups before staging, so a lookup failure leaves no staged set", async () => {
    const repos = {
      ...t.repos,
      agentQueries: {
        ...t.repos.agentQueries,
        accountTree: async () => {
          throw new Error("boom");
        },
      },
    } as typeof t.repos;
    const result = await tools
      .get("propose_edit_memos")!
      .run({ title: "x", items: [{ transaction_id: txFood, memo: "m" }] }, { ...ctx(), repos });
    expect(code(result)).toBe("query_failed");
    expect(await stagedSets()).toHaveLength(0);
  });
});

describe("fix cycle 2: split lookup", () => {
  afterEach(() => vi.restoreAllMocks());

  it("resolves every split_id with one getSplitLocation call per item and no listSplits paging", async () => {
    const lookup = vi.spyOn(t.repos.ledger, "getSplitLocation");
    const paging = vi.spyOn(t.repos.agentQueries, "listSplits");
    const [, foodSplit] = await splitIds(txFood);
    const [, , diningSplit] = await splitIds(txMulti);
    ok(
      await run("propose_recategorize_splits", {
        title: "x",
        items: [
          { split_id: foodSplit, to_account_id: dining },
          { split_id: diningSplit, to_account_id: food },
        ],
      }),
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls.map((c) => c[0])).toEqual([foodSplit, diningSplit]);
    lookup.mockClear();
    const [s0] = await splitIds(txFood);
    const [m0, m1] = await splitIds(txMulti);
    ok(
      await run("propose_edit_memos", {
        title: "y",
        items: [
          { transaction_id: txFood, split_id: s0, memo: "a" },
          { transaction_id: txMulti, split_id: m0, memo: "b" },
          { transaction_id: txMulti, split_id: m1, memo: "c" },
          { transaction_id: txFood, memo: "transaction memo needs no lookup" },
        ],
      }),
    );
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(paging).not.toHaveBeenCalled();
  });

  it("resolves a split of an OLDER transaction while many newer ones exist (interleaved split ids)", async () => {
    const older = (
      await t.repos.ledger.insertTransaction({
        date: "2025-01-01",
        memo: "older",
        splits: [
          { account_id: bank, amount_cents: -300, memo: "o0" },
          { account_id: food, amount_cents: 300, memo: "o1" },
        ],
      })
    ).id;
    const newer: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      newer.push(
        (
          await t.repos.ledger.insertTransaction({
            date: "2026-03-01",
            memo: `newer ${i}`,
            splits: [
              { account_id: bank, amount_cents: -10 - i },
              { account_id: food, amount_cents: 10 + i },
            ],
          })
        ).id,
      );
    }
    // A balanced pair added to the older transaction AFTER the newer ones: its split ids
    // now interleave with theirs.
    const add =
      "INSERT INTO splits (transaction_id, account_id, amount_cents, memo, reconcile_state) VALUES (?, ?, ?, ?, 'n')";
    await t.db.execute(add, [older, dining, 100, "o2"]);
    await t.db.execute(add, [older, bank, -100, "o3"]);
    const olderIds = await splitIds(older);
    const firstNewer = (await splitIds(newer[0]))[0];
    expect(olderIds).toHaveLength(4);
    expect(olderIds[1]).toBeLessThan(firstNewer);
    expect(olderIds[2]).toBeGreaterThan((await splitIds(newer[24]))[1]);

    const recat = ok(
      await run("propose_recategorize_splits", {
        title: "older",
        items: [{ split_id: olderIds[2], to_account_id: food }],
      }),
    );
    const memo = ok(
      await run("propose_edit_memos", {
        title: "older memo",
        items: [{ transaction_id: older, split_id: olderIds[3], memo: "late" }],
      }),
    );
    const recatSet = (await t.repos.changeSets.get(
      (recat.data as { change_set_id: number }).change_set_id,
    ))!;
    expect(recatSet.items[0]).toMatchObject({
      kind: "recategorize_split",
      transaction_id: older,
      split_index: 2,
      account_id: dining,
      before: { account_id: dining, guard: { split_count: 4, amount_cents: 100 } },
    });
    expect(recat.provenance.splitIds).toEqual([olderIds[2]]);
    const memoSet = (await t.repos.changeSets.get(
      (memo.data as { change_set_id: number }).change_set_id,
    ))!;
    expect(memoSet.items[0]).toMatchObject({
      kind: "edit_split_memo",
      transaction_id: older,
      split_index: 3,
      account_id: bank,
      before: { memo: "o3", guard: { split_count: 4, amount_cents: -100 } },
    });
  });
});

describe("agent loop integration", () => {
  class Scripted implements LlmProvider {
    requests: LlmChatRequest[] = [];
    constructor(private readonly args: Record<string, unknown>) {}
    async chat(req: LlmChatRequest, onEvent: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
      this.requests.push(req);
      if (this.requests.length === 1) {
        return {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "c1", name: "propose_set_payees", arguments: this.args }],
          },
          cancelled: false,
        };
      }
      onEvent({ kind: "token", text: "I proposed it for your review." });
      return {
        message: { role: "assistant", content: "I proposed it for your review." },
        cancelled: false,
      };
    }
    async cancel(): Promise<void> {}
  }

  const turn = { conversationId: null, userText: "set payee", model: "scripted", numCtx: 16384 };
  const depsFor = (provider: LlmProvider, catalog: AgentTool[]): AgentLoopDeps => {
    let n = 0;
    return {
      provider,
      tools: catalog,
      toolContext: ctx(),
      chat: t.repos.chat,
      newRequestId: () => `req-${(n += 1)}`,
    };
  };

  it("runs propose_set_payees through runAgentTurn and stamps the new conversation id", async () => {
    const provider = new Scripted({
      title: "Set payee",
      items: [{ transaction_id: txFood, payee_id: payeeA }],
    });
    const events: AgentEvent[] = [];
    const deps = depsFor(provider, [...tools.values()]);
    const answer = await runAgentTurn({ ...turn, persist: true }, deps, (e) => events.push(e));
    const toolResult = events.find((e) => e.kind === "toolResult");
    expect(toolResult).toBeDefined();
    const result = (toolResult as Extract<AgentEvent, { kind: "toolResult" }>).result;
    const data = ok(result).data as { change_set_id: number; status: string };
    expect(data.status).toBe("staged");
    const set = (await t.repos.changeSets.get(data.change_set_id))!;
    expect(answer.conversationId).not.toBeNull();
    expect(set.conversation_id).toBe(answer.conversationId);
    expect(deps.toolContext.conversationId).toBeUndefined();
  });

  it("adds the proposal rules to the system prompt only when propose tools are present", async () => {
    const on = new Scripted({ title: "t", items: [{ transaction_id: txFood, payee_id: payeeA }] });
    await runAgentTurn({ ...turn, persist: false }, depsFor(on, [...tools.values()]), () => {});
    const sysOn = on.requests[0].messages[0].content;
    expect(sysOn).toContain(PROPOSAL_PROMPT);
    expect(sysOn).toMatch(/Proposals page/);
    expect(sysOn).toMatch(/Never propose amount changes/);

    const off = new Scripted({});
    const baseTools = createAgentToolCatalog({ sqlToolEnabled: false });
    await runAgentTurn({ ...turn, persist: false }, depsFor(off, baseTools), () => {});
    expect(off.requests[0].messages[0].content).toBe(
      `${AGENT_SYSTEM_PROMPT}\nToday's date is 2026-06-01.`,
    );
  });
});
