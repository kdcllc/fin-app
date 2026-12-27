import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeReceiptAction } from "../../src/core";
import type { AgentToolContext, PreparedReceiptAction, ToolResult } from "../../src/core";
import { createBillToolCatalog } from "../../src/core/agent-bill-tools";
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

describe("investments-polish: account matching follow-ups", () => {
  it("F11: digits-only text that is not an active funding account id never reaches the contains step", async () => {
    const { bank } = await seed();
    await child("Card 1234", bank.id);
    const msg = await rejection(resolveFundingAccount(ctx(), "1234", null));
    expect(msg).toContain("no account with the id 1234");
    expect(msg).toContain("Card 1234");
  });

  it("F11: an active funding account id still matches, even one that is also in a name", async () => {
    const { spare, bank } = await seed();
    await child(`Card ${spare.id}`, bank.id);
    expect((await resolveFundingAccount(ctx(), String(spare.id), null)).id).toBe(spare.id);
  });

  it("F12: a bare name matching by suffix and by prefix asks instead of picking silently", async () => {
    const { bank } = await seed();
    await child("Checking Reserve", bank.id);
    const msg = await rejection(resolveFundingAccount(ctx(), "Checking", null));
    expect(msg).toContain("more than one account");
    expect(msg).toContain("Bank:Main Checking");
    expect(msg).toContain("Bank:Checking Reserve");
  });

  it("F12: an account whose name equals the text wins over longer names", async () => {
    const { bank } = await seed();
    await child("Checking Reserve", bank.id);
    const exact = await child("Checking", bank.id);
    expect((await resolveFundingAccount(ctx(), "checking", null)).id).toBe(exact.id);
  });

  it("F13: an archived account is not matched and the result names the open ones", async () => {
    const { spare, main } = await seed();
    await t.repos.ledger.archiveAccount(spare.id);
    const msg = await rejection(resolveFundingAccount(ctx(), "Spare Savings", null));
    expect(msg).toMatch(/^no account matches "Spare Savings"/);
    expect(msg).toContain("Bank:Main Checking");
    expect(msg).not.toContain("Spare Savings,");
    expect(msg.split("ask the user which of: ")[1]).not.toContain("Spare");
    expect(main.id).toBeGreaterThan(0);
  });

  it("F13: an archived account's id is not matched", async () => {
    const { spare } = await seed();
    await t.repos.ledger.archiveAccount(spare.id);
    const msg = await rejection(resolveFundingAccount(ctx(), String(spare.id), null));
    expect(msg).toContain(`no account with the id ${spare.id}`);
  });

  it("F13: a placeholder (non-funding) account's id is not matched", async () => {
    const { bank } = await seed();
    const msg = await rejection(resolveFundingAccount(ctx(), String(bank.id), null));
    expect(msg).toContain(`no account with the id ${bank.id}`);
  });

  it("F13: record_bill_payment accepts an account written as a path", async () => {
    const { main } = await seed();
    const tool = createBillToolCatalog().find((x) => x.spec.name.includes("record_payment"));
    if (tool === undefined) throw new Error("tool missing");
    const r: ToolResult = await tool.run(
      {
        payee: "Tailspin Water",
        amount: 40.5,
        paid_date: "2026-05-10",
        account: "Assets:Bank:Main Checking",
        new_payee: true,
      },
      ctx(),
    );
    expect(r.ok).toBe(true);
    const data = (r.ok ? r.data : null) as unknown as { action: { payment: unknown } };
    expect(data.action.payment).toMatchObject({ create: { accountId: main.id } });
  });
});

describe("bills-chat-actions: account matching edge cases", () => {
  it("resolves a leaf name shared with an archived account to the open one", async () => {
    const { reserve, main } = await seed();
    const old = await child("Main Checking", reserve.id);
    await t.repos.ledger.archiveAccount(old.id);
    expect((await resolveFundingAccount(ctx(), "Main Checking", null)).id).toBe(main.id);
  });

  it("matches a full path written in mixed case with spaces around the colons", async () => {
    const { main } = await seed();
    const got = await resolveFundingAccount(ctx(), "  ASSETS : bank :  main checking ", null);
    expect(got.id).toBe(main.id);
  });

  it("lets the path pick the right account when the same leaf name has two parents", async () => {
    const { reserve, main } = await seed();
    const other = await child("Main Checking", reserve.id);
    expect((await resolveFundingAccount(ctx(), "reserve:main checking", null)).id).toBe(other.id);
    expect((await resolveFundingAccount(ctx(), "BANK:MAIN CHECKING", null)).id).toBe(main.id);
  });

  it("does not take an archived payee default when several open accounts remain", async () => {
    const { spare } = await seed();
    const payee = await t.repos.payees.insert({
      name: "Tailspin Water",
      default_account_id: spare.id,
    });
    await t.repos.ledger.archiveAccount(spare.id);
    await child("Extra Checking", (await seed2Bank()).id);
    const msg = await rejection(resolveFundingAccount(ctx(), undefined, payee));
    expect(msg).toContain("ask which account paid it");
    expect(msg).not.toContain("Spare Savings");
  });

  it("asks (and names no account) when the text is only whitespace and nothing is the default", async () => {
    await seed();
    await expect(resolveFundingAccount(ctx(), "   ", null)).rejects.toThrow();
  });

  it("asks when a leaf name matches an archived account only, naming no archived path", async () => {
    const { reserve } = await seed();
    const old = await child("Old Vault", reserve.id);
    await t.repos.ledger.archiveAccount(old.id);
    const msg = await rejection(resolveFundingAccount(ctx(), "old vault", null));
    expect(msg).toContain("no account matches");
    expect(msg).not.toContain("Reserve:Old Vault");
  });
});

async function seed2Bank() {
  const all = await t.repos.ledger.listAccounts();
  const bank = all.find((a) => a.name === "Bank");
  if (bank === undefined) throw new Error("no Bank");
  return bank;
}
