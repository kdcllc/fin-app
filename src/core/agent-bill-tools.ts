/**
 * Read-only chat tools over bills, insurance policies and stored document text. Nothing here
 * writes. Built inside `createBillToolCatalog()` so `agent-tools.ts` stays free of this module.
 * Keep the three specs short: tool specs share the model's context window with the history.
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
  formatMoney,
  get,
  int,
  makeProvenance,
  normalizeText,
  obj,
  success,
  text,
  type Args,
} from "./agent-tools";
import type { BillAction, BillActionSummary } from "./bill-action-types";
import { billStatus, chooseBillForDocument } from "./repositories/bills";

/** Prefix of this module's action tools (`bills_prepare_record_payment`). */
export const BILLS_TOOL_PREFIX = "bills_prepare_";

export const BILLS_PROMPT = [
  "Cite the file and page of every document passage you use.",
  "documents_search returns short passages only; to answer about coverage, limits, deductibles, exclusions or conditions, read the matching pages in full with documents_read_page.",
  "To record a bill payment from an attached receipt or what the user says, call bills_prepare_record_payment with the payee, amount and payment date copied from it; add the bill month, amount due, due date and confirmation number when shown.",
  'It only prepares; nothing is saved until the user presses Confirm on the card. Never say the payment was recorded; say "review and confirm the card".',
  "If it asks for a payee or account, ask the user that one question; never guess.",
].join("\n");

const MAX_BILL_ROWS = 60;
const MAX_HITS = 8;
const SEARCH_POOL = 100;
const STATUSES = ["due", "paid", "partial", "overdue", "none"] as const;

/** Policy numbers show their last four characters only. */
export function maskPolicyNumber(value: string | null): string | null {
  if (value === null) return null;
  const v = value.trim();
  if (v === "") return null;
  return v.length <= 4 ? "*".repeat(v.length) : `${"*".repeat(v.length - 4)}${v.slice(-4)}`;
}

const contains = (haystack: string, needle: string): boolean =>
  normalizeText(haystack).includes(normalizeText(needle));

function currentYear(today: string): number {
  return Number(today.slice(0, 4));
}

const billsList = defineTool(
  "bills_list",
  "Lists bills of one year (default this year) with amount due, due date, paid, status and document names. Status comes from linked payments.",
  obj({
    payee: text("Payee name text."),
    year: int("Year.", { minimum: 1970, maximum: 2200 }),
    status: text("Status.", { enum: STATUSES }),
  }),
  async (args: Args, ctx): Promise<ToolResult> => {
    const year = get<number>(args, "year") ?? currentYear(ctx.today);
    const payee = get<string>(args, "payee");
    const status = get<string>(args, "status");
    const bills = await ctx.repos.bills.listForYear(year);
    const rows = bills
      .map((b) => ({
        b,
        status: billStatus(
          b.amount_due_cents,
          b.paid_cents,
          b.due_date,
          ctx.today,
          b.documents.length > 0,
        ),
      }))
      .filter((r) => payee === undefined || contains(r.b.payee_name, payee))
      .filter((r) => status === undefined || r.status === status)
      .slice(0, MAX_BILL_ROWS)
      .map(({ b, status: s }) => ({
        payee: clean(b.payee_name),
        period: b.period,
        amount_due: b.amount_due_cents === null ? null : formatMoney(b.amount_due_cents),
        due_date: b.due_date,
        paid: formatMoney(b.paid_cents),
        status: s,
        documents: b.documents.map((d) => clean(d.original_name)),
      }));
    const { kept, truncated } = fitRows(rows, (k) => ({ year, bills: k }));
    return success({ year, bills: kept }, makeProvenance([], [], { year, payee, status }), {
      truncated: truncated || bills.length > MAX_BILL_ROWS,
    });
  },
);

const documentsSearch = defineTool(
  "documents_search",
  "Searches the text of stored bill and insurance documents; returns up to 8 passages with file and page. Cite the file and page of each passage you use; say so when nothing matches.",
  obj(
    {
      query: text("Words to find.", { minLength: 1 }),
      area: text("Area.", { enum: ["bills", "insurance"] }),
      policy: text("Insurer or policy name."),
      payee: text("Payee name."),
    },
    ["query"],
  ),
  async (args: Args, ctx): Promise<ToolResult> => {
    const query = get<string>(args, "query") ?? "";
    const area = get<string>(args, "area");
    const policyText = get<string>(args, "policy");
    const payeeText = get<string>(args, "payee");
    const pool = await ctx.repos.bills.searchPages(query, SEARCH_POOL);
    const hits: Record<string, unknown>[] = [];
    let more = false;
    for (const hit of pool) {
      if (area !== undefined && hit.owner !== (area === "bills" ? "bill" : "insurance")) continue;
      let policy: string | null = null;
      let payee: string | null = null;
      if (hit.owner === "insurance") {
        const p = await ctx.repos.insurance.getPolicy(hit.parent_id);
        if (p === null) continue;
        policy = `${p.insurer} ${p.label}`;
        if (policyText !== undefined && !contains(policy, policyText)) continue;
        if (payeeText !== undefined) continue;
      } else {
        const bill = await ctx.repos.bills.getBill(hit.parent_id);
        const row = bill === null ? null : await ctx.repos.payees.get(bill.payee_id);
        if (row === null) continue;
        payee = row.name;
        if (payeeText !== undefined && !contains(payee, payeeText)) continue;
        if (policyText !== undefined) continue;
      }
      if (hits.length >= MAX_HITS) {
        more = true;
        break;
      }
      hits.push({
        area: hit.owner === "bill" ? "bills" : "insurance",
        file: clean(hit.archived_path),
        page: hit.page_no,
        snippet: clean(hit.snippet),
        ...(policy === null ? {} : { policy: clean(policy) }),
        ...(payee === null ? {} : { payee: clean(payee) }),
      });
    }
    const { kept, truncated } = fitRows(hits, (k) => ({ hits: k }));
    return success(
      { hits: kept },
      makeProvenance([], [], { query, area, policy: policyText, payee: payeeText }),
      { truncated: truncated || more },
    );
  },
);

/** Characters of page text one documents_read_page call returns. */
const READ_CAP_CHARS = 7000;

/** Page text for the model: control characters dropped, line breaks kept, runs of spaces folded. */
function pageText(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .replace(/[^\S\n]+/gu, " ")
    .replace(/\p{Cc}/gu, (ch) => (ch === "\n" ? ch : ""))
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

const documentsReadPage = defineTool(
  "documents_read_page",
  "Reads the full stored text of a bill or insurance document, from a page on. Use it after documents_search to read coverage terms, limits, exclusions and conditions in full; cite file and page.",
  obj(
    {
      file: text("File as documents_search or insurance_policies_list gave it.", { minLength: 1 }),
      page: int("First page to read (default 1).", { minimum: 1, maximum: 10000 }),
    },
    ["file"],
  ),
  async (args: Args, ctx): Promise<ToolResult> => {
    const file = (get<string>(args, "file") ?? "").trim();
    const from = get<number>(args, "page") ?? 1;
    const docs = await ctx.repos.bills.documentsByPath(file);
    if (docs.length === 0) {
      throw new AgentToolError("not_found", "no stored document has that file name");
    }
    const doc = docs[0];
    const all = await ctx.repos.bills.listPages(doc.owner, doc.document_id);
    const pages: { page: number; text: string }[] = [];
    let used = 0;
    let more = false;
    for (const p of all) {
      if (p.page_no < from) continue;
      const room = READ_CAP_CHARS - used;
      if (room <= 200) {
        more = true;
        break;
      }
      const body = pageText(p.text);
      if (body.length > room) {
        pages.push({ page: p.page_no, text: `${body.slice(0, room)}…` });
        more = true;
        break;
      }
      pages.push({ page: p.page_no, text: body });
      used += body.length;
    }
    const lastPage = all[all.length - 1]?.page_no ?? 0;
    const last = pages[pages.length - 1]?.page ?? from;
    const next = more && last < lastPage ? last + 1 : null;
    return success(
      {
        file: clean(file),
        area: doc.owner === "bill" ? "bills" : "insurance",
        page_count: all.length,
        pages,
        ...(pages.length === 0 ? { note: "No readable text from that page on." } : {}),
        ...(next === null ? {} : { next_page: next }),
      },
      makeProvenance([], [], { file: clean(file), page: from }),
      { truncated: more },
    );
  },
);

const insurancePoliciesList = defineTool(
  "insurance_policies_list",
  "Lists insurance policies (personal or business) with insurer, label, masked policy number, term and documents.",
  obj({}),
  async (_args: Args, ctx): Promise<ToolResult> => {
    const policies = await ctx.repos.insurance.listPolicies();
    const rows: Record<string, unknown>[] = [];
    for (const p of policies) {
      const docs = await ctx.repos.insurance.listDocuments(p.id);
      rows.push({
        covers: p.owner,
        insurer: clean(p.insurer),
        label: clean(p.label),
        policy_number: maskPolicyNumber(p.policy_number),
        term_start: p.term_start,
        term_end: p.term_end,
        documents: docs.map((d) => ({
          file: clean(d.archived_path),
          kind: d.kind,
          pages: d.page_count,
          pages_unread: d.pages_unread,
        })),
      });
    }
    const { kept, truncated } = fitRows(rows, (k) => ({ policies: k }));
    return success({ policies: kept }, makeProvenance([], [], {}), { truncated });
  },
);

// ---------------------------------------------------------------------------
// bills_prepare_record_payment: resolves everything, writes nothing

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const MATCH_DAYS = 7;
const BILL_WINDOW_DAYS = 45;
const recordPayment = defineTool(
  `${BILLS_TOOL_PREFIX}record_payment`,
  "Prepares recording a bill payment (e.g. from an attached receipt or confirmation): finds or creates the payee's bill, links the matching ledger transaction or creates the payment. Saves nothing; the user confirms a card.",
  obj(
    {
      payee: text("Who was paid, as written on the receipt."),
      amount: { type: "number", description: "Amount paid, dollars." },
      paid_date: text("Payment date.", { format: "date" }),
      period: text("Bill month YYYY-MM. Default: the open bill due nearest the payment."),
      amount_due: { type: "number", description: "Statement amount due, dollars." },
      due_date: text("Statement due date.", { format: "date" }),
      account: text(
        "Account it was paid from: its name or its path from list_accounts (needed only when no transaction matches).",
      ),
      category: text("Expense category. Default: the payee's."),
      memo: text("Short memo, e.g. a confirmation number."),
      new_payee: bool("True only after the user said to create a new payee.", false),
    },
    ["payee", "amount", "paid_date"],
  ),
  async (args: Args, ctx): Promise<ToolResult> => {
    const repos = ctx.repos;
    const payeeText = (get<string>(args, "payee") ?? "").trim();
    if (payeeText === "") bad("payee is required");
    const cents = toCents(get<number>(args, "amount"), "amount");
    const paidDate = parseDate(get<string>(args, "paid_date") ?? "", "paid_date");
    const periodArg = get<string>(args, "period");
    if (periodArg !== undefined && !PERIOD.test(periodArg)) bad("period must look like 2026-03");
    const dueArg = get<number>(args, "amount_due");
    const amountDue = dueArg === undefined ? null : toCents(dueArg, "amount_due");
    const dueDateArg = get<string>(args, "due_date");
    const dueDate = dueDateArg === undefined ? null : parseDate(dueDateArg, "due_date");
    const memoArg = get<string>(args, "memo")?.trim();
    const memo = memoArg === undefined || memoArg === "" ? null : memoArg;
    const warnings: string[] = [];

    // Payee: remembered alias, exact or strong match; a new one only when the user said so.
    const payee = await resolveActionPayee(
      ctx,
      payeeText,
      get<boolean>(args, "new_payee") === true,
    );
    if (payee === null) warnings.push(`New payee “${clean(payeeText)}” will be created.`);

    // Bill: the given month, else the payee's open bill due nearest the payment, else its month.
    const year = Number(paidDate.slice(0, 4));
    const bills =
      payee === null
        ? []
        : [
            ...(await repos.bills.listForYear(year - 1)),
            ...(await repos.bills.listForYear(year)),
          ].filter((b) => b.payee_id === payee.id);
    let period = periodArg;
    if (period === undefined) {
      const open = bills
        .filter((b) => b.amount_due_cents === null || b.paid_cents < b.amount_due_cents)
        .filter((b) => b.due_date !== null && dayGap(b.due_date, paidDate) <= BILL_WINDOW_DAYS)
        .sort((a, b) => dayGap(a.due_date!, paidDate) - dayGap(b.due_date!, paidDate));
      period = open[0]?.period ?? paidDate.slice(0, 7);
    }
    const monthBills = bills.filter((b) => b.period === period);
    const choice = chooseBillForDocument(
      monthBills.map((b) => ({
        bill: b,
        hasStatement: b.statement_date !== null,
        paidCents: b.paid_cents,
        sha256s: [],
      })),
      { kind: "payment", amountCents: cents },
    );
    const bill = monthBills.find((b) => b.id === choice.billId) ?? null;
    if (bill === null) warnings.push(`A new bill for ${period} will be created.`);

    // Refuse a payment already linked to this bill.
    for (const link of bill?.links ?? []) {
      if (link.amount_cents !== cents) continue;
      const linked = await repos.payments.get(link.transaction_id);
      if (linked !== null && dayGap(linked.date, paidDate) <= MATCH_DAYS) {
        throw new AgentToolError(
          "already_recorded",
          `the ${period} bill already has a ${display(cents)} payment on ${linked.date}`,
        );
      }
    }
    const effectiveDue = bill?.amount_due_cents ?? amountDue;
    const paidBefore = bill?.paid_cents ?? 0;
    if (effectiveDue !== null && paidBefore >= effectiveDue) {
      warnings.push("This bill is already marked paid.");
    } else if (effectiveDue !== null && paidBefore + cents !== effectiveDue) {
      warnings.push(`The payment differs from the amount due of ${display(effectiveDue)}.`);
    }

    // Transaction: an unlinked outflow to this payee for the same amount near the date.
    const candidates =
      payee === null
        ? []
        : (
            await repos.bills.listCandidateTransactions({
              from: addDays(paidDate, -MATCH_DAYS),
              to: addDays(paidDate, MATCH_DAYS),
            })
          )
            .filter((c) => c.payee_id === payee.id && c.amount_cents === cents)
            .sort((a, b) => dayGap(a.date, paidDate) - dayGap(b.date, paidDate));
    const existing = candidates[0] ?? null;

    const rows: { label: string; value: string }[] = [
      { label: "Payee", value: payee === null ? `${clean(payeeText)} (new)` : clean(payee.name) },
      { label: "Bill month", value: period },
    ];
    if (monthBills.length > 1 && bill !== null) {
      rows.push({
        label: "Bill",
        value: `${bill.statement_date ?? "no statement date"} · ${
          bill.amount_due_cents === null ? "amount due unknown" : display(bill.amount_due_cents)
        }`,
      });
    }
    if (effectiveDue !== null) rows.push({ label: "Amount due", value: display(effectiveDue) });
    const shownDue = bill?.due_date ?? dueDate;
    if (shownDue !== null) rows.push({ label: "Due date", value: shownDue });
    rows.push({ label: "Payment", value: display(cents) }, { label: "Paid on", value: paidDate });

    let payment: BillAction["payment"];
    if (existing !== null) {
      payment = { existingTransactionId: existing.transaction_id };
      rows.push({
        label: "Transaction",
        value: `Link existing ${existing.date} ${display(existing.amount_cents)}${existing.memo ? ` (${clean(existing.memo)})` : ""}`,
      });
    } else {
      const account = await resolveFundingAccount(ctx, get<string>(args, "account"), payee);
      const categoryArg = get<string>(args, "category");
      let categoryId: number | null = payee?.default_category_id ?? null;
      let categoryName: string | null = null;
      if (categoryArg !== undefined) {
        const cat = await resolveCategory(ctx, categoryArg);
        categoryId = cat.id;
        categoryName = cat.name;
      } else if (categoryId !== null) {
        categoryName = (await repos.categories.get(categoryId))?.name ?? null;
      }
      payment = { create: { accountId: account.id, categoryId, memo } };
      rows.push(
        { label: "Transaction", value: `New payment from ${clean(account.name)}` },
        { label: "Category", value: categoryName === null ? "Uncategorized" : clean(categoryName) },
      );
      if (memo !== null) rows.push({ label: "Memo", value: clean(memo) });
      warnings.push(
        "No matching transaction is in the book yet, so one will be created. A later statement import flags it as a possible duplicate.",
      );
    }

    const action: BillAction = {
      kind: "record_bill_payment",
      payee: payee === null ? { newName: payeeText } : { id: payee.id },
      period,
      billId: bill?.id ?? null,
      amountDueCents: amountDue,
      dueDate,
      amountCents: cents,
      paidDate,
      payment,
    };
    const summary: BillActionSummary = {
      title: `Record ${display(cents)} payment to ${payee === null ? clean(payeeText) : clean(payee.name)}`,
      lines: rows,
      warnings,
    };
    return success(
      { action, summary } as unknown as Record<string, unknown>,
      makeProvenance([], [], { prepared: action.kind }),
    );
  },
);

/** The bills module tools: three read-only tools and one prepare tool. */
export function createBillToolCatalog(): AgentTool[] {
  return [billsList, documentsSearch, documentsReadPage, insurancePoliciesList, recordPayment];
}
