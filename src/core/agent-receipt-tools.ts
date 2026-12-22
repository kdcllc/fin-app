/**
 * Receipt chat tool: `receipts_prepare_record` turns a receipt (attached or described) into
 * category splits, matched to an imported transaction to re-split or a new one to create. It
 * writes nothing; the user confirms a card and `executeReceiptAction` runs it.
 */
import {
  addDays,
  clean,
  dayGap,
  display,
  parseDate,
  resolveActionPayee,
  resolveCategory,
  resolveFundingAccount,
  toCents,
} from "./agent-action-helpers";
import type { AgentTool, ToolResult } from "./agent-tool-types";
import {
  AgentToolError,
  bad,
  bool,
  defineTool,
  fitRows,
  get,
  int,
  list,
  makeProvenance,
  normalizeText,
  obj,
  success,
  text,
  type Args,
} from "./agent-tools";
import type {
  ReceiptAction,
  ReceiptActionSplit,
  PreparedReceiptAction,
} from "./receipt-action-types";

/** Prefix of the receipts assistant's action tools. */
export const RECEIPTS_TOOL_PREFIX = "receipts_prepare_";

export const RECEIPTS_PROMPT = [
  "To record a receipt (store, gas, online order, medical), call receipts_prepare_record with the merchant, date and total copied from it, and items grouped by expense category with their amounts; put tax, tip and fees in the line they belong to or as their own line so the items add up to the total.",
  "It matches an imported transaction of the same total and splits it, or creates a new one. Bills with a due date go to bills_prepare_record_payment instead.",
  "Receipts saved on the Receipts page are listed by receipts_list (with their text); to record one, pass its receipt_id so the receipt is linked to the transaction.",
  'Nothing is saved until the user presses Confirm on the card; say "review and confirm the card". If it asks for a payee, category or account, ask the user that one question; never guess.',
].join("\n");

const MATCH_DAYS = 5;
const MAX_ITEMS = 20;
const FUNDING_TYPES = new Set(["ASSET", "LIABILITY"]);

interface ItemArg {
  category?: string;
  amount?: number;
  memo?: string;
}

const recordReceipt = defineTool(
  `${RECEIPTS_TOOL_PREFIX}record`,
  "Prepares recording a receipt as category splits: re-splits the matching imported transaction or creates one. Saves nothing; the user confirms a card.",
  obj(
    {
      payee: text("Merchant, as on the receipt."),
      date: text("Purchase date.", { format: "date" }),
      total: { type: "number", description: "Total paid, dollars." },
      items: list(
        "Lines by category; must add up to the total. Omit for one category.",
        obj(
          {
            category: text("Expense category."),
            amount: { type: "number", description: "Dollars." },
            memo: text(""),
          },
          ["category", "amount"],
        ),
      ),
      category: text("Category when there are no items. Default: the payee's."),
      account: text(
        "Paying account: its name or its path from list_accounts (only when no transaction matches).",
      ),
      memo: text(""),
      new_payee: bool("True only after the user said to create a new payee.", false),
      receipt_id: int("Receipt from receipts_list to link.", { minimum: 1 }),
    },
    ["payee", "date", "total"],
  ),
  async (args: Args, ctx): Promise<ToolResult> => {
    const repos = ctx.repos;
    const payeeText = (get<string>(args, "payee") ?? "").trim();
    if (payeeText === "") bad("payee is required");
    const date = parseDate(get<string>(args, "date") ?? "", "date");
    const total = toCents(get<number>(args, "total"), "total");
    const memoArg = get<string>(args, "memo")?.trim();
    const memo = memoArg === undefined || memoArg === "" ? null : memoArg;
    const warnings: string[] = [];

    const receiptId = get<number>(args, "receipt_id") ?? null;
    if (receiptId !== null) {
      const stored = await repos.receipts.get(receiptId);
      if (stored === null) bad(`receipt ${receiptId} does not exist`);
      if (stored?.transaction_id != null) {
        throw new AgentToolError(
          "already_recorded",
          `receipt ${receiptId} is already linked to a transaction`,
        );
      }
    }

    const payee = await resolveActionPayee(
      ctx,
      payeeText,
      get<boolean>(args, "new_payee") === true,
    );
    if (payee === null) warnings.push(`New payee “${clean(payeeText)}” will be created.`);

    // Splits: the given items, else one line in the named or default category.
    const items = get<ItemArg[]>(args, "items") ?? [];
    if (items.length > MAX_ITEMS) bad(`at most ${MAX_ITEMS} items; group them by category`);
    const splits: (ReceiptActionSplit & { name: string })[] = [];
    if (items.length > 0) {
      for (const [i, item] of items.entries()) {
        const cat = await resolveCategory(ctx, item.category ?? "");
        const cents = toCents(item.amount, `items[${i}].amount`);
        const itemMemo = item.memo?.trim() || null;
        const same = splits.find((s) => s.categoryId === cat.id && itemMemo === null);
        if (same !== undefined && same.memo === null) same.amountCents += cents;
        else
          splits.push({ categoryId: cat.id, amountCents: cents, memo: itemMemo, name: cat.name });
      }
      const sum = splits.reduce((s, x) => s + x.amountCents, 0);
      if (sum !== total) {
        bad(
          `the items add up to ${display(sum)} but the total is ${display(total)}; add tax, tip or fees as items or fix an amount`,
        );
      }
    } else {
      const categoryArg = get<string>(args, "category");
      let categoryId: number | null = payee?.default_category_id ?? null;
      let name = "Uncategorized";
      if (categoryArg !== undefined) {
        const cat = await resolveCategory(ctx, categoryArg);
        categoryId = cat.id;
        name = cat.name;
      } else if (categoryId !== null) {
        name = (await repos.categories.get(categoryId))?.name ?? name;
      } else {
        warnings.push("No category given; it will be Uncategorized.");
      }
      splits.push({ categoryId, amountCents: total, memo: null, name });
    }

    // Match: an imported outflow of the same total near the date, to this payee (or one whose
    // text names it when the transaction has no payee yet).
    const wanted = normalizeText(payeeText);
    const candidates = (
      await repos.bills.listCandidateTransactions({
        from: addDays(date, -MATCH_DAYS),
        to: addDays(date, MATCH_DAYS),
      })
    )
      .filter((c) => c.amount_cents === total)
      .filter((c) =>
        payee !== null && c.payee_id === payee.id
          ? true
          : c.payee_id === null && normalizeText(c.memo ?? "").includes(wanted),
      )
      .sort((a, b) => dayGap(a.date, date) - dayGap(b.date, date));
    const existing = candidates[0] ?? null;

    const rows: { label: string; value: string }[] = [
      { label: "Payee", value: payee === null ? `${clean(payeeText)} (new)` : clean(payee.name) },
      { label: "Date", value: date },
      { label: "Total", value: display(total) },
      ...splits.map((s) => ({
        label: clean(s.name),
        value: `${display(s.amountCents)}${s.memo === null ? "" : ` (${clean(s.memo)})`}`,
      })),
    ];
    if (memo !== null) rows.push({ label: "Memo", value: clean(memo) });

    let target: ReceiptAction["target"];
    if (existing !== null) {
      target = { existingTransactionId: existing.transaction_id };
      const tx = await repos.ledger.getTransaction(existing.transaction_id);
      const current: string[] = [];
      const currentByAccount = new Map<number, number>();
      for (const split of tx?.splits ?? []) {
        const account = await repos.ledger.getAccount(split.account_id);
        if (account === null || FUNDING_TYPES.has(account.type)) continue;
        current.push(`${clean(account.name)} ${display(split.amount_cents)}`);
        currentByAccount.set(
          account.id,
          (currentByAccount.get(account.id) ?? 0) + split.amount_cents,
        );
      }
      const uncategorized = await repos.ledger.getSystemAccount("uncategorized");
      const proposed = new Map<number, number>();
      for (const s of splits) {
        const id = s.categoryId ?? uncategorized?.id ?? 0;
        proposed.set(id, (proposed.get(id) ?? 0) + s.amountCents);
      }
      const unchanged =
        proposed.size === currentByAccount.size &&
        [...proposed].every(([id, cents]) => currentByAccount.get(id) === cents);
      if (unchanged) {
        throw new AgentToolError(
          "already_recorded",
          `the ${display(total)} transaction on ${existing.date} is already split that way`,
        );
      }
      rows.push(
        { label: "Transaction", value: `Split existing ${existing.date} ${display(total)}` },
        { label: "Currently", value: current.join(", ") || "no category" },
      );
    } else {
      const account = await resolveFundingAccount(ctx, get<string>(args, "account"), payee);
      target = { create: { accountId: account.id } };
      rows.push({ label: "Transaction", value: `New from ${clean(account.name)}` });
      warnings.push(
        "No matching transaction is in the book yet, so one will be created. A later statement import flags it as a possible duplicate.",
      );
    }

    const action: ReceiptAction = {
      kind: "record_receipt",
      payee: payee === null ? { newName: payeeText } : { id: payee.id },
      date,
      totalCents: total,
      memo,
      splits: splits.map(({ categoryId, amountCents, memo: m }) => ({
        categoryId,
        amountCents,
        memo: m,
      })),
      target,
      receiptId,
    };
    if (receiptId !== null)
      rows.push({ label: "Receipt file", value: `Linked (receipt ${receiptId})` });
    const prepared: PreparedReceiptAction = {
      action,
      summary: {
        title: `Record ${display(total)} receipt from ${payee === null ? clean(payeeText) : clean(payee.name)}`,
        lines: rows,
        warnings,
      },
    };
    return success(
      prepared as unknown as Record<string, unknown>,
      makeProvenance([], [], { prepared: action.kind }),
    );
  },
);

const MAX_RECEIPT_ROWS = 40;
const TEXT_PREVIEW = 600;

const receiptsList = defineTool(
  "receipts_list",
  "Lists receipts saved on the Receipts page (newest first) with id, date, merchant, total, business, whether linked, and the start of their text.",
  obj({
    year: int("Year.", { minimum: 1970, maximum: 2200 }),
    unlinked_only: bool("Only receipts not linked to a transaction.", false),
    search: text("Text to find."),
  }),
  async (args: Args, ctx): Promise<ToolResult> => {
    const all = await ctx.repos.receipts.list({
      year: get<number>(args, "year"),
      linked: get<boolean>(args, "unlinked_only") === true ? false : undefined,
      search: get<string>(args, "search"),
    });
    const rows = all.slice(0, MAX_RECEIPT_ROWS).map((r) => ({
      id: r.id,
      date: r.receipt_date,
      merchant: clean(r.payee_name ?? r.merchant ?? r.original_name),
      total: r.total_cents === null ? null : display(r.total_cents),
      business: clean(r.business_name ?? "Personal"),
      linked: r.transaction_id !== null,
      text: clean(r.text.slice(0, TEXT_PREVIEW)),
    }));
    const { kept, truncated } = fitRows(rows, (k) => ({ receipts: k }));
    return success({ receipts: kept }, makeProvenance([], [], { tool: "receipts_list" }), {
      truncated: truncated || all.length > MAX_RECEIPT_ROWS,
    });
  },
);

/** The receipts module tools: one read tool and one prepare tool. */
export function createReceiptToolCatalog(): AgentTool[] {
  return [receiptsList, recordReceipt];
}
