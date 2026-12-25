/**
 * Agent tools for business invoicing: read tools plus `prepare_*` action tools (design-brief D5).
 * Prepare tools resolve names to ids, fill defaults and validate through core validators, but
 * NEVER write: they return a `PreparedBusinessAction` the user confirms on a card. Everything is
 * built inside `createBusinessToolCatalog()` (no module-level tools) so `agent-tools.ts` can
 * import this module while this module imports helpers from `agent-tools.ts`.
 */
import type { AgentTool, AgentToolContext, ToolResult } from "../agent-tool-types";
import {
  AgentToolError,
  bad,
  bool,
  defineTool,
  fitRows,
  formatMoney,
  get,
  int,
  list,
  makeProvenance,
  matchScore,
  normalizeText,
  obj,
  resolveDateRange,
  sanitizeUntrustedText,
  success,
  text,
  type Args,
  type Schema,
} from "../agent-tools";
import type {
  BusinessAction,
  BusinessActionKind,
  BusinessActionLine,
  BusinessActionSummary,
} from "./business-action-types";
import type {
  Business,
  Customer,
  EstimateDisplayStatus,
  InvoiceDetail,
  InvoiceDisplayStatus,
  InvoiceWithBalance,
  RecurringFrequency,
} from "./business-types";
import { parseMoneyToCents, parseQuantityToMilli } from "./business-parse";
import { getCustomer, listBusinesses, listCustomers, validateCustomerInput } from "./businesses";
import { listEstimates } from "./estimates";
import { ValidationError } from "../errors";
import { lineAmountCents } from "./invoice-math";
import { nextNumberPreview } from "./invoice-numbering";
import { canDeleteInvoice, getInvoiceDetail, hasRecurringSource, listInvoices } from "./invoices";
import { customerBalances, isOpenInvoice, receivablesSummary } from "./receivables";
import { summarizeUnbilledTime } from "./time-log";

/** Every action-preparing tool name starts with this prefix. */
export const BUSINESS_TOOL_PREFIX = "prepare_";

/** Appended to the system prompt only when `prepare_*` business tools are offered. */
export const BUSINESS_PROMPT = [
  "The prepare_* tools only prepare an action; nothing is written until the user presses Confirm on the card shown under your reply.",
  'Never say an action was done, created, sent or recorded. Say "review and confirm the card" instead.',
  "If required information is missing, ask for it in one short question at a time; never guess names, amounts, rates or dates.",
  "For a new customer ask for the name (required), then company, billing email(s), address, default hourly rate, payment terms and customer code before preparing.",
  "Invoice lines are hours times rate: use the rate the user gives, else the customer's default hourly rate; if neither exists, ask for the rate.",
  'Dates are YYYY-MM-DD; resolve words like "last month" or "yesterday" against today\'s date.',
  'Copy money values from the tool results\' "display" strings and the card summary; never compute them yourself.',
].join("\n");

/** The 19 `prepare_<kind>` tool names, one per `BusinessActionKind`. */
export const BUSINESS_ACTION_KINDS: readonly BusinessActionKind[] = [
  "create_customer",
  "update_customer",
  "create_invoice",
  "update_invoice_draft",
  "issue_invoice",
  "mark_invoice_sent",
  "record_invoice_payment",
  "void_invoice",
  "delete_invoice",
  "create_credit_note",
  "write_off_invoice",
  "create_estimate",
  "convert_estimate",
  "log_time",
  "bill_unbilled_time",
  "create_recurring_schedule",
  "delete_recurring_schedule",
  "log_reminder",
  "donate_invoice",
];

const INVOICE_STATUSES: readonly InvoiceDisplayStatus[] = [
  "draft",
  "sent",
  "partial",
  "paid",
  "overdue",
  "void",
];
const ESTIMATE_STATUSES: readonly EstimateDisplayStatus[] = [
  "draft",
  "sent",
  "accepted",
  "declined",
  "expired",
];
const FREQUENCIES: readonly RecurringFrequency[] = ["weekly", "biweekly", "monthly"];
const WRITE_OFF_REASON = "Written off via assistant";
const MAX_LINES = 50;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const money = (cents: number) => formatMoney(cents);
const clean = (value: string | null | undefined): string => sanitizeUntrustedText(value ?? "");
const needsInput = (what: string): never => {
  throw new AgentToolError("needs_input", what);
};

function parseDate(value: string, label: string): string {
  const parsed = new Date(`${value}T00:00:00Z`);
  const ok =
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
  if (!ok) bad(`${label} must be a valid YYYY-MM-DD date`);
  return value;
}

/** Hours/quantity as thousandths: integer-safe, at most 3 decimals. */
function toMilli(value: unknown, label: string): number {
  const milli = parseQuantityToMilli(String(value).trim());
  if (milli === null || milli <= 0)
    bad(`${label} must be a positive number with at most 3 decimals`);
  return milli as number;
}

/** Dollars (number or decimal string, at most 2 decimals) to integer cents. */
function toCents(value: unknown, label: string): number {
  const cents = parseMoneyToCents(String(value).trim());
  if (cents === null || cents < 0) bad(`${label} must be an amount with at most 2 decimals`);
  return cents as number;
}

function milliText(milli: number): string {
  const whole = Math.trunc(milli / 1000);
  const frac = String(milli % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return frac === "" ? String(whole) : `${whole}.${frac}`;
}

const row = (label: string, value: string): { label: string; value: string } => ({
  label,
  value,
});

function summaryOf(
  title: string,
  lines: { label: string; value: string }[],
  warnings: string[] = [],
): BusinessActionSummary {
  return { title, lines, warnings };
}

function prepared(action: BusinessAction, summary: BusinessActionSummary): ToolResult {
  return success(
    { action, summary } as unknown as Record<string, unknown>,
    makeProvenance([], [], { prepared: action.kind }),
  );
}

function customerNames(customers: Customer[]): string {
  return customers
    .slice(0, 8)
    .map((c) => clean(c.name))
    .join(", ");
}

// ---------------------------------------------------------------------------
// Resolution of names to rows (all reads)
// ---------------------------------------------------------------------------

async function resolveBusiness(ctx: AgentToolContext, name: string | undefined): Promise<Business> {
  const all = await listBusinesses(ctx.repos);
  if (all.length === 0) throw new AgentToolError("no_business", "No business is set up.");
  const names = (): string => all.map((b) => clean(b.name)).join(", ");
  if (name !== undefined) {
    const wanted = normalizeText(name);
    const exact = all.filter((b) => normalizeText(b.name) === wanted);
    const matches =
      exact.length > 0 ? exact : all.filter((b) => normalizeText(b.name).includes(wanted));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new AgentToolError(
        "business_ambiguous",
        `Several businesses match; pass "business" as one of: ${matches.map((b) => clean(b.name)).join(", ")}`,
      );
    }
    throw new AgentToolError("business_not_found", `No business matches. Businesses: ${names()}`);
  }
  if (all.length === 1) return all[0];
  const def = all.find((b) => b.is_default);
  if (def !== undefined) return def;
  throw new AgentToolError(
    "business_ambiguous",
    `Several businesses exist and none is the default; pass "business" as one of: ${names()}`,
  );
}

async function resolveCustomer(
  ctx: AgentToolContext,
  business: Business,
  name: string | undefined,
): Promise<Customer> {
  if (name === undefined || name.trim() === "") return needsInput("which customer (name or code)");
  const customers = await listCustomers(ctx.repos, business.id);
  const raw = name.trim().toLowerCase();
  const byCode = customers.filter((c) => (c.external_id ?? "").trim().toLowerCase() === raw);
  if (byCode.length === 1) return byCode[0];
  const q = normalizeText(name);
  const scored = customers
    .map((c) => {
      const scores = [matchScore(q, normalizeText(c.name))];
      if (c.company !== null) scores.push(matchScore(q, normalizeText(c.company)));
      const best = Math.max(...scores.map((s) => s ?? 0));
      return { customer: c, score: best };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  const strong = scored.filter((s) => s.score >= 0.75);
  if (strong.length > 0 && (strong.length === 1 || strong[0].score > strong[1].score)) {
    return strong[0].customer;
  }
  if (strong.length > 1) {
    throw new AgentToolError(
      "customer_ambiguous",
      `Several customers match; ask which one: ${customerNames(strong.map((s) => s.customer))}`,
    );
  }
  const hint =
    scored.length > 0 ? ` Did you mean: ${customerNames(scored.map((s) => s.customer))}?` : "";
  throw new AgentToolError("customer_not_found", `No customer matches that name.${hint}`);
}

async function resolveInvoice(
  ctx: AgentToolContext,
  business: Business,
  args: Args,
): Promise<InvoiceDetail> {
  const id = get<number>(args, "invoice_id");
  const number = get<string>(args, "invoice");
  if (id === undefined && (number === undefined || number.trim() === "")) {
    return needsInput("which invoice (number, or invoice_id for a draft)");
  }
  let invoiceId = id;
  if (invoiceId === undefined) {
    const wanted = (number as string).trim().toLowerCase();
    const found = (await listInvoices(ctx.repos, { business_id: business.id })).find(
      (inv) => (inv.number ?? "").toLowerCase() === wanted,
    );
    if (found === undefined) {
      throw new AgentToolError("invoice_not_found", "No invoice has that number.");
    }
    invoiceId = found.id;
  }
  const detail = await getInvoiceDetail(ctx.repos, invoiceId);
  if (detail === null || detail.business_id !== business.id) {
    throw new AgentToolError("invoice_not_found", "No such invoice in this business.");
  }
  return detail;
}

const invoiceLabel = (inv: { number: string | null; id: number }): string =>
  inv.number === null ? `Draft #${inv.id}` : clean(inv.number);

// ---------------------------------------------------------------------------
// Line parsing (hours x rate)
// ---------------------------------------------------------------------------

interface RawLine {
  description?: string;
  hours?: number | string;
  quantity?: number | string;
  rate?: number | string;
  taxable?: boolean;
}

const LINE_SCHEMA = (): Schema =>
  obj(
    {
      description: text(""),
      hours: { type: "number" },
      quantity: { type: "number" },
      rate: { type: "number", description: "Default: customer rate." },
      taxable: { type: "boolean", description: "Default true." },
    },
    [],
  );

function buildLines(raw: RawLine[], customer: Customer): BusinessActionLine[] {
  return raw.map((line, index) => {
    const n = index + 1;
    const description = (line.description ?? "").trim();
    if (description === "") return needsInput(`description for line ${n}`);
    if (line.hours !== undefined && line.quantity !== undefined) {
      bad(`line ${n}: give hours or quantity, not both`);
    }
    const hourly = line.hours !== undefined;
    const given = hourly ? line.hours : line.quantity;
    if (given === undefined) return needsInput(`hours or quantity for line ${n}`);
    const quantity_milli = toMilli(given, `line ${n} ${hourly ? "hours" : "quantity"}`);
    let rateCents: number;
    if (line.rate !== undefined) rateCents = toCents(line.rate, `line ${n} rate`);
    else if (customer.default_rate_cents !== null) rateCents = customer.default_rate_cents;
    else return needsInput(`hourly rate for ${clean(customer.name)}`);
    return {
      kind: hourly ? "hourly" : "item",
      description,
      quantity_milli,
      unit_price_cents: rateCents,
      ...(line.taxable !== undefined ? { taxable: line.taxable } : {}),
    } satisfies BusinessActionLine;
  });
}

function lineSummaryRows(lines: BusinessActionLine[]): { label: string; value: string }[] {
  return lines.map((l, i) =>
    row(
      `Line ${i + 1}: ${clean(l.description)} (${milliText(l.quantity_milli)} ${
        l.kind === "hourly" ? "h" : "x"
      } ${money(l.unit_price_cents).display})`,
      `${money(lineAmountCents(l.quantity_milli, l.unit_price_cents)).display}${
        l.taxable === false ? " (not taxable)" : ""
      }`,
    ),
  );
}

const linesTotal = (lines: BusinessActionLine[]): number =>
  lines.reduce((sum, l) => sum + lineAmountCents(l.quantity_milli, l.unit_price_cents), 0);

/** Customer-scope numbering with a customer that has no code leaves `{CUST}` empty. */
function codeWarnings(business: Business, customer: Customer): string[] {
  if (business.seq_scope === "customer" && (customer.external_id ?? "").trim() === "") {
    return [
      `${clean(customer.name)} has no customer code, so {CUST} in the invoice number would be empty`,
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Tool builders
// ---------------------------------------------------------------------------

/** An empty description means "self-explanatory": it is left out of the spec to save prompt space. */
function stripEmptyDescriptions(schema: Schema): Schema {
  const { description, properties, items, ...rest } = schema;
  const out: Schema = { ...rest };
  if (description !== undefined && description !== "") out.description = description;
  if (properties !== undefined) {
    out.properties = Object.fromEntries(
      Object.entries(properties).map(([key, value]) => [key, stripEmptyDescriptions(value)]),
    );
  }
  if (items !== undefined) out.items = stripEmptyDescriptions(items);
  return out;
}

const BUSINESS_ARG = (): Schema => text("");

type Handler = (args: Args, ctx: AgentToolContext, business: Business) => Promise<ToolResult>;

function businessTool(
  name: string,
  description: string,
  properties: Record<string, Schema>,
  handler: Handler,
): AgentTool {
  return defineTool(
    name,
    description,
    stripEmptyDescriptions(obj({ business: BUSINESS_ARG(), ...properties })),
    async (args, ctx) => {
      try {
        const business = await resolveBusiness(ctx, get<string>(args, "business"));
        return await handler(args, ctx, business);
      } catch (error) {
        if (error instanceof ValidationError) {
          throw new AgentToolError("invalid", clean(error.message));
        }
        throw error;
      }
    },
  );
}

const INVOICE_REF = (): Record<string, Schema> => ({
  invoice: text(""),
  invoice_id: int("For drafts.", { minimum: 1 }),
});

function invoiceRow(inv: InvoiceWithBalance): Record<string, unknown> {
  return {
    id: inv.id,
    number: inv.number === null ? null : clean(inv.number),
    kind: inv.kind,
    customer: clean(inv.customer_name),
    status: inv.display_status,
    issue_date: inv.issue_date,
    due_date: inv.due_date,
    total: money(inv.total_cents),
    balance: money(inv.balance_cents),
  };
}

function rowsResult(
  rows: Record<string, unknown>[],
  key: string,
  extra: Record<string, unknown>,
  query: Record<string, unknown>,
): ToolResult {
  const { kept, truncated } = fitRows(rows, (k) => ({ ...extra, [key]: k }));
  return success({ ...extra, [key]: kept }, makeProvenance([], [], query), { truncated });
}

function readTools(): AgentTool[] {
  const listCustomersTool = businessTool(
    "list_customers",
    "Lists customers with code, default rate and payment terms.",
    { include_archived: bool("", false) },
    async (args, ctx, business) => {
      const customers = await listCustomers(ctx.repos, business.id, {
        includeArchived: get<boolean>(args, "include_archived") ?? false,
      });
      const rows = customers.map((c) => ({
        id: c.id,
        name: clean(c.name),
        company: c.company === null ? null : clean(c.company),
        code: c.external_id === null ? null : clean(c.external_id),
        default_rate: c.default_rate_cents === null ? null : money(c.default_rate_cents),
        payment_terms_days: c.payment_terms_days,
        archived: c.archived,
      }));
      return rowsResult(
        rows,
        "customers",
        { business: clean(business.name) },
        { tool: "list_customers" },
      );
    },
  );

  const findCustomer = businessTool(
    "find_customer",
    "Finds customers by name, company or code.",
    { query: text("", { minLength: 1 }) },
    async (args, ctx, business) => {
      const query = get<string>(args, "query") as string;
      const q = normalizeText(query);
      const customers = await listCustomers(ctx.repos, business.id);
      const matches = customers
        .map((c) => {
          const codeHit = (c.external_id ?? "").toLowerCase() === query.trim().toLowerCase();
          const scores = [matchScore(q, normalizeText(c.name))];
          if (c.company !== null) scores.push(matchScore(q, normalizeText(c.company)));
          const score = codeHit ? 1 : Math.max(...scores.map((s) => s ?? 0));
          return { c, score };
        })
        .filter((m) => m.score > 0)
        .sort((a, b) => b.score - a.score || a.c.id - b.c.id)
        .slice(0, 5)
        .map(({ c, score }) => ({
          id: c.id,
          name: clean(c.name),
          company: c.company === null ? null : clean(c.company),
          code: c.external_id === null ? null : clean(c.external_id),
          default_rate: c.default_rate_cents === null ? null : money(c.default_rate_cents),
          score,
        }));
      return success(
        { business: clean(business.name), matches },
        makeProvenance([], [], { tool: "find_customer" }),
      );
    },
  );

  const listInvoicesTool = businessTool(
    "list_invoices",
    "Lists invoices and credit notes, newest first; filter by status, customer, dates.",
    {
      status: text("", { enum: INVOICE_STATUSES }),
      customer: text(""),
      from: text("Issued from.", { format: "date" }),
      to: text("Issued to.", { format: "date" }),
    },
    async (args, ctx, business) => {
      const status = get<InvoiceDisplayStatus>(args, "status");
      const customerName = get<string>(args, "customer");
      const customer =
        customerName === undefined ? null : await resolveCustomer(ctx, business, customerName);
      const from = get<string>(args, "from");
      const to = get<string>(args, "to");
      if (from !== undefined) parseDate(from, '"from"');
      if (to !== undefined) parseDate(to, '"to"');
      const invoices = await listInvoices(ctx.repos, {
        business_id: business.id,
        ...(customer === null ? {} : { customer_id: customer.id }),
        ...(status === undefined ? {} : { statuses: [status] }),
      });
      const inRange = invoices.filter(
        (inv) =>
          (from === undefined && to === undefined) ||
          (inv.issue_date !== null &&
            (from === undefined || inv.issue_date >= from) &&
            (to === undefined || inv.issue_date <= to)),
      );
      return rowsResult(
        inRange.map(invoiceRow),
        "invoices",
        { business: clean(business.name) },
        {
          tool: "list_invoices",
          status,
          from,
          to,
        },
      );
    },
  );

  const getInvoiceTool = businessTool(
    "get_invoice",
    "Returns one invoice with lines and payments.",
    INVOICE_REF(),
    async (args, ctx, business) => {
      const inv = await resolveInvoice(ctx, business, args);
      const lineRows = inv.lines.map((l) => ({
        description: clean(l.description),
        quantity: milliText(l.quantity_milli),
        unit_price: money(l.unit_price_cents),
        amount: money(l.amount_cents),
      }));
      const paymentRows = inv.payments.map((p) => ({
        paid_date: p.paid_date,
        amount: money(p.amount_cents),
        note: p.note === null ? null : clean(p.note),
      }));
      const build = (lines: unknown[], payments: unknown[]): Record<string, unknown> => ({
        business: clean(business.name),
        invoice: {
          ...invoiceRow(inv),
          period_start: inv.period_start,
          period_end: inv.period_end,
          subtotal: money(inv.subtotal_cents),
          tax: money(inv.tax_cents),
          paid: money(inv.paid_cents),
          credited: money(inv.credited_cents),
          notes: inv.notes === null ? null : clean(inv.notes),
          lines,
          payments,
        },
      });
      const keptLines = fitRows(lineRows, (kept) => build(kept, []));
      const keptPayments = fitRows(paymentRows, (kept) => build(keptLines.kept, kept));
      return success(
        build(keptLines.kept, keptPayments.kept),
        makeProvenance([], [], { tool: "get_invoice", invoice_id: inv.id }),
        { truncated: keptLines.truncated || keptPayments.truncated },
      );
    },
  );

  const receivablesOverview = businessTool(
    "receivables_overview",
    "Outstanding and overdue receivables per customer.",
    {},
    async (_args, ctx, business) => {
      const [balances, summary] = await Promise.all([
        customerBalances(ctx.repos, business.id, ctx.today),
        receivablesSummary(ctx.repos, business.id, ctx.today),
      ]);
      const rows = balances
        .filter((b) => b.open_cents > 0)
        .map((b) => ({
          customer: clean(b.customer_name),
          outstanding: money(b.open_cents),
          overdue: money(b.overdue_cents),
          oldest_open_issue_date: b.oldest_open_issue_date,
        }));
      return rowsResult(
        rows,
        "customers",
        {
          business: clean(business.name),
          as_of: ctx.today,
          total_outstanding: money(summary.open_cents),
          total_overdue: money(summary.overdue_cents),
          open_invoices: summary.open_count,
          overdue_invoices: summary.overdue_count,
        },
        { tool: "receivables_overview", as_of: ctx.today },
      );
    },
  );

  const listUnbilledTime = businessTool(
    "list_unbilled_time",
    "Unbilled time per customer: entries, hours, amount (null if no rate).",
    { customer: text("") },
    async (args, ctx, business) => {
      const customerName = get<string>(args, "customer");
      const customer =
        customerName === undefined ? null : await resolveCustomer(ctx, business, customerName);
      const summaries = (await summarizeUnbilledTime(ctx.repos, business.id)).filter(
        (s) => customer === null || s.customer_id === customer.id,
      );
      const rows = summaries.map((s) => ({
        customer: clean(s.customer_name),
        entries: s.entries,
        hours: milliText(s.hours_milli),
        amount: s.amount_cents === null ? null : money(s.amount_cents),
      }));
      return rowsResult(
        rows,
        "customers",
        { business: clean(business.name) },
        {
          tool: "list_unbilled_time",
        },
      );
    },
  );

  const listEstimatesTool = businessTool(
    "list_estimates",
    "Lists estimates by status and customer.",
    {
      status: text("", { enum: ESTIMATE_STATUSES }),
      customer: text(""),
    },
    async (args, ctx, business) => {
      const status = get<EstimateDisplayStatus>(args, "status");
      const customerName = get<string>(args, "customer");
      const customer =
        customerName === undefined ? null : await resolveCustomer(ctx, business, customerName);
      const estimates = await listEstimates(
        ctx.repos,
        {
          business_id: business.id,
          ...(customer === null ? {} : { customer_id: customer.id }),
          ...(status === undefined ? {} : { statuses: [status] }),
        },
        ctx.today,
      );
      const rows = estimates.map((e) => ({
        id: e.id,
        number: e.number === null ? null : clean(e.number),
        customer: clean(e.customer_name),
        status: e.display_status,
        issue_date: e.issue_date,
        valid_until: e.valid_until,
        total: money(e.total_cents),
        converted_invoice_id: e.converted_invoice_id,
      }));
      return rowsResult(
        rows,
        "estimates",
        { business: clean(business.name) },
        {
          tool: "list_estimates",
        },
      );
    },
  );

  const businessRevenue = businessTool(
    "business_revenue",
    "Invoiced and paid totals per customer for a date range (default: year to date).",
    {
      from: text("", { format: "date" }),
      to: text("", { format: "date" }),
    },
    async (args, ctx, business) => {
      const range = resolveDateRange(
        { from: get<string>(args, "from"), to: get<string>(args, "to") },
        ctx.today,
      );
      const invoices = (await listInvoices(ctx.repos, { business_id: business.id })).filter(
        (inv) => inv.kind === "invoice" && inv.status === "sent",
      );
      const byCustomer = new Map<number, { name: string; invoiced: number; paid: number }>();
      const entry = (inv: InvoiceWithBalance) => {
        const existing = byCustomer.get(inv.customer_id);
        if (existing !== undefined) return existing;
        const created = { name: inv.customer_name, invoiced: 0, paid: 0 };
        byCustomer.set(inv.customer_id, created);
        return created;
      };
      for (const inv of invoices) {
        if (inv.issue_date !== null && inv.issue_date >= range.from && inv.issue_date <= range.to) {
          entry(inv).invoiced += inv.total_cents;
        }
        if (inv.paid_cents > 0) {
          for (const p of await ctx.repos.invoices.listPayments(inv.id)) {
            if (p.paid_date >= range.from && p.paid_date <= range.to)
              entry(inv).paid += p.amount_cents;
          }
        }
      }
      const entries = [...byCustomer.values()].sort((a, b) => a.name.localeCompare(b.name));
      const rows = entries.map((e) => ({
        customer: clean(e.name),
        invoiced: money(e.invoiced),
        paid: money(e.paid),
      }));
      return rowsResult(
        rows,
        "customers",
        {
          business: clean(business.name),
          from: range.from,
          to: range.to,
          total_invoiced: money(entries.reduce((s, e) => s + e.invoiced, 0)),
          total_paid: money(entries.reduce((s, e) => s + e.paid, 0)),
        },
        { tool: "business_revenue", ...range },
      );
    },
  );

  return [
    listCustomersTool,
    findCustomer,
    listInvoicesTool,
    getInvoiceTool,
    receivablesOverview,
    listUnbilledTime,
    listEstimatesTool,
    businessRevenue,
  ];
}

// ---------------------------------------------------------------------------
// Prepare tools
// ---------------------------------------------------------------------------

function prepareTool(
  kind: BusinessActionKind,
  description: string,
  properties: Record<string, Schema>,
  handler: Handler,
): AgentTool {
  return businessTool(
    `${BUSINESS_TOOL_PREFIX}${kind}`,
    `${description} Does not write until the user confirms.`,
    properties,
    handler,
  );
}

const CUSTOMER_FIELDS = (): Record<string, Schema> => ({
  company: text(""),
  billing_emails: text(""),
  address: text(""),
  default_rate: { type: "number" },
  payment_terms_days: int("", { minimum: 0, maximum: 365 }),
  customer_code: text(""),
});

async function activeIssued(inv: InvoiceDetail, what: string): Promise<void> {
  if (inv.kind !== "invoice" || inv.status !== "sent") {
    throw new AgentToolError("invalid_state", `only issued invoices can be ${what}`);
  }
}

function prepareTools(): AgentTool[] {
  const tools: AgentTool[] = [];

  tools.push(
    prepareTool(
      "create_customer",
      "Prepares a new customer.",
      { name: text(""), phone: text(""), ...CUSTOMER_FIELDS() },
      async (args, ctx, business) => {
        const name = (get<string>(args, "name") ?? "").trim();
        if (name === "") return needsInput("customer name");
        const company = get<string>(args, "company");
        const emails = get<string>(args, "billing_emails");
        const address = get<string>(args, "address");
        const phone = get<string>(args, "phone");
        const rateArg = get<number | string>(args, "default_rate");
        const rate = rateArg === undefined ? null : toCents(rateArg, "default_rate");
        const terms = get<number>(args, "payment_terms_days") ?? null;
        const code = get<string>(args, "customer_code")?.trim() || null;
        await validateCustomerInput(ctx.repos, business.id, {
          name,
          company,
          billing_emails: emails,
          address,
          phone,
          default_rate_cents: rate,
          payment_terms_days: terms,
          external_id: code,
        });
        const missing = [
          company === undefined ? "company" : null,
          emails === undefined ? "billing emails" : null,
          address === undefined ? "address" : null,
          phone === undefined ? "phone" : null,
          rate === null ? "default rate" : null,
          terms === null ? "payment terms" : null,
          code === null ? "customer code" : null,
        ].filter((m): m is string => m !== null);
        const warnings = missing.length > 0 ? [`not provided: ${missing.join(", ")}`] : [];
        if (phone !== undefined) {
          warnings.push("phone is not saved by this action; add it later on the customer");
        }
        const lines = [row("Name", clean(name))];
        if (company !== undefined) lines.push(row("Company", clean(company)));
        if (emails !== undefined) lines.push(row("Billing emails", clean(emails)));
        if (address !== undefined) lines.push(row("Address", clean(address)));
        if (phone !== undefined) lines.push(row("Phone", clean(phone)));
        if (rate !== null) lines.push(row("Default rate", money(rate).display));
        if (terms !== null) lines.push(row("Payment terms", `${terms} days`));
        if (code !== null) lines.push(row("Customer code", clean(code)));
        return prepared(
          {
            kind: "create_customer",
            businessId: business.id,
            name,
            company: company ?? null,
            billing_emails: emails ?? null,
            address: address ?? null,
            default_rate_cents: rate,
            payment_terms_days: terms,
            external_id: code,
          },
          summaryOf(`Create customer ${clean(name)}`, lines, warnings),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "update_customer",
      "Prepares changes to a customer.",
      {
        customer: text(""),
        name: text(""),
        ...CUSTOMER_FIELDS(),
      },
      async (args, ctx, business) => {
        const customer = await resolveCustomer(ctx, business, get<string>(args, "customer"));
        const patch: Extract<BusinessAction, { kind: "update_customer" }>["patch"] = {};
        const lines = [row("Customer", clean(customer.name))];
        const name = get<string>(args, "name")?.trim();
        if (name !== undefined && name !== customer.name) {
          patch.name = name;
          lines.push(row("New name", clean(name)));
        }
        for (const [key, label, field] of [
          ["company", "Company", "company"],
          ["billing_emails", "Billing emails", "billing_emails"],
          ["address", "Address", "address"],
        ] as const) {
          const value = get<string>(args, key);
          if (value !== undefined) {
            patch[field] = value;
            lines.push(row(label, clean(value)));
          }
        }
        const rateArg = get<number | string>(args, "default_rate");
        if (rateArg !== undefined) {
          patch.default_rate_cents = toCents(rateArg, "default_rate");
          lines.push(row("Default rate", money(patch.default_rate_cents).display));
        }
        const terms = get<number>(args, "payment_terms_days");
        if (terms !== undefined) {
          patch.payment_terms_days = terms;
          lines.push(row("Payment terms", `${terms} days`));
        }
        const code = get<string>(args, "customer_code")?.trim();
        if (code !== undefined && code !== (customer.external_id ?? "")) {
          patch.external_id = code;
          lines.push(row("Customer code", clean(code)));
        }
        if (Object.keys(patch).length === 0) return needsInput("what to change on the customer");
        await validateCustomerInput(
          ctx.repos,
          business.id,
          {
            name: patch.name ?? customer.name,
            company: customer.company,
            billing_emails: customer.billing_emails,
            address: customer.address,
            ...(patch.default_rate_cents === undefined
              ? {}
              : { default_rate_cents: patch.default_rate_cents }),
            ...(patch.payment_terms_days === undefined
              ? {}
              : { payment_terms_days: patch.payment_terms_days }),
            ...(patch.external_id === undefined ? {} : { external_id: patch.external_id }),
          },
          customer.id,
        );
        return prepared(
          { kind: "update_customer", businessId: business.id, customerId: customer.id, patch },
          summaryOf(`Update customer ${clean(customer.name)}`, lines),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "create_invoice",
      "Prepares a draft invoice from lines or unbilled time; can issue it.",
      {
        customer: text(""),
        period_start: text("", { format: "date" }),
        period_end: text("", { format: "date" }),
        lines: list("", LINE_SCHEMA()),
        from_unbilled_time: bool("", false),
        notes: text(""),
        issue: bool("", false),
      },
      async (args, ctx, business) => {
        const customer = await resolveCustomer(ctx, business, get<string>(args, "customer"));
        const startArg = get<string>(args, "period_start");
        const endArg = get<string>(args, "period_end");
        if (startArg === undefined || endArg === undefined) {
          return needsInput("billing period (start and end dates, YYYY-MM-DD)");
        }
        const start = parseDate(startArg, "period_start");
        const end = parseDate(endArg, "period_end");
        if (start > end) bad("period_start must not be after period_end");
        const rawLines = (get<RawLine[]>(args, "lines") ?? []).slice(0, MAX_LINES);
        const fromTime = get<boolean>(args, "from_unbilled_time") ?? false;
        if (rawLines.length === 0 && !fromTime) {
          return needsInput("what to bill: lines (description, hours, rate) or unbilled time");
        }
        const lines = buildLines(rawLines, customer);
        const rows = lineSummaryRows(lines);
        let total = linesTotal(lines);
        if (fromTime) {
          const entries = (
            await ctx.repos.timeLog.listUnbilledForCustomer(customer.id, end)
          ).filter((e) => e.work_date >= start);
          if (entries.length === 0 && lines.length === 0) {
            throw new AgentToolError(
              "no_unbilled_time",
              `${clean(customer.name)} has no unbilled time in that period.`,
            );
          }
          let hours = 0;
          let amount = 0;
          for (const e of entries) {
            const rate = e.rate_cents ?? customer.default_rate_cents;
            if (rate === null) return needsInput(`hourly rate for ${clean(customer.name)}`);
            hours += e.hours_milli;
            amount += lineAmountCents(e.hours_milli, rate);
          }
          rows.push(
            row(
              `Unbilled time: ${entries.length} entries, ${milliText(hours)} h`,
              money(amount).display,
            ),
          );
          total += amount;
        }
        const issue = get<boolean>(args, "issue") ?? false;
        const warnings = issue ? codeWarnings(business, customer) : [];
        const head = [
          row("Customer", clean(customer.name)),
          row("Period", `${start} to ${end}`),
          ...rows,
          row("Total (before tax)", money(total).display),
        ];
        if (issue) {
          head.push(
            row("Issue now as", clean(nextNumberPreview(business, ctx.today, "invoice", customer))),
          );
        }
        const notes = get<string>(args, "notes");
        if (notes !== undefined) head.push(row("Notes", clean(notes)));
        return prepared(
          {
            kind: "create_invoice",
            businessId: business.id,
            customerId: customer.id,
            period_start: start,
            period_end: end,
            lines,
            fromUnbilledTime: fromTime,
            notes: notes ?? null,
            issue,
          },
          summaryOf(`Create invoice for ${clean(customer.name)}`, head, warnings),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "update_invoice_draft",
      "Prepares edits to a draft invoice's lines, notes or period.",
      {
        ...INVOICE_REF(),
        lines: list("Replaces all lines.", LINE_SCHEMA()),
        notes: text(""),
        period_start: text("", { format: "date" }),
        period_end: text("", { format: "date" }),
      },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        if (inv.status !== "draft") {
          throw new AgentToolError("invalid_state", "only draft invoices can be edited here");
        }
        const customer = await getCustomer(ctx.repos, inv.customer_id);
        if (customer === null) throw new AgentToolError("customer_not_found", "customer is gone");
        const rawLines = get<RawLine[]>(args, "lines");
        if (rawLines !== undefined && rawLines.length === 0) {
          return needsInput(
            "a draft needs at least one line; to change only notes or the period, omit lines",
          );
        }
        const notes = get<string>(args, "notes");
        const ps = get<string>(args, "period_start");
        const pe = get<string>(args, "period_end");
        if (rawLines === undefined && notes === undefined && ps === undefined && pe === undefined) {
          return needsInput("what to change on the draft (lines, notes or period)");
        }
        const start = ps === undefined ? undefined : parseDate(ps, "period_start");
        const end = pe === undefined ? undefined : parseDate(pe, "period_end");
        const lines =
          rawLines === undefined
            ? inv.lines.map((l): BusinessActionLine => ({
                kind: l.kind,
                description: l.description,
                quantity_milli: l.quantity_milli,
                unit_price_cents: l.unit_price_cents,
                service_date: l.service_date,
                taxable: l.taxable,
              }))
            : buildLines(rawLines.slice(0, MAX_LINES), customer);
        const rows = [row("Invoice", invoiceLabel(inv)), row("Customer", clean(inv.customer_name))];
        if (rawLines !== undefined) rows.push(...lineSummaryRows(lines));
        rows.push(row("Lines total (before tax)", money(linesTotal(lines)).display));
        if (start !== undefined) rows.push(row("Period start", start));
        if (end !== undefined) rows.push(row("Period end", end));
        if (notes !== undefined) rows.push(row("Notes", clean(notes)));
        return prepared(
          {
            kind: "update_invoice_draft",
            businessId: business.id,
            invoiceId: inv.id,
            lines,
            notes: notes ?? undefined,
            period_start: start,
            period_end: end,
          },
          summaryOf(`Edit draft ${invoiceLabel(inv)}`, rows),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "issue_invoice",
      "Prepares issuing a draft invoice (assigns its number).",
      { ...INVOICE_REF(), number: text("") },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        if (inv.status !== "draft") {
          throw new AgentToolError("invalid_state", "invoice is already issued");
        }
        if (inv.lines.length === 0) {
          throw new AgentToolError("invalid_state", "an invoice needs at least one line");
        }
        if (inv.total_cents <= 0) {
          throw new AgentToolError("invalid_state", "invoice total must be greater than zero");
        }
        const customer = await getCustomer(ctx.repos, inv.customer_id);
        if (customer === null) throw new AgentToolError("customer_not_found", "customer is gone");
        const override = get<string>(args, "number")?.trim() || null;
        if (
          override !== null &&
          (await ctx.repos.invoices.numberExists(business.id, override, inv.id))
        ) {
          throw new AgentToolError(
            "invalid_state",
            `invoice number ${clean(override)} is already used`,
          );
        }
        const number = override ?? nextNumberPreview(business, ctx.today, "invoice", customer);
        return prepared(
          {
            kind: "issue_invoice",
            businessId: business.id,
            invoiceId: inv.id,
            numberOverride: override,
          },
          summaryOf(
            `Issue invoice for ${clean(inv.customer_name)}`,
            [
              row("Invoice", invoiceLabel(inv)),
              row("Number", clean(number)),
              row("Total", money(inv.total_cents).display),
            ],
            override === null ? codeWarnings(business, customer) : [],
          ),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "mark_invoice_sent",
      "Prepares marking an issued invoice as sent.",
      INVOICE_REF(),
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        if (inv.status !== "sent") {
          throw new AgentToolError("invalid_state", "only issued invoices can be marked sent");
        }
        return prepared(
          { kind: "mark_invoice_sent", businessId: business.id, invoiceId: inv.id },
          summaryOf(
            `Mark ${invoiceLabel(inv)} as sent`,
            [row("Invoice", invoiceLabel(inv)), row("Total", money(inv.total_cents).display)],
            inv.sent_at === null ? [] : ["already marked as sent"],
          ),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "record_invoice_payment",
      "Prepares a payment on an issued invoice.",
      {
        ...INVOICE_REF(),
        amount: { type: "number", description: "Default: open balance." },
        paid_date: text("Default today.", { format: "date" }),
        note: text(""),
      },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        await activeIssued(inv, "paid");
        if (inv.balance_cents <= 0) {
          throw new AgentToolError("invalid_state", "invoice has no open balance");
        }
        const amountArg = get<number | string>(args, "amount");
        const cents = amountArg === undefined ? inv.balance_cents : toCents(amountArg, "amount");
        if (cents <= 0) bad("amount must be greater than zero");
        if (cents > inv.balance_cents) {
          throw new AgentToolError(
            "amount_exceeds_balance",
            `amount exceeds the open balance of ${money(inv.balance_cents).display}`,
          );
        }
        const paidArg = get<string>(args, "paid_date");
        const paidDate = paidArg === undefined ? ctx.today : parseDate(paidArg, "paid_date");
        const note = get<string>(args, "note");
        const rows = [
          row("Invoice", invoiceLabel(inv)),
          row("Customer", clean(inv.customer_name)),
          row("Amount", money(cents).display),
          row("Paid on", paidDate),
          row("Open balance before", money(inv.balance_cents).display),
        ];
        if (note !== undefined) rows.push(row("Note", clean(note)));
        return prepared(
          {
            kind: "record_invoice_payment",
            businessId: business.id,
            invoiceId: inv.id,
            amount_cents: cents,
            paid_date: paidDate,
            note: note ?? null,
          },
          summaryOf(`Record payment on ${invoiceLabel(inv)}`, rows),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "void_invoice",
      "Prepares voiding an issued invoice.",
      { ...INVOICE_REF(), reason: text("") },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        if (inv.status === "void")
          throw new AgentToolError("invalid_state", "invoice is already void");
        if (inv.status !== "sent") {
          throw new AgentToolError(
            "invalid_state",
            "only issued invoices can be voided; delete the draft instead",
          );
        }
        const reason = (get<string>(args, "reason") ?? "").trim();
        if (reason === "") return needsInput("reason for voiding the invoice");
        if (inv.payments.length > 0) {
          throw new AgentToolError(
            "invalid_state",
            "invoice has linked payments: delete its payments first",
          );
        }
        return prepared(
          { kind: "void_invoice", businessId: business.id, invoiceId: inv.id, reason },
          summaryOf(`Void ${invoiceLabel(inv)}`, [
            row("Invoice", invoiceLabel(inv)),
            row("Total", money(inv.total_cents).display),
            row("Reason", clean(reason)),
          ]),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "delete_invoice",
      "Prepares deleting a draft or void invoice without payments.",
      INVOICE_REF(),
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        const verdict = canDeleteInvoice(inv, await hasRecurringSource(ctx.repos, inv.id));
        if (!verdict.ok) throw new AgentToolError("cannot_delete", verdict.reason);
        return prepared(
          { kind: "delete_invoice", businessId: business.id, invoiceId: inv.id },
          summaryOf(
            `Delete ${invoiceLabel(inv)}`,
            [
              row("Invoice", invoiceLabel(inv)),
              row("Customer", clean(inv.customer_name)),
              row("Total", money(inv.total_cents).display),
            ],
            ["deleting cannot be undone"],
          ),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "create_credit_note",
      "Prepares a credit note on an issued invoice.",
      {
        ...INVOICE_REF(),
        amount: { type: "number" },
        lines: list(
          "Credit lines (alternative to amount).",
          obj({
            description: text(""),
            amount: { type: "number" },
          }),
        ),
        reason: text(""),
      },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        await activeIssued(inv, "credited");
        const reason = get<string>(args, "reason")?.trim() || null;
        const rawLines = get<{ description?: string; amount?: number | string }[]>(args, "lines");
        const amountArg = get<number | string>(args, "amount");
        let lines: BusinessActionLine[];
        if (rawLines !== undefined && rawLines.length > 0) {
          lines = rawLines.slice(0, MAX_LINES).map((l, i) => {
            if (l.amount === undefined) return needsInput(`amount for credit line ${i + 1}`);
            return {
              kind: "item",
              description: (l.description ?? "").trim() || reason || "Credit note",
              quantity_milli: 1000,
              unit_price_cents: toCents(l.amount, `line ${i + 1} amount`),
            } satisfies BusinessActionLine;
          });
        } else if (amountArg !== undefined) {
          lines = [
            {
              kind: "item",
              description: reason ?? "Credit note",
              quantity_milli: 1000,
              unit_price_cents: toCents(amountArg, "amount"),
            },
          ];
        } else {
          return needsInput("credit amount");
        }
        const amount = lines.reduce((s, l) => s + l.unit_price_cents, 0);
        if (amount <= 0) bad("credit amount must be greater than zero");
        if (amount > inv.balance_cents) {
          throw new AgentToolError(
            "amount_exceeds_balance",
            `credit exceeds the invoice balance of ${money(inv.balance_cents).display}`,
          );
        }
        return prepared(
          { kind: "create_credit_note", businessId: business.id, invoiceId: inv.id, lines, reason },
          summaryOf(`Credit note for ${invoiceLabel(inv)}`, [
            row("Invoice", invoiceLabel(inv)),
            row("Credit amount", money(amount).display),
            row("Reason", clean(reason ?? "Credit note")),
            row("Balance after", money(inv.balance_cents - amount).display),
          ]),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "donate_invoice",
      "Prepares donating an issued invoice balance to a nonprofit; can link out-of-pocket transactions.",
      {
        ...INVOICE_REF(),
        amount: { type: "number", description: "Default: open balance." },
        giver: text("", { enum: ["personal", "business"] }),
        giving_business: text(""),
        description: text(""),
        expense_transaction_ids: list("", int("", { minimum: 1 })),
      },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        await activeIssued(inv, "donated");
        if (inv.balance_cents <= 0) {
          throw new AgentToolError("invalid_state", "invoice has no open balance to donate");
        }
        const giver = get<"personal" | "business">(args, "giver");
        if (giver === undefined) {
          return needsInput("who gives the donation: the owner personally, or a business");
        }
        const amountArg = get<number | string>(args, "amount");
        const cents = amountArg === undefined ? inv.balance_cents : toCents(amountArg, "amount");
        if (cents <= 0) bad("amount must be greater than zero");
        if (cents > inv.balance_cents) {
          throw new AgentToolError(
            "amount_exceeds_balance",
            `amount exceeds the open balance of ${money(inv.balance_cents).display}`,
          );
        }
        const giverBusiness =
          giver === "business"
            ? await resolveBusiness(ctx, get<string>(args, "giving_business") ?? business.name)
            : null;
        const description = get<string>(args, "description")?.trim() || null;

        const ids = [...new Set(get<number[]>(args, "expense_transaction_ids") ?? [])];
        const expenseRows: { label: string; value: string }[] = [];
        for (const txId of ids) {
          const tx = await ctx.repos.ledger.getTransaction(txId);
          if (tx === null) bad(`transaction ${txId} does not exist`);
          const t = tx as NonNullable<typeof tx>;
          const payee = t.payee_id === null ? null : await ctx.repos.payees.get(t.payee_id);
          const total = t.splits.reduce((s, x) => s + Math.max(0, x.amount_cents), 0);
          const who = clean(payee?.name ?? t.memo ?? "transaction");
          expenseRows.push(row("Out-of-pocket", `${t.date} ${who} ${money(total).display}`));
        }

        const rows = [
          row("Invoice", invoiceLabel(inv)),
          row("Nonprofit", clean(inv.customer_name)),
          row("Donated", money(cents).display),
          row(
            "Given by",
            giverBusiness === null ? "Me personally" : `Business: ${clean(giverBusiness.name)}`,
          ),
          row("Balance after", money(inv.balance_cents - cents).display),
          ...expenseRows,
        ];
        if (description !== null) rows.push(row("Line text", clean(description)));
        return prepared(
          {
            kind: "donate_invoice",
            businessId: business.id,
            invoiceId: inv.id,
            amount_cents: cents,
            giver,
            giverBusinessId: giverBusiness?.id ?? null,
            description,
            expenseTransactionIds: ids,
          },
          summaryOf(`Donate ${invoiceLabel(inv)}`, rows, [
            "The value of donated time is recorded, not deducted; nothing posts to your ledger.",
          ]),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "write_off_invoice",
      "Prepares writing off an issued invoice's open balance.",
      { ...INVOICE_REF(), reason: text("") },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        await activeIssued(inv, "written off");
        if (inv.balance_cents <= 0) {
          throw new AgentToolError("invalid_state", "invoice has no open balance to write off");
        }
        const reason = get<string>(args, "reason")?.trim() || WRITE_OFF_REASON;
        return prepared(
          { kind: "write_off_invoice", businessId: business.id, invoiceId: inv.id, reason },
          summaryOf(`Write off ${invoiceLabel(inv)}`, [
            row("Invoice", invoiceLabel(inv)),
            row("Written off", money(inv.balance_cents).display),
            row("Reason", clean(reason)),
          ]),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "create_estimate",
      "Prepares a draft estimate.",
      {
        customer: text(""),
        lines: list("", LINE_SCHEMA()),
        valid_until: text("", { format: "date" }),
        notes: text(""),
      },
      async (args, ctx, business) => {
        const customer = await resolveCustomer(ctx, business, get<string>(args, "customer"));
        const rawLines = (get<RawLine[]>(args, "lines") ?? []).slice(0, MAX_LINES);
        if (rawLines.length === 0) return needsInput("estimate lines (description, hours, rate)");
        const lines = buildLines(rawLines, customer);
        const validArg = get<string>(args, "valid_until");
        const validUntil = validArg === undefined ? null : parseDate(validArg, "valid_until");
        const notes = get<string>(args, "notes");
        const rows = [
          row("Customer", clean(customer.name)),
          ...lineSummaryRows(lines),
          row("Total (before tax)", money(linesTotal(lines)).display),
        ];
        if (validUntil !== null) rows.push(row("Valid until", validUntil));
        if (notes !== undefined) rows.push(row("Notes", clean(notes)));
        return prepared(
          {
            kind: "create_estimate",
            businessId: business.id,
            customerId: customer.id,
            lines,
            valid_until: validUntil,
            notes: notes ?? null,
          },
          summaryOf(`Create estimate for ${clean(customer.name)}`, rows),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "convert_estimate",
      "Prepares converting a sent estimate to a draft invoice.",
      {
        estimate: text(""),
        estimate_id: int("", { minimum: 1 }),
      },
      async (args, ctx, business) => {
        const number = get<string>(args, "estimate")?.trim().toLowerCase();
        const id = get<number>(args, "estimate_id");
        if (number === undefined && id === undefined) return needsInput("which estimate (number)");
        const all = await listEstimates(ctx.repos, { business_id: business.id }, ctx.today);
        const est = all.find((e) =>
          id !== undefined ? e.id === id : (e.number ?? "").toLowerCase() === number,
        );
        if (est === undefined) throw new AgentToolError("estimate_not_found", "No such estimate.");
        if (est.converted_invoice_id !== null) {
          throw new AgentToolError("invalid_state", "estimate is already converted to an invoice");
        }
        if (est.status === "draft") {
          throw new AgentToolError("invalid_state", "send the estimate first");
        }
        if (est.status === "declined") {
          throw new AgentToolError("invalid_state", "a declined estimate cannot be converted");
        }
        return prepared(
          { kind: "convert_estimate", businessId: business.id, estimateId: est.id },
          summaryOf(
            `Convert estimate ${est.number === null ? `#${est.id}` : clean(est.number)} to an invoice`,
            [
              row("Customer", clean(est.customer_name)),
              row("Total", money(est.total_cents).display),
            ],
          ),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "log_time",
      "Prepares a time entry.",
      {
        customer: text(""),
        work_date: text("Default today.", { format: "date" }),
        hours: { type: "number" },
        description: text(""),
        rate: { type: "number", description: "Default: customer rate." },
      },
      async (args, ctx, business) => {
        const customer = await resolveCustomer(ctx, business, get<string>(args, "customer"));
        const hoursArg = get<number | string>(args, "hours");
        if (hoursArg === undefined) return needsInput("hours worked");
        const description = (get<string>(args, "description") ?? "").trim();
        if (description === "") return needsInput("description of the work");
        const hours = toMilli(hoursArg, "hours");
        const dateArg = get<string>(args, "work_date");
        const workDate = dateArg === undefined ? ctx.today : parseDate(dateArg, "work_date");
        const rateArg = get<number | string>(args, "rate");
        const rate = rateArg === undefined ? null : toCents(rateArg, "rate");
        const effective = rate ?? customer.default_rate_cents;
        const rows = [
          row("Customer", clean(customer.name)),
          row("Date", workDate),
          row("Hours", milliText(hours)),
          row("Description", clean(description)),
        ];
        const warnings: string[] = [];
        if (effective === null) {
          warnings.push(`no rate set for ${clean(customer.name)}; it is needed before billing`);
        } else {
          rows.push(row("Value", money(lineAmountCents(hours, effective)).display));
        }
        return prepared(
          {
            kind: "log_time",
            businessId: business.id,
            customerId: customer.id,
            work_date: workDate,
            hours_milli: hours,
            description,
            rate_cents: rate,
          },
          summaryOf(`Log ${milliText(hours)} h for ${clean(customer.name)}`, rows, warnings),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "bill_unbilled_time",
      "Prepares a draft invoice from unbilled time.",
      {
        customer: text(""),
        from: text("Entries from.", { format: "date" }),
        to: text("Bill through.", { format: "date" }),
      },
      async (args, ctx, business) => {
        const customer = await resolveCustomer(ctx, business, get<string>(args, "customer"));
        const fromArg = get<string>(args, "from");
        const toArg = get<string>(args, "to");
        const from = fromArg === undefined ? null : parseDate(fromArg, "from");
        const to = toArg === undefined ? null : parseDate(toArg, "to");
        const entries = await ctx.repos.timeLog.listUnbilledForCustomer(
          customer.id,
          to ?? undefined,
        );
        if (entries.length === 0) {
          throw new AgentToolError(
            "no_unbilled_time",
            `${clean(customer.name)} has no unbilled time.`,
          );
        }
        for (const e of entries) {
          if ((e.rate_cents ?? customer.default_rate_cents) === null) {
            return needsInput(`hourly rate for ${clean(customer.name)}`);
          }
        }
        const shown = from === null ? entries : entries.filter((e) => e.work_date >= from);
        const earlier = entries.length - shown.length;
        let hours = 0;
        let amount = 0;
        for (const e of shown) {
          hours += e.hours_milli;
          amount += lineAmountCents(
            e.hours_milli,
            (e.rate_cents ?? customer.default_rate_cents) as number,
          );
        }
        const warnings =
          earlier > 0
            ? [
                `${earlier} earlier unbilled entries will also be billed (core bills everything through ${to ?? ctx.today})`,
              ]
            : [];
        return prepared(
          {
            kind: "bill_unbilled_time",
            businessId: business.id,
            customerId: customer.id,
            from,
            to,
          },
          summaryOf(
            `Bill unbilled time for ${clean(customer.name)}`,
            [
              row("Customer", clean(customer.name)),
              row("Entries", String(shown.length)),
              row("Hours", milliText(hours)),
              row("Amount (before tax)", money(amount).display),
            ],
            warnings,
          ),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "create_recurring_schedule",
      "Prepares a recurring schedule copying an invoice.",
      {
        ...INVOICE_REF(),
        frequency: text("", { enum: FREQUENCIES }),
        next_run_date: text("", { format: "date" }),
      },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        const frequency = get<RecurringFrequency>(args, "frequency");
        if (frequency === undefined) return needsInput("how often (weekly, biweekly or monthly)");
        const nextArg = get<string>(args, "next_run_date");
        if (nextArg === undefined) return needsInput("first run date (YYYY-MM-DD)");
        const next = parseDate(nextArg, "next_run_date");
        if (inv.kind !== "invoice") {
          throw new AgentToolError("invalid_state", "a credit note cannot be scheduled");
        }
        if (inv.status === "void") {
          throw new AgentToolError("invalid_state", "a void invoice cannot be scheduled");
        }
        if (await ctx.repos.recurringSchedules.getActiveForSource(inv.id)) {
          throw new AgentToolError(
            "invalid_state",
            "this invoice already has an active recurring schedule",
          );
        }
        return prepared(
          {
            kind: "create_recurring_schedule",
            businessId: business.id,
            sourceInvoiceId: inv.id,
            frequency,
            next_run_date: next,
          },
          summaryOf(`Repeat ${invoiceLabel(inv)} ${frequency}`, [
            row("Source invoice", invoiceLabel(inv)),
            row("Customer", clean(inv.customer_name)),
            row("Frequency", frequency),
            row("First run", next),
            row("Amount each time", money(inv.total_cents).display),
          ]),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "delete_recurring_schedule",
      "Prepares deleting a recurring schedule.",
      { schedule_id: int("", { minimum: 1 }), ...INVOICE_REF() },
      async (args, ctx, business) => {
        let scheduleId = get<number>(args, "schedule_id");
        if (scheduleId === undefined) {
          if (
            get<string>(args, "invoice") === undefined &&
            get<number>(args, "invoice_id") === undefined
          ) {
            return needsInput("which recurring schedule (schedule id or source invoice)");
          }
          const inv = await resolveInvoice(ctx, business, args);
          const found = await ctx.repos.recurringSchedules.getForSource(inv.id);
          if (found === null) {
            throw new AgentToolError(
              "schedule_not_found",
              "That invoice has no recurring schedule.",
            );
          }
          scheduleId = found.id;
        }
        const schedule = await ctx.repos.recurringSchedules.get(scheduleId);
        if (schedule === null || schedule.business_id !== business.id) {
          throw new AgentToolError("schedule_not_found", "No such recurring schedule.");
        }
        const source = await getInvoiceDetail(ctx.repos, schedule.source_invoice_id);
        return prepared(
          { kind: "delete_recurring_schedule", businessId: business.id, scheduleId: schedule.id },
          summaryOf(
            "Delete recurring schedule",
            [
              row(
                "Source invoice",
                source === null ? `#${schedule.source_invoice_id}` : invoiceLabel(source),
              ),
              row("Frequency", schedule.frequency),
              row("Next run", schedule.next_run_date),
            ],
            ["generated drafts are kept"],
          ),
        );
      },
    ),
  );

  tools.push(
    prepareTool(
      "log_reminder",
      "Prepares logging a payment reminder for an invoice.",
      { ...INVOICE_REF(), note: text("") },
      async (args, ctx, business) => {
        const inv = await resolveInvoice(ctx, business, args);
        if (!isOpenInvoice(inv)) {
          throw new AgentToolError("invalid_state", "only open invoices can be reminded");
        }
        const note = get<string>(args, "note")?.trim() || null;
        const rows = [
          row("Invoice", invoiceLabel(inv)),
          row("Customer", clean(inv.customer_name)),
          row("Open balance", money(inv.balance_cents).display),
          row("Reminded on", ctx.today),
        ];
        if (note !== null) rows.push(row("Note", clean(note)));
        return prepared(
          { kind: "log_reminder", businessId: business.id, invoiceId: inv.id, note },
          summaryOf(`Log reminder for ${invoiceLabel(inv)}`, rows),
        );
      },
    ),
  );

  return tools;
}

/**
 * The business read tools (8) followed by the `prepare_<kind>` tools (18). Built per call so
 * no tool exists at module scope (import-cycle safe).
 */
export function createBusinessToolCatalog(): AgentTool[] {
  return [...readTools(), ...prepareTools()];
}
