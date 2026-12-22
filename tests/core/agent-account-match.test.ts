import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeReceiptAction } from "../../src/core";
import type { AgentToolContext, PreparedReceiptAction, ToolResult } from "../../src/core";
import { createReceiptToolCatalog } from "../../src/core/agent-receipt-tools";
import { resolveCategory, resolveFundingAccount } from "../../src/core/agent-action-helpers";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

const ctx = (): AgentToolContext => ({ repos: t.repos, today: "2026-05-20", sqlTool: null });

async function assetRoot(): Promise<number> {
  const all = await t.repos.ledger.listAccounts();
  const root = all.find((a) => a.parent_id === null && a.type === "ASSET");
  if (root === undefined) throw new Error("no ASSET root");
  return root.id;
}

async function child(name: string, parentId: number, placeholder = false) {
  return t.repos.ledger.insertAccount({
    name,
    type: "ASSET",
    subtype: placeholder ? null : "bank",
    parent_id: parentId,
    placeholder,
  });
}

/** Assets > Bank > Main Checking, Assets > Bank > Spare Savings, Assets > Reserve > Main Checking. */
async function seed() {
  const root = await assetRoot();
  const bank = await child("Bank", root, true);
  const reserve = await child("Reserve", root, true);
  const main = await child("Main Checking", bank.id);
  const spare = await child("Spare Savings", bank.id);
  return { root, bank, reserve, main, spare };
}

async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected needs_input");
}

describe("resolveFundingAccount matching", () => {
  it("matches the exact leaf name, ignoring case and spacing", async () => {
    const { main } = await seed();
    expect((await resolveFundingAccount(ctx(), "  MAIN   checking ", null)).id).toBe(main.id);
  });

  it("matches the full colon-joined path", async () => {
    const { main } = await seed();
    const tree = await t.repos.agentQueries.accountTree();
    const path = tree.find((n) => n.id === main.id)?.path ?? "";
    expect(path).toContain(":Bank:Main Checking");
    expect((await resolveFundingAccount(ctx(), path, null)).id).toBe(main.id);
  });

  it("matches a path suffix written with colons", async () => {
    const { main } = await seed();
    expect((await resolveFundingAccount(ctx(), "Bank:Main Checking", null)).id).toBe(main.id);
  });

  it("matches a path suffix written with spaces", async () => {
    const { main } = await seed();
    expect((await resolveFundingAccount(ctx(), "Bank Main Checking", null)).id).toBe(main.id);
  });

  it("prefers the whole-word path suffix over a looser containing match", async () => {
    const { bank, main } = await seed();
    await child("Main Checking Plus", bank.id);
    for (const text of ["Bank:Main Checking", "Bank Main Checking"]) {
      expect((await resolveFundingAccount(ctx(), text, null)).id).toBe(main.id);
    }
  });

  it("matches the account id as list_accounts returns it", async () => {
    const { spare } = await seed();
    expect((await resolveFundingAccount(ctx(), String(spare.id), null)).id).toBe(spare.id);
  });

  it("matches the only account containing the text", async () => {
    const { spare } = await seed();
    expect((await resolveFundingAccount(ctx(), "savings", null)).id).toBe(spare.id);
  });

  it("asks with both paths when a leaf name is in two parents", async () => {
    const { reserve } = await seed();
    await child("Main Checking", reserve.id);
    const msg = await rejection(resolveFundingAccount(ctx(), "Main Checking", null));
    expect(msg).toContain("more than one account");
    expect(msg).toContain("Bank:Main Checking");
    expect(msg).toContain("Reserve:Main Checking");
    // A longer suffix disambiguates.
    const ok = await resolveFundingAccount(ctx(), "Reserve:Main Checking", null);
    expect(ok.name).toBe("Main Checking");
  });

  it("lists the target first and caps the list with an N more note when nothing matches", async () => {
    const { bank, main } = await seed();
    for (let i = 0; i < 34; i++)
      await child(`Aardvark Holding ${String(i).padStart(2, "0")}`, bank.id);
    const msg = await rejection(resolveFundingAccount(ctx(), "Checking Zebra", null));
    expect(msg).toContain("no account matches");
    const list = msg.split("ask the user which of: ")[1];
    expect(list.startsWith("Assets:Bank:Main Checking")).toBe(true);
    expect(list).toMatch(/, and \d+ more — call list_accounts to see them all$/);
    const shown = list.split(", and ")[0].split(", ");
    expect(shown).toHaveLength(25);
    expect(main.id).toBeGreaterThan(0);
  });

  it("applies the same cap to the no-default ask", async () => {
    const { bank } = await seed();
    for (let i = 0; i < 30; i++) await child(`Holding ${String(i).padStart(2, "0")}`, bank.id);
    const msg = await rejection(resolveFundingAccount(ctx(), undefined, null));
    expect(msg).toContain("ask which account paid it");
    expect(msg).toMatch(/and 7 more — call list_accounts/);
  });

  it("never picks an archived account", async () => {
    const { spare } = await seed();
    await t.repos.ledger.archiveAccount(spare.id);
    const msg = await rejection(resolveFundingAccount(ctx(), "Spare Savings", null));
    expect(msg).toContain("no account matches");
    expect(msg).not.toContain("Spare Savings,");
  });

  it("keeps the single-account fallback and the payee default", async () => {
    const { main, spare } = await seed();
    const payee = await t.repos.payees.insert({
      name: "Tailspin Water",
      default_account_id: spare.id,
    });
    expect((await resolveFundingAccount(ctx(), undefined, payee)).id).toBe(spare.id);
    await t.repos.ledger.archiveAccount(spare.id);
    expect((await resolveFundingAccount(ctx(), undefined, null)).id).toBe(main.id);
  });
});

describe("resolveCategory candidates", () => {
  it("ranks by shared words and caps at 25 with an N more note", async () => {
    for (let i = 0; i < 30; i++)
      await t.repos.categories.insert({ name: `Aardvark ${String(i).padStart(2, "0")}` });
    await t.repos.categories.insert({ name: "Garden Supplies" });
    const msg = await rejection(resolveCategory(ctx(), "Supplies Zebra"));
    const list = msg.split("ask the user which of: ")[1];
    expect(list.startsWith("Garden Supplies")).toBe(true);
    expect(list).toMatch(/, and \d+ more — /);
  });
});

describe("receipts_prepare_record with a path-form account", () => {
  it("prepares a new transaction from the account given by its path", async () => {
    const { main } = await seed();
    await t.repos.categories.insert({ name: "Groceries" });
    const tool = createReceiptToolCatalog().find((x) => x.spec.name === "receipts_prepare_record");
    if (tool === undefined) throw new Error("tool missing");
    const r: ToolResult = await tool.run(
      {
        payee: "Corner Market",
        date: "2026-05-10",
        total: 12.5,
        category: "Groceries",
        account: "Bank Main Checking",
        new_payee: true,
      },
      ctx(),
    );
    expect(r.ok).toBe(true);
    const prepared = (r.ok ? r.data : null) as unknown as PreparedReceiptAction;
    expect(prepared.action.target).toEqual({ create: { accountId: main.id } });
    const out = await executeReceiptAction(t.repos, prepared.action);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const tx = await t.repos.ledger.getTransaction(out.transactionId);
    expect(tx?.splits.some((x) => x.account_id === main.id && x.amount_cents === -1250)).toBe(true);
  });
});
