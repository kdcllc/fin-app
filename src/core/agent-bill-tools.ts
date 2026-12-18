/**
 * Read-only chat tools over bills, insurance policies and stored document text. Nothing here
 * writes. Built inside `createBillToolCatalog()` so `agent-tools.ts` stays free of this module.
 * Keep the three specs short: tool specs share the model's context window with the history.
 */
import type { AgentTool, ToolResult } from "./agent-tool-types";
import {
  defineTool,
  fitRows,
  formatMoney,
  get,
  int,
  makeProvenance,
  normalizeText,
  obj,
  sanitizeUntrustedText,
  success,
  text,
  type Args,
} from "./agent-tools";
import { billStatus } from "./repositories/bills";

/** Prefix reserved for this module's action tools; it has none, so no tool name starts with it. */
export const BILLS_TOOL_PREFIX = "bills_prepare_";

export const BILLS_PROMPT =
  "The bills tools only read. Cite the file and page of every document passage you use.";

const MAX_BILL_ROWS = 60;
const MAX_HITS = 8;
const SEARCH_POOL = 100;
const STATUSES = ["due", "paid", "partial", "overdue", "none"] as const;

const clean = (value: string | null | undefined): string => sanitizeUntrustedText(value ?? "");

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

const insurancePoliciesList = defineTool(
  "insurance_policies_list",
  "Lists insurance policies with insurer, label, masked policy number, term and documents.",
  obj({}),
  async (_args: Args, ctx): Promise<ToolResult> => {
    const policies = await ctx.repos.insurance.listPolicies();
    const rows: Record<string, unknown>[] = [];
    for (const p of policies) {
      const docs = await ctx.repos.insurance.listDocuments(p.id);
      rows.push({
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

/** The three read-only tools of the bills module. */
export function createBillToolCatalog(): AgentTool[] {
  return [billsList, documentsSearch, insurancePoliciesList];
}
