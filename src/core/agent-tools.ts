/**
 * Agent tool catalog: typed, read-only tools over the ledger. No SQL here (it all lives
 * in `repositories/agent-queries.ts`); money is integer cents rendered through
 * `formatMoney`; results carry provenance and are capped to keep prompts small.
 * Model-supplied argument keys are never echoed: results are built only from
 * validated, known fields.
 */
import type {
  AgentTool,
  AgentToolContext,
  DatePreset,
  DateRangeArg,
  Money,
  Provenance,
  SplitAccountType,
  SplitDetailRow,
  SplitFilter,
  SplitGroupBy,
  ToolResult,
} from "./agent-tool-types";
import type { JsonSchema } from "./llm-types";
import { naturalBalance } from "./ledger";
import { describeChangeItem, stageChangeSet } from "./change-sets";
import { ProposalValidationError, type NewChangeItem, type SplitGuard } from "./change-set-types";
import type { Transaction } from "./entities";
import { createBusinessToolCatalog } from "./agent-business-tools";

// ---------------------------------------------------------------------------
// Errors, constants, small pure helpers
// ---------------------------------------------------------------------------

/** A tool-level failure with a stable machine code. */
export class AgentToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentToolError";
  }
}

const DATA_CAP_CHARS = 8000;
const PROVENANCE_CAP = 200;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DEFAULT_SQL_ROWS = 200;
const MAX_SQL_ROWS = 500;
const MAX_SCAN_ROWS = 50_000;
const SCAN_PAGE = 1000;
const TEXT_MAX_CHARS = 200;
const EPOCH_START = "1970-01-01";

const ACCOUNT_TYPES: SplitAccountType[] = ["ASSET", "LIABILITY", "INCOME", "EXPENSE", "EQUITY"];
const PRESETS: DatePreset[] = [
  "tax_year",
  "last_year",
  "this_year",
  "ytd",
  "last_month",
  "this_month",
];
const GROUPS: SplitGroupBy[] = ["account", "payee", "month", "tax_line", "none"];
const ANOMALY_KINDS = ["duplicate", "outlier", "new_payee"] as const;
type AnomalyKind = (typeof ANOMALY_KINDS)[number];

/**
 * Strip control characters, collapse whitespace and truncate to 200 chars. Applied to
 * every payee name, memo and account path that reaches a tool result.
 */
export function sanitizeUntrustedText(text: string): string {
  return text
    .replace(/\p{Cc}/gu, (ch) => (/\s/u.test(ch) ? " " : ""))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, TEXT_MAX_CHARS);
}

/** Render integer cents as `{cents, display, currency}` using integer math only. */
export function formatMoney(cents: number): Money {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError("formatMoney requires a safe integer number of cents");
  }
  const normalized = cents === 0 ? 0 : cents;
  const abs = Math.abs(normalized);
  const fraction = abs % 100;
  const whole = (abs - fraction) / 100;
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const display = `${normalized < 0 ? "-" : ""}$${grouped}.${String(fraction).padStart(2, "0")}`;
  return { cents: normalized, display, currency: "USD" };
}

const pad2 = (n: number): string => String(n).padStart(2, "0");
const isoDate = (y: number, m: number, d: number): string =>
  `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

function parseIso(value: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return { y, m, d };
}

function epochDay(value: string): number {
  const p = parseIso(value);
  if (p === null) throw new AgentToolError("bad_date", "Invalid date.");
  return Math.round(Date.UTC(p.y, p.m - 1, p.d) / 86_400_000);
}

/** The same calendar day one year earlier (Feb 29 clamps to Feb 28). */
function minusTwelveMonths(value: string): string {
  const p = parseIso(value);
  if (p === null) throw new AgentToolError("bad_date", "Invalid date.");
  return isoDate(p.y - 1, p.m, Math.min(p.d, daysInMonth(p.y - 1, p.m)));
}

function monthRange(y: number, m: number): { from: string; to: string } {
  return { from: isoDate(y, m, 1), to: isoDate(y, m, daysInMonth(y, m)) };
}

/**
 * Resolve a date-range argument to inclusive `YYYY-MM-DD` bounds. Explicit `from`/`to` win;
 * then `year`, then `preset`; a missing argument means `ytd`. A lone `from` runs to `today`;
 * a lone `to` starts at 1970-01-01. Invalid input throws an `AgentToolError("bad_date")`.
 */
export function resolveDateRange(
  arg: DateRangeArg | undefined,
  today: string,
): { from: string; to: string } {
  const now = parseIso(today);
  if (now === null) throw new AgentToolError("bad_date", "Today's date is not a valid date.");
  const a = arg ?? {};
  for (const [name, value] of [
    ["from", a.from],
    ["to", a.to],
  ] as const) {
    if (value !== undefined && (typeof value !== "string" || parseIso(value) === null)) {
      throw new AgentToolError("bad_date", `"${name}" must be a valid YYYY-MM-DD date.`);
    }
  }
  if (a.year !== undefined && (!Number.isInteger(a.year) || a.year < 1900 || a.year > 2999)) {
    throw new AgentToolError("bad_date", '"year" must be an integer between 1900 and 2999.');
  }
  if (a.preset !== undefined && !PRESETS.includes(a.preset)) {
    throw new AgentToolError("bad_date", '"preset" is not a supported date preset.');
  }

  const ytd = { from: isoDate(now.y, 1, 1), to: today };
  let base: { from: string; to: string } | null = null;
  if (a.year !== undefined) {
    base = { from: isoDate(a.year, 1, 1), to: isoDate(a.year, 12, 31) };
  } else if (a.preset !== undefined) {
    switch (a.preset) {
      case "tax_year":
      case "last_year":
        base = { from: isoDate(now.y - 1, 1, 1), to: isoDate(now.y - 1, 12, 31) };
        break;
      case "this_year":
      case "ytd":
        base = ytd;
        break;
      case "last_month":
        base = now.m === 1 ? monthRange(now.y - 1, 12) : monthRange(now.y, now.m - 1);
        break;
      case "this_month":
        base = { from: isoDate(now.y, now.m, 1), to: today };
        break;
    }
  } else if (a.from === undefined && a.to === undefined) {
    base = ytd;
  }
  const from = a.from ?? base?.from ?? EPOCH_START;
  const to = a.to ?? base?.to ?? today;
  if (from > to) throw new AgentToolError("bad_date", '"from" must not be after "to".');
  return { from, to };
}

// ---------------------------------------------------------------------------
// Runtime argument validation (subset of JSON Schema)
// ---------------------------------------------------------------------------

export interface Schema {
  type: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  default?: unknown;
  format?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  items?: Schema;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
}

export type Args = Record<string, unknown>;

const isRecord = (value: unknown): value is Args =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function bad(message: string): never {
  throw new AgentToolError("bad_args", message);
}

/**
 * Validate `value` against `schema`. Unknown object keys are dropped (never echoed) and
 * `null` is treated as absent. Messages name only schema-declared properties.
 */
function check(schema: Schema, value: unknown, label: string): unknown {
  switch (schema.type) {
    case "object": {
      if (!isRecord(value)) bad(`${label} must be an object`);
      const out: Args = {};
      for (const name of schema.required ?? []) {
        if (value[name] === undefined || value[name] === null) {
          bad(`"${name}" is required${label === "arguments" ? "" : ` in ${label}`}`);
        }
      }
      for (const [name, child] of Object.entries(schema.properties ?? {})) {
        const present = value[name];
        if (present === undefined || present === null) continue;
        out[name] = check(child, present, label === "arguments" ? `"${name}"` : `${label}.${name}`);
      }
      return out;
    }
    case "string": {
      if (typeof value !== "string") bad(`${label} must be a string`);
      if (schema.enum !== undefined && !schema.enum.includes(value)) {
        bad(`${label} must be one of: ${schema.enum.join(", ")}`);
      }
      if (value.length < (schema.minLength ?? 0)) bad(`${label} must not be empty`);
      if (value.length > (schema.maxLength ?? 10_000)) bad(`${label} is too long`);
      return value;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isSafeInteger(value))
        bad(`${label} must be an integer`);
      if (schema.minimum !== undefined && value < schema.minimum) {
        bad(`${label} must be at least ${schema.minimum}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        bad(`${label} must be at most ${schema.maximum}`);
      }
      return value;
    }
    case "number": {
      // A decimal as a finite number or a plain decimal string ("7.5"); handlers parse it with
      // integer-safe helpers, never as a float.
      const ok =
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()));
      if (!ok) bad(`${label} must be a number`);
      return value;
    }
    case "boolean": {
      if (typeof value !== "boolean") bad(`${label} must be a boolean`);
      return value;
    }
    case "array": {
      if (!Array.isArray(value)) bad(`${label} must be an array`);
      if (value.length > (schema.maxItems ?? 100)) bad(`${label} has too many items`);
      const items = schema.items;
      if (items === undefined) return value;
      return value.map((item, index) => check(items, item, `${label}[${index}]`));
    }
  }
}

function validateArgs(schema: Schema, args: unknown): Args {
  const input = args === undefined || args === null ? {} : args;
  if (!isRecord(input)) bad("arguments must be an object");
  return check(schema, input, "arguments") as Args;
}

export const obj = (
  properties: Record<string, Schema>,
  required: string[] = [],
  description?: string,
): Schema => ({
  type: "object",
  ...(description === undefined ? {} : { description }),
  properties,
  required,
  additionalProperties: false,
});
export const text = (description: string, extra: Partial<Schema> = {}): Schema => ({
  type: "string",
  description,
  maxLength: 2000,
  ...extra,
});
export const int = (description: string, extra: Partial<Schema> = {}): Schema => ({
  type: "integer",
  description,
  ...extra,
});
export const bool = (description: string, defaultValue: boolean): Schema => ({
  type: "boolean",
  description,
  default: defaultValue,
});
export const list = (description: string, items: Schema): Schema => ({
  type: "array",
  description,
  items,
});

const DATE_RANGE_SCHEMA: Schema = obj(
  {
    from: text("Inclusive start date, YYYY-MM-DD.", { format: "date" }),
    to: text("Inclusive end date, YYYY-MM-DD.", { format: "date" }),
    preset: text("Named range; explicit from/to win over it.", { enum: PRESETS }),
    year: int("A calendar year, e.g. 2025.", { minimum: 1900, maximum: 2999 }),
  },
  [],
  "Date range. Defaults to ytd (Jan 1 to today) when empty.",
);

const FILTER_PROPERTIES: Record<string, Schema> = {
  account_ids: list(
    "Only these accounts (ids from list_accounts or resolve_account).",
    int("Account id."),
  ),
  include_subaccounts: bool("Include descendants of account_ids.", true),
  account_types: list("Only these account types.", text("Account type.", { enum: ACCOUNT_TYPES })),
  payee_ids: list(
    "Only these payees (ids from resolve_payee). Without account filters this matches income/expense splits only; for funding-account legs (checking, cards) set account_types or account_ids.",
    int("Payee id."),
  ),
  tax_line_codes: list(
    "Only accounts on these tax lines (codes from list_tax_lines). For tax-return or deduction questions prefer tax_line_summary.",
    text("Tax line code."),
  ),
  text: text(
    "Case-insensitive substring of payee name or memo. Without account filters this matches income/expense splits only, so a memo on a funding leg's own split no longer matches; set account_types or account_ids to include funding legs.",
    { minLength: 1 },
  ),
};

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

export const fail = (code: string, message: string): ToolResult => ({
  ok: false,
  error: { code, message },
});

function sortedUnique(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((x, y) => x - y);
}

/** Keep every `must` id, fill the rest of PROVENANCE_CAP with `extra`, report if any id was left out. */
function capMerge(must: number[], extra: number[]): { ids: number[]; truncated: boolean } {
  const required = sortedUnique(must);
  const mustSet = new Set(required);
  const fill = sortedUnique(extra).filter((id) => !mustSet.has(id));
  const room = Math.max(0, PROVENANCE_CAP - required.length);
  return {
    ids: sortedUnique([...required, ...fill.slice(0, room)]),
    truncated: required.length > PROVENANCE_CAP || fill.length > room,
  };
}

export function makeProvenance(
  transactionIds: Iterable<number>,
  splitIds: Iterable<number>,
  query: Record<string, unknown>,
  forceTruncated = false,
): Provenance {
  const tx = sortedUnique(transactionIds);
  const sp = sortedUnique(splitIds);
  return {
    transactionIds: tx.slice(0, PROVENANCE_CAP),
    splitIds: sp.slice(0, PROVENANCE_CAP),
    provenanceTruncated: forceTruncated || tx.length > PROVENANCE_CAP || sp.length > PROVENANCE_CAP,
    query,
  };
}

export function success(
  data: Record<string, unknown>,
  provenance: Provenance,
  options: { truncated?: boolean; nextCursor?: string | null } = {},
): ToolResult {
  return {
    ok: true,
    data,
    truncated: options.truncated ?? false,
    nextCursor: options.nextCursor ?? null,
    provenance,
  };
}

/** Keep the longest prefix of `rows` whose serialized data fits the 8000-character cap. */
export function fitRows<T>(
  rows: T[],
  build: (kept: T[]) => Record<string, unknown>,
): { kept: T[]; truncated: boolean } {
  const size = (kept: T[]): number => JSON.stringify(build(kept)).length;
  if (size(rows) <= DATA_CAP_CHARS) return { kept: rows, truncated: false };
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(rows.slice(0, mid)) <= DATA_CAP_CHARS) lo = mid;
    else hi = mid - 1;
  }
  return { kept: rows.slice(0, lo), truncated: true };
}

const encodeCursor = (offset: number): string => btoa(String(offset));

function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  try {
    const decoded = atob(cursor);
    if (/^\d{1,9}$/.test(decoded)) return Number(decoded);
  } catch {
    // fall through to the bad_args error
  }
  return bad('"cursor" is not a valid cursor');
}

const natural = (type: SplitAccountType, raw: number): number => naturalBalance(type, raw);

function percentChange(a: number, b: number): string | null {
  if (a === 0) return null;
  const numerator = BigInt(b - a) * BigInt(1000);
  const denominator = BigInt(Math.abs(a));
  const negative = numerator < BigInt(0);
  const magnitude = negative ? -numerator : numerator;
  const tenths = (BigInt(2) * magnitude + denominator) / (BigInt(2) * denominator);
  const whole = tenths / BigInt(10);
  const frac = tenths % BigInt(10);
  return `${negative && tenths !== BigInt(0) ? "-" : ""}${whole}.${frac}`;
}

// ---------------------------------------------------------------------------
// Fuzzy matching (resolve_payee / resolve_account)
// ---------------------------------------------------------------------------

export const normalizeText = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function trigrams(value: string): Set<string> {
  const padded = `  ${value} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i += 1) out.add(padded.slice(i, i + 3));
  return out;
}

function jaccard(a: string, b: string): number {
  const left = trigrams(a);
  const right = trigrams(b);
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  const union = left.size + right.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** exact 1 > prefix 0.9 > substring 0.75 > trigram Jaccard (>= 0.3) scaled to <= 0.7; else null. */
export function matchScore(query: string, candidate: string): number | null {
  if (query === "" || candidate === "") return null;
  if (candidate === query) return 1;
  if (candidate.startsWith(query)) return 0.9;
  if (candidate.includes(query)) return 0.75;
  const similarity = jaccard(query, candidate);
  return similarity >= 0.3 ? Math.round(similarity * 0.7 * 1000) / 1000 : null;
}

function rankCandidates<T extends { id: number; score: number; name: string }>(items: T[]): T[] {
  return items
    .sort((x, y) => y.score - x.score || x.name.length - y.name.length || x.id - y.id)
    .slice(0, 5);
}

// ---------------------------------------------------------------------------
// Filters and natural-sign aggregation
// ---------------------------------------------------------------------------

export const get = <T>(args: Args, key: string): T | undefined => args[key] as T | undefined;

const rangeOf = (args: Args, key: string, ctx: AgentToolContext): { from: string; to: string } =>
  resolveDateRange(get<DateRangeArg>(args, key), ctx.today);

async function parseFilter(
  args: Args,
  ctx: AgentToolContext,
  range: { from: string; to: string } | null,
): Promise<{ filter: SplitFilter; query: Record<string, unknown> }> {
  const filter: SplitFilter = {};
  const query: Record<string, unknown> = {};
  if (range !== null) {
    filter.from = range.from;
    filter.to = range.to;
    query.date_range = range;
  }
  const accountIds = get<number[]>(args, "account_ids");
  if (accountIds !== undefined && accountIds.length > 0) {
    const tree = await ctx.repos.agentQueries.accountTree();
    const byId = new Map(tree.map((node) => [node.id, node]));
    query.account_paths = accountIds.map((id, index) => {
      const node = byId.get(id);
      if (node === undefined) bad(`"account_ids[${index}]" does not match an account`);
      return sanitizeUntrustedText(node.path);
    });
    filter.accountIds = accountIds;
    filter.includeSubaccounts = get<boolean>(args, "include_subaccounts") ?? true;
    query.include_subaccounts = filter.includeSubaccounts;
  }
  const types = get<SplitAccountType[]>(args, "account_types");
  if (types !== undefined && types.length > 0) {
    filter.accountTypes = types;
    query.account_types = types;
  }
  const payeeIds = get<number[]>(args, "payee_ids");
  if (payeeIds !== undefined && payeeIds.length > 0) {
    filter.payeeIds = payeeIds;
    query.payee_ids = payeeIds;
  }
  const codes = get<string[]>(args, "tax_line_codes");
  if (codes !== undefined && codes.length > 0) {
    filter.taxLineIds = await taxLineIdsFor(codes, ctx);
    query.tax_line_codes = codes.map(sanitizeUntrustedText);
  }
  const needle = get<string>(args, "text");
  if (needle !== undefined) {
    const clean = sanitizeUntrustedText(needle);
    if (clean.length > 0) {
      filter.textQuery = clean;
      query.text = clean;
    }
  }
  if (
    (filter.payeeIds !== undefined || filter.textQuery !== undefined) &&
    filter.accountIds === undefined &&
    filter.accountTypes === undefined
  ) {
    filter.accountTypes = ["INCOME", "EXPENSE"];
    query.account_types = filter.accountTypes;
  }
  return { filter, query };
}

async function taxLineIdsFor(codes: string[], ctx: AgentToolContext): Promise<number[]> {
  const lines = await ctx.repos.taxLines.list({ includeArchived: true });
  const byCode = new Map(lines.map((line) => [line.code, line.id]));
  return codes.map((code, index) => {
    const id = byCode.get(code);
    if (id === undefined) bad(`"tax_line_codes[${index}]" is not a known tax line code`);
    return id;
  });
}

interface NaturalRow {
  key: string;
  label: string;
  total: number;
  count: number;
  transactionIds: number[];
  splitIds: number[];
  idsCapped: boolean;
}

/**
 * Aggregate with per-split natural sign: one repo call per account type, each converted
 * before summing, so mixed-type groups never add raw debit-positive amounts.
 */
async function aggregateNatural(
  ctx: AgentToolContext,
  filter: SplitFilter,
  groupBy: SplitGroupBy,
): Promise<NaturalRow[]> {
  return mergeParts(await aggregateParts(ctx, filter, groupBy));
}

type AggregatePart = {
  type: SplitAccountType;
  rows: Awaited<ReturnType<AgentToolContext["repos"]["agentQueries"]["aggregateSplits"]>>;
};

/** One repo call per account type (ACCOUNT_TYPES order), before any natural-sign merging. */
async function aggregateParts(
  ctx: AgentToolContext,
  filter: SplitFilter,
  groupBy: SplitGroupBy,
): Promise<AggregatePart[]> {
  const types =
    filter.accountTypes !== undefined && filter.accountTypes.length > 0
      ? ACCOUNT_TYPES.filter((type) => filter.accountTypes?.includes(type))
      : ACCOUNT_TYPES;
  return Promise.all(
    types.map(async (type) => ({
      type,
      rows: await ctx.repos.agentQueries.aggregateSplits(
        { ...filter, accountTypes: [type] },
        groupBy,
        PROVENANCE_CAP + 1,
      ),
    })),
  );
}

function mergeParts(parts: AggregatePart[]): NaturalRow[] {
  const merged = new Map<string, NaturalRow>();
  for (const { type, rows } of parts) {
    for (const row of rows) {
      const existing = merged.get(row.key);
      const capped = row.count > row.splitIds.length;
      if (existing === undefined) {
        merged.set(row.key, {
          key: row.key,
          label: row.label,
          total: natural(type, row.totalCents),
          count: row.count,
          transactionIds: row.transactionIds,
          splitIds: row.splitIds,
          idsCapped: capped,
        });
      } else {
        existing.total += natural(type, row.totalCents);
        existing.count += row.count;
        existing.transactionIds = sortedUnique([...existing.transactionIds, ...row.transactionIds]);
        existing.splitIds = sortedUnique([...existing.splitIds, ...row.splitIds]);
        existing.idsCapped = existing.idsCapped || capped;
      }
    }
  }
  return [...merged.values()];
}

/** Natural-sign total and split count per account type that has matching splits. */
function typeTotals(parts: AggregatePart[]): Array<{
  account_type: SplitAccountType;
  total: ReturnType<typeof money>;
  count: number;
}> {
  return parts.flatMap(({ type, rows }) => {
    const count = rows.reduce((sum, row) => sum + row.count, 0);
    if (count === 0) return [];
    const cents = rows.reduce((sum, row) => sum + natural(type, row.totalCents), 0);
    return [{ account_type: type, total: money(cents), count }];
  });
}

async function fetchAllSplits(
  ctx: AgentToolContext,
  filter: SplitFilter,
): Promise<SplitDetailRow[]> {
  const all: SplitDetailRow[] = [];
  let offset = 0;
  for (;;) {
    const { rows, total } = await ctx.repos.agentQueries.listSplits(filter, SCAN_PAGE, offset);
    all.push(...rows);
    offset += rows.length;
    if (rows.length === 0 || offset >= total || all.length >= MAX_SCAN_ROWS) return all;
  }
}

export function defineTool(
  name: string,
  description: string,
  parameters: Schema,
  handler: (args: Args, ctx: AgentToolContext) => Promise<ToolResult>,
): AgentTool {
  return {
    spec: { name, description, parameters: parameters as unknown as JsonSchema },
    async run(args, ctx) {
      try {
        return await handler(validateArgs(parameters, args), ctx);
      } catch (error) {
        if (error instanceof AgentToolError) return fail(error.code, error.message);
        return fail("query_failed", "The ledger query failed.");
      }
    },
  };
}

export const money = (cents: number): Money => formatMoney(cents);

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const listAccounts = defineTool(
  "list_accounts",
  "Lists ledger accounts with their colon-joined path, type and tax line code. Use it to find account ids before filtering.",
  obj({
    type: text("Only accounts of this type (default: any).", { enum: ACCOUNT_TYPES }),
    path_prefix: text("Only accounts whose path starts with this text (default: all)."),
  }),
  async (args, ctx) => {
    const type = get<SplitAccountType>(args, "type");
    const prefix = get<string>(args, "path_prefix")?.toLowerCase();
    const [tree, taxLines] = await Promise.all([
      ctx.repos.agentQueries.accountTree(),
      ctx.repos.taxLines.list({ includeArchived: true }),
    ]);
    const codeById = new Map(taxLines.map((line) => [line.id, line.code]));
    const rows = tree
      .filter((node) => type === undefined || node.type === type)
      .filter((node) => prefix === undefined || node.path.toLowerCase().startsWith(prefix))
      .map((node) => ({
        id: node.id,
        path: sanitizeUntrustedText(node.path),
        type: node.type,
        placeholder: node.placeholder,
        archived: node.archived,
        tax_line_code: node.taxLineId === null ? null : (codeById.get(node.taxLineId) ?? null),
        effective_tax_line_code:
          node.effectiveTaxLineId === null ? null : (codeById.get(node.effectiveTaxLineId) ?? null),
      }));
    const build = (kept: typeof rows): Record<string, unknown> => ({
      sign: "natural",
      accounts: kept,
      total_count: rows.length,
    });
    const { kept, truncated } = fitRows(rows, build);
    const query: Record<string, unknown> = {};
    if (type !== undefined) query.type = type;
    if (prefix !== undefined)
      query.path_prefix = sanitizeUntrustedText(get<string>(args, "path_prefix") ?? "");
    return success(build(kept), makeProvenance([], [], query), { truncated });
  },
);

const resolvePayee = defineTool(
  "resolve_payee",
  'Finds up to 5 payees matching a name or description such as "my dentist". Scores exact, prefix, substring, then fuzzy matches.',
  obj({ text: text("Payee name or fragment.", { minLength: 1 }) }, ["text"]),
  async (args, ctx) => {
    const needle = normalizeText(sanitizeUntrustedText(get<string>(args, "text") ?? ""));
    if (needle === "") bad('"text" must contain letters or digits');
    const payees = await ctx.repos.agentQueries.payeeNames();
    const scored = payees.flatMap((payee) => {
      const score = matchScore(needle, normalizeText(payee.name));
      return score === null
        ? []
        : [{ id: payee.id, name: sanitizeUntrustedText(payee.name), score }];
    });
    return success(
      { sign: "natural", candidates: rankCandidates(scored) },
      makeProvenance([], [], { text: needle }),
    );
  },
);

const resolveAccount = defineTool(
  "resolve_account",
  "Finds up to 5 accounts matching a name or path fragment, optionally restricted to one type. Scores exact, prefix, substring, then fuzzy matches.",
  obj(
    {
      text: text("Account name or path fragment.", { minLength: 1 }),
      type: text("Only accounts of this type (default: any type).", { enum: ACCOUNT_TYPES }),
    },
    ["text"],
  ),
  async (args, ctx) => {
    const needle = normalizeText(sanitizeUntrustedText(get<string>(args, "text") ?? ""));
    if (needle === "") bad('"text" must contain letters or digits');
    const type = get<SplitAccountType>(args, "type");
    const tree = await ctx.repos.agentQueries.accountTree();
    const scored = tree
      .filter((node) => type === undefined || node.type === type)
      .flatMap((node) => {
        const scores = [
          matchScore(needle, normalizeText(node.name)),
          matchScore(needle, normalizeText(node.path)),
        ];
        const best = Math.max(...scores.map((s) => s ?? -1));
        const path = sanitizeUntrustedText(node.path);
        return best < 0 ? [] : [{ id: node.id, name: path, path, type: node.type, score: best }];
      });
    const candidates = rankCandidates(scored).map(({ id, path, type: kind, score }) => ({
      id,
      path,
      type: kind,
      score,
    }));
    const query: Record<string, unknown> = { text: needle };
    if (type !== undefined) query.type = type;
    return success({ sign: "natural", candidates }, makeProvenance([], [], query));
  },
);

const listTaxLines = defineTool(
  "list_tax_lines",
  "Lists the known tax lines (form, line, label, code). Use the code in tax_line_codes filters and tax_line_summary.",
  obj({}),
  async (_args, ctx) => {
    const lines = await ctx.repos.taxLines.list();
    const rows = lines.map((line) => ({
      id: line.id,
      code: line.code,
      form: line.form,
      line: line.line,
      label: line.label,
      kind: line.kind,
    }));
    const build = (kept: typeof rows): Record<string, unknown> => ({
      sign: "natural",
      tax_lines: kept,
    });
    const { kept, truncated } = fitRows(rows, build);
    return success(build(kept), makeProvenance([], [], {}), { truncated });
  },
);

const sumBy = defineTool(
  "sum_by",
  "Totals ledger splits grouped by account, payee, month, tax line or nothing, in natural sign (spending and income read positive), filtered by accounts, types, payees, tax lines or text; totals_by_type gives exact per-type totals to quote instead of adding rows.",
  obj(
    {
      group: text("How to group the totals.", { enum: GROUPS }),
      date_range: DATE_RANGE_SCHEMA,
      ...FILTER_PROPERTIES,
    },
    ["group", "date_range"],
  ),
  async (args, ctx) => {
    const group = get<SplitGroupBy>(args, "group") ?? "none";
    const range = rangeOf(args, "date_range", ctx);
    const { filter, query } = await parseFilter(args, ctx, range);
    query.group = group;
    const parts = await aggregateParts(ctx, filter, group);
    const totalsByType = typeTotals(parts);
    const aggregated = mergeParts(parts);
    aggregated.sort((x, y) =>
      group === "month"
        ? x.key.localeCompare(y.key)
        : Math.abs(y.total) - Math.abs(x.total) || x.label.localeCompare(y.label),
    );
    const grand = aggregated.reduce((sum, row) => sum + row.total, 0);
    const grandCount = aggregated.reduce((sum, row) => sum + row.count, 0);
    const rows = aggregated.map((row) => ({
      view: {
        key: row.key,
        label: sanitizeUntrustedText(row.label),
        total: money(row.total),
        count: row.count,
      },
      source: row,
    }));
    const build = (kept: typeof rows): Record<string, unknown> => ({
      sign: "natural",
      group,
      date_range: range,
      rows: kept.map((row) => row.view),
      total: money(grand),
      count: grandCount,
      totals_by_type: totalsByType,
    });
    const { kept, truncated } = fitRows(rows, build);
    const used = kept.map((row) => row.source);
    return success(
      build(kept),
      makeProvenance(
        used.flatMap((row) => row.transactionIds),
        used.flatMap((row) => row.splitIds),
        query,
        used.some((row) => row.idsCapped),
      ),
      { truncated },
    );
  },
);

const ZERO_ROW_TEXT_HINT =
  "No rows: text matches payee names and memos only. For a category such as Groceries, call resolve_account and pass account_ids.";

const listTransactions = defineTool(
  "list_transactions",
  "Lists individual ledger splits (newest first) matching the filters, with natural-sign amounts. Page with the cursor; totals_by_type gives exact totals over all matching rows to quote instead of adding rows.",
  obj({
    date_range: DATE_RANGE_SCHEMA,
    ...FILTER_PROPERTIES,
    limit: int("Rows per page (default 50, max 200).", {
      minimum: 1,
      maximum: MAX_LIMIT,
      default: DEFAULT_LIMIT,
    }),
    cursor: text("Opaque cursor from a previous result."),
  }),
  async (args, ctx) => {
    const range = rangeOf(args, "date_range", ctx);
    const { filter, query } = await parseFilter(args, ctx, range);
    const limit = get<number>(args, "limit") ?? DEFAULT_LIMIT;
    const offset = decodeCursor(get<string>(args, "cursor"));
    query.limit = limit;
    query.offset = offset;
    const [page, parts] = await Promise.all([
      ctx.repos.agentQueries.listSplits(filter, limit, offset),
      aggregateParts(ctx, filter, "none"),
    ]);
    const totalsByType = typeTotals(parts);
    const totalRows = parts.flatMap((part) => part.rows);
    const rows = page.rows.map((row) => ({
      split_id: row.splitId,
      transaction_id: row.transactionId,
      date: row.date,
      payee: row.payeeName === null ? null : sanitizeUntrustedText(row.payeeName),
      memo: row.memo === null ? null : sanitizeUntrustedText(row.memo),
      account: sanitizeUntrustedText(row.accountPath),
      account_type: row.accountType,
      amount: money(natural(row.accountType, row.amountCents)),
      reconcile_state: row.reconcileState,
    }));
    const build = (kept: typeof rows): Record<string, unknown> => ({
      sign: "natural",
      date_range: range,
      rows: kept,
      total_count: page.total,
      totals_by_type: totalsByType,
      ...(filter.textQuery !== undefined && page.total === 0 ? { hint: ZERO_ROW_TEXT_HINT } : {}),
    });
    const { kept, truncated } = fitRows(rows, build);
    const nextOffset = offset + kept.length;
    const pageTx = sortedUnique(kept.map((row) => row.transaction_id));
    const pageSplits = sortedUnique(kept.map((row) => row.split_id));
    const txIds = capMerge(
      pageTx,
      totalRows.flatMap((r) => r.transactionIds),
    );
    const splitIds = capMerge(
      pageSplits,
      totalRows.flatMap((r) => r.splitIds),
    );
    const idsCapped = totalRows.some((row) => row.count > row.splitIds.length);
    return success(
      build(kept),
      {
        transactionIds: txIds.ids,
        splitIds: splitIds.ids,
        provenanceTruncated: idsCapped || txIds.truncated || splitIds.truncated,
        query,
      },
      { truncated, nextCursor: nextOffset < page.total ? encodeCursor(nextOffset) : null },
    );
  },
);

const comparePeriods = defineTool(
  "compare_periods",
  "Compares the natural-sign total of the same filters over two date ranges. The difference is range_b minus range_a; percent_change is relative to range_a (null when it is zero).",
  obj({ range_a: DATE_RANGE_SCHEMA, range_b: DATE_RANGE_SCHEMA, ...FILTER_PROPERTIES }, [
    "range_a",
    "range_b",
  ]),
  async (args, ctx) => {
    const rangeA = rangeOf(args, "range_a", ctx);
    const rangeB = rangeOf(args, "range_b", ctx);
    const { filter, query } = await parseFilter(args, ctx, null);
    query.range_a = rangeA;
    query.range_b = rangeB;
    const [rowsA, rowsB] = await Promise.all([
      aggregateNatural(ctx, { ...filter, from: rangeA.from, to: rangeA.to }, "none"),
      aggregateNatural(ctx, { ...filter, from: rangeB.from, to: rangeB.to }, "none"),
    ]);
    const a = rowsA[0];
    const b = rowsB[0];
    const totalA = a?.total ?? 0;
    const totalB = b?.total ?? 0;
    const used = [...rowsA, ...rowsB];
    return success(
      {
        sign: "natural",
        range_a: { ...rangeA, total: money(totalA), count: a?.count ?? 0 },
        range_b: { ...rangeB, total: money(totalB), count: b?.count ?? 0 },
        difference: money(totalB - totalA),
        percent_change: percentChange(totalA, totalB),
      },
      makeProvenance(
        used.flatMap((row) => row.transactionIds),
        used.flatMap((row) => row.splitIds),
        query,
        used.some((row) => row.idsCapped),
      ),
    );
  },
);

const taxLineSummary = defineTool(
  "tax_line_summary",
  "Use for tax-return, deduction, Schedule A or tax-line questions (how much did I pay or can I deduct for a tax category): totals a calendar year by tax line, with codes from list_tax_lines. Also counts expense splits with no tax line (not included in totals).",
  obj(
    {
      year: int("Calendar year, e.g. 2025.", { minimum: 1900, maximum: 2999 }),
      tax_line_codes: list(
        "Only these tax line codes (default: every tax line).",
        text("Tax line code."),
      ),
    },
    ["year"],
  ),
  async (args, ctx) => {
    const year = get<number>(args, "year") ?? 0;
    const codes = get<string[]>(args, "tax_line_codes");
    const range = { from: isoDate(year, 1, 1), to: isoDate(year, 12, 31) };
    const [lines, tree] = await Promise.all([
      ctx.repos.taxLines.list({ includeArchived: true }),
      ctx.repos.agentQueries.accountTree(),
    ]);
    const requested =
      codes !== undefined && codes.length > 0 ? await taxLineIdsFor(codes, ctx) : null;
    const targetIds = requested ?? lines.map((line) => line.id);
    const [grouped, uncategorized] = await Promise.all([
      aggregateNatural(ctx, { ...range, taxLineIds: targetIds }, "tax_line"),
      aggregateNatural(ctx, { ...range, accountTypes: ["EXPENSE"] }, "tax_line"),
    ]);
    const byKey = new Map(grouped.map((row) => [row.key, row]));
    const rows = lines
      .filter((line) => targetIds.includes(line.id))
      .filter((line) => requested !== null || byKey.has(String(line.id)))
      .map((line) => {
        const row = byKey.get(String(line.id));
        return {
          view: {
            code: line.code,
            form: line.form,
            line: line.line,
            label: line.label,
            total: money(row?.total ?? 0),
            count: row?.count ?? 0,
            accounts: tree
              .filter((node) => node.effectiveTaxLineId === line.id && !node.placeholder)
              .map((node) => sanitizeUntrustedText(node.path)),
          },
          source: row,
        };
      });
    const uncategorizedCount = uncategorized.find((row) => row.key === "none")?.count ?? 0;
    const query: Record<string, unknown> = { year, date_range: range };
    if (codes !== undefined && codes.length > 0)
      query.tax_line_codes = codes.map(sanitizeUntrustedText);
    const build = (kept: typeof rows): Record<string, unknown> => ({
      sign: "natural",
      year,
      tax_lines: kept.map((row) => row.view),
      uncategorized_count: uncategorizedCount,
    });
    const { kept, truncated } = fitRows(rows, build);
    const used = kept.flatMap((row) => (row.source === undefined ? [] : [row.source]));
    return success(
      build(kept),
      makeProvenance(
        used.flatMap((row) => row.transactionIds),
        used.flatMap((row) => row.splitIds),
        query,
        used.some((row) => row.idsCapped),
      ),
      { truncated },
    );
  },
);

const getTransactionTool = defineTool(
  "get_transaction",
  "Returns every split of one transaction with natural-sign amounts, accounts and reconcile states.",
  obj({ id: int("Transaction id.", { minimum: 1 }) }, ["id"]),
  async (args, ctx) => {
    const id = get<number>(args, "id") ?? 0;
    const splits = await ctx.repos.agentQueries.transactionSplits(id);
    if (splits.length === 0) return fail("not_found", "No transaction has that id.");
    const first = splits[0];
    const rows = splits.map((split) => ({
      split_id: split.splitId,
      account: sanitizeUntrustedText(split.accountPath),
      account_type: split.accountType,
      amount: money(natural(split.accountType, split.amountCents)),
      memo: split.memo === null ? null : sanitizeUntrustedText(split.memo),
      reconcile_state: split.reconcileState,
    }));
    const build = (kept: typeof rows): Record<string, unknown> => ({
      sign: "natural",
      transaction: {
        id: first.transactionId,
        date: first.date,
        payee: first.payeeName === null ? null : sanitizeUntrustedText(first.payeeName),
      },
      splits: kept,
    });
    const { kept, truncated } = fitRows(rows, build);
    return success(
      build(kept),
      makeProvenance(
        [first.transactionId],
        kept.map((split) => split.split_id),
        { transaction_id: id },
      ),
      { truncated },
    );
  },
);

const accountBalance = defineTool(
  "account_balance",
  "Returns an account's natural-sign balance as of a date (default today), optionally counting only cleared and reconciled splits.",
  obj(
    {
      account_id: int("Account id."),
      as_of: text("Balance date, YYYY-MM-DD (default today).", { format: "date" }),
      cleared_only: bool("Count only cleared and reconciled splits.", false),
      include_subaccounts: bool("Include descendant accounts.", true),
    },
    ["account_id"],
  ),
  async (args, ctx) => {
    const accountId = get<number>(args, "account_id") ?? 0;
    const asOfArg = get<string>(args, "as_of");
    if (asOfArg !== undefined && parseIso(asOfArg) === null) {
      throw new AgentToolError("bad_date", '"as_of" must be a valid YYYY-MM-DD date.');
    }
    const asOf = asOfArg ?? ctx.today;
    const clearedOnly = get<boolean>(args, "cleared_only") ?? false;
    const includeSubaccounts = get<boolean>(args, "include_subaccounts") ?? true;
    const tree = await ctx.repos.agentQueries.accountTree();
    const node = tree.find((item) => item.id === accountId);
    if (node === undefined) return fail("not_found", "No account has that id.");
    const raw = await ctx.repos.agentQueries.accountBalance(accountId, asOf, {
      clearedOnly,
      includeSubaccounts,
    });
    const path = sanitizeUntrustedText(node.path);
    return success(
      {
        sign: "natural",
        account: path,
        account_type: node.type,
        as_of: asOf,
        cleared_only: clearedOnly,
        include_subaccounts: includeSubaccounts,
        balance: money(natural(node.type, raw)),
      },
      makeProvenance([], [], {
        account_path: path,
        as_of: asOf,
        cleared_only: clearedOnly,
        include_subaccounts: includeSubaccounts,
      }),
    );
  },
);

const recurringBills = defineTool(
  "recurring_bills",
  "Lists recurring bills with payee, frequency, due day and expected amount. Inactive bills are hidden unless active_only is false.",
  obj({ active_only: bool("Only active bills.", true) }),
  async (args, ctx) => {
    const activeOnly = get<boolean>(args, "active_only") ?? true;
    const [bills, payees] = await Promise.all([
      ctx.repos.recurringBills.list({ activeOnly }),
      ctx.repos.payees.list({ includeArchived: true }),
    ]);
    const names = new Map(payees.map((payee) => [payee.id, payee.name]));
    const rows = bills.map((bill) => ({
      id: bill.id,
      payee_id: bill.payee_id,
      payee: sanitizeUntrustedText(names.get(bill.payee_id) ?? ""),
      frequency: bill.frequency,
      due_day: bill.due_day,
      anchor_month: bill.anchor_month,
      expected_amount:
        bill.expected_amount_cents === null ? null : money(bill.expected_amount_cents),
      active: bill.active,
    }));
    const build = (kept: typeof rows): Record<string, unknown> => ({
      sign: "natural",
      bills: kept,
    });
    const { kept, truncated } = fitRows(rows, build);
    return success(build(kept), makeProvenance([], [], { active_only: activeOnly }), { truncated });
  },
);

interface Occurrence {
  transaction_id: number;
  split_id: number;
  date: string;
}

interface Anomaly {
  kind: AnomalyKind;
  payee_id: number;
  payee: string;
  amount: Money;
  prior_median?: Money;
  occurrences: Occurrence[];
}

const findAnomalies = defineTool(
  "find_anomalies",
  "Scans expense splits (natural sign) in a date range for duplicates (same payee and amount within 2 days), outliers (over 3x the payee's 12-month median) and new payees.",
  obj(
    {
      date_range: DATE_RANGE_SCHEMA,
      kinds: list(
        "Which checks to run (default: all three).",
        text("Anomaly kind.", { enum: ANOMALY_KINDS }),
      ),
    },
    ["date_range"],
  ),
  async (args, ctx) => {
    const range = rangeOf(args, "date_range", ctx);
    const requested = get<AnomalyKind[]>(args, "kinds");
    const kinds: AnomalyKind[] =
      requested !== undefined && requested.length > 0 ? requested : [...ANOMALY_KINDS];
    const history = await fetchAllSplits(ctx, { to: range.to, accountTypes: ["EXPENSE"] });
    const items = history
      .filter((row) => row.payeeId !== null)
      .map((row) => ({
        payeeId: row.payeeId as number,
        payee: sanitizeUntrustedText(row.payeeName ?? ""),
        date: row.date,
        transactionId: row.transactionId,
        splitId: row.splitId,
        amount: natural(row.accountType, row.amountCents),
      }))
      .sort((x, y) => (x.date === y.date ? x.splitId - y.splitId : x.date < y.date ? -1 : 1));
    const inRange = items.filter((item) => item.date >= range.from);
    const occurrence = (item: (typeof items)[number]): Occurrence => ({
      transaction_id: item.transactionId,
      split_id: item.splitId,
      date: item.date,
    });
    const found: Anomaly[] = [];

    if (kinds.includes("duplicate")) {
      const groups = new Map<string, typeof inRange>();
      for (const item of inRange.filter((entry) => entry.amount > 0)) {
        const key = `${item.payeeId}|${item.amount}`;
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
      for (const group of groups.values()) {
        for (let i = 0; i < group.length; i += 1) {
          for (let j = i + 1; j < group.length; j += 1) {
            if (epochDay(group[j].date) - epochDay(group[i].date) > 2) break;
            if (group[i].transactionId === group[j].transactionId) continue;
            found.push({
              kind: "duplicate",
              payee_id: group[i].payeeId,
              payee: group[i].payee,
              amount: money(group[i].amount),
              occurrences: [occurrence(group[i]), occurrence(group[j])],
            });
          }
        }
      }
    }

    if (kinds.includes("outlier")) {
      const byPayee = new Map<number, typeof items>();
      for (const item of items)
        byPayee.set(item.payeeId, [...(byPayee.get(item.payeeId) ?? []), item]);
      for (const item of inRange) {
        if (item.amount <= 0) continue;
        const floor = minusTwelveMonths(item.date);
        const prior = (byPayee.get(item.payeeId) ?? [])
          .filter((other) => other.date < item.date && other.date >= floor)
          .map((other) => other.amount)
          .sort((x, y) => x - y);
        if (prior.length < 3) continue;
        const mid = Math.floor(prior.length / 2);
        // Twice the median, so an even-length median never needs a fraction.
        const doubledMedian = prior.length % 2 === 1 ? 2 * prior[mid] : prior[mid - 1] + prior[mid];
        if (doubledMedian > 0 && item.amount * 2 > 3 * doubledMedian) {
          found.push({
            kind: "outlier",
            payee_id: item.payeeId,
            payee: item.payee,
            amount: money(item.amount),
            prior_median: money(Math.floor(doubledMedian / 2)),
            occurrences: [occurrence(item)],
          });
        }
      }
    }

    if (kinds.includes("new_payee")) {
      const first = new Map<number, (typeof items)[number]>();
      for (const item of items) if (!first.has(item.payeeId)) first.set(item.payeeId, item);
      for (const item of first.values()) {
        if (item.date < range.from) continue;
        const sameTransaction = items.filter(
          (other) => other.payeeId === item.payeeId && other.transactionId === item.transactionId,
        );
        found.push({
          kind: "new_payee",
          payee_id: item.payeeId,
          payee: item.payee,
          amount: money(sameTransaction.reduce((sum, other) => sum + other.amount, 0)),
          occurrences: sameTransaction.map(occurrence),
        });
      }
    }

    const order = (kind: AnomalyKind): number => ANOMALY_KINDS.indexOf(kind);
    found.sort(
      (x, y) =>
        order(x.kind) - order(y.kind) ||
        x.occurrences[0].date.localeCompare(y.occurrences[0].date) ||
        x.occurrences[0].transaction_id - y.occurrences[0].transaction_id,
    );
    const build = (kept: Anomaly[]): Record<string, unknown> => ({
      sign: "natural",
      date_range: range,
      kinds,
      anomalies: kept,
    });
    const { kept, truncated } = fitRows(found, build);
    const occurrences = kept.flatMap((anomaly) => anomaly.occurrences);
    return success(
      build(kept),
      makeProvenance(
        occurrences.map((o) => o.transaction_id),
        occurrences.map((o) => o.split_id),
        { date_range: range, kinds, scope: "EXPENSE" },
      ),
      { truncated },
    );
  },
);

const runReadonlySql = defineTool(
  "run_readonly_sql",
  "Runs one read-only SELECT over the v_ai_* views (v_ai_accounts, v_ai_transactions, v_ai_splits, v_ai_tax_lines). Amounts are raw debit-positive cents; prefer the other tools.",
  obj(
    {
      sql: text("A single SELECT statement.", { minLength: 1, maxLength: 4000 }),
      max_rows: int("Maximum rows to return (default 200, max 500).", {
        minimum: 1,
        maximum: MAX_SQL_ROWS,
        default: DEFAULT_SQL_ROWS,
      }),
    },
    ["sql"],
  ),
  async (args, ctx) => {
    if (ctx.sqlTool === null) {
      return fail("sql_disabled", "The read-only SQL tool is not enabled.");
    }
    const sql = get<string>(args, "sql") ?? "";
    const maxRows = get<number>(args, "max_rows") ?? DEFAULT_SQL_ROWS;
    let result;
    try {
      result = await ctx.sqlTool.query(sql, maxRows);
    } catch (error) {
      const message =
        isRecord(error) && typeof error.message === "string" ? error.message : "The SQL failed.";
      const rejected = isRecord(error) && error.kind === "sqlRejected";
      return fail(rejected ? "sql_rejected" : "query_failed", sanitizeUntrustedText(message));
    }
    const cleanCell = (cell: string | number | null): string | number | null =>
      typeof cell === "string" ? sanitizeUntrustedText(cell) : cell;
    const allColumns = result.columns.map(sanitizeUntrustedText);
    const allRows = result.rows.map((row) => row.map(cleanCell));
    const buildFor =
      (columns: string[]) =>
      (kept: typeof allRows): Record<string, unknown> => ({
        columns,
        rows: kept.map((row) => row.slice(0, columns.length)),
        truncated: result.truncated,
        sql: JSON.stringify(sql).length > 4100 ? sanitizeUntrustedText(sql) : sql,
      });
    const size = (count: number): number =>
      JSON.stringify(buildFor(allColumns.slice(0, count))([])).length;
    let columnCount = allColumns.length;
    if (size(columnCount) > DATA_CAP_CHARS) {
      let lo = 0;
      let hi = columnCount - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (size(mid) <= DATA_CAP_CHARS) lo = mid;
        else hi = mid - 1;
      }
      columnCount = lo;
    }
    const columns = allColumns.slice(0, columnCount);
    const build = buildFor(columns);
    const { kept, truncated: rowsDropped } = fitRows(allRows, build);
    const anyTruncated = result.truncated || rowsDropped || columnCount < allColumns.length;
    return success({ ...build(kept), truncated: anyTruncated }, makeProvenance([], [], {}), {
      truncated: anyTruncated,
    });
  },
);

// ---------------------------------------------------------------------------
// Proposal tools: stage change sets only, never write the book
// ---------------------------------------------------------------------------

const MAX_PROPOSAL_ITEMS = 200;

const invalid = (message: string): AgentToolError =>
  new AgentToolError("invalid_proposal", message);

/** Reject any object key the schema does not declare (keys are never echoed back). */
function rejectUnknownKeys(schema: Schema, value: unknown, label: string): void {
  if (value === undefined || value === null) return;
  if (schema.type === "object" && isRecord(value)) {
    const known = schema.properties ?? {};
    for (const key of Object.keys(value)) {
      if (!(key in known)) {
        throw invalid(
          `${label} has an unsupported property; amounts and unknown fields are not allowed.`,
        );
      }
    }
    for (const [name, child] of Object.entries(known)) {
      rejectUnknownKeys(child, value[name], `${label}.${name}`);
    }
  } else if (schema.type === "array" && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => rejectUnknownKeys(schema.items!, item, `${label}[${index}]`));
  }
}

function defineProposeTool(
  name: string,
  description: string,
  parameters: Schema,
  handler: (args: Args, ctx: AgentToolContext) => Promise<ToolResult>,
): AgentTool {
  return {
    spec: { name, description, parameters: parameters as unknown as JsonSchema },
    async run(args, ctx) {
      try {
        const input = args === undefined || args === null ? {} : args;
        rejectUnknownKeys(parameters, input, "arguments");
        return await handler(validateArgs(parameters, input), ctx);
      } catch (error) {
        if (error instanceof AgentToolError) {
          return fail(error.code === "bad_args" ? "invalid_proposal" : error.code, error.message);
        }
        if (error instanceof ProposalValidationError) {
          return fail("invalid_proposal", sanitizeUntrustedText(error.message));
        }
        return fail("query_failed", "Staging the proposal failed.");
      }
    },
  };
}

/** Per-call book reads for building items; transactions are cached. */
function proposalReader(ctx: AgentToolContext) {
  const cache = new Map<number, Transaction>();
  return {
    async tx(index: number, id: number): Promise<Transaction> {
      const hit = cache.get(id);
      if (hit !== undefined) return hit;
      const transaction = await ctx.repos.ledger.getTransaction(id);
      if (transaction === null) throw invalid(`Item ${index}: transaction ${id} does not exist.`);
      cache.set(id, transaction);
      return transaction;
    },
    cache,
  };
}

/** Reject a repeated target within one proposal (clear message, before staging). */
function claimTarget(seen: Set<string>, key: string, index: number, what: string): void {
  if (seen.has(key)) throw invalid(`Item ${index}: duplicate target (${what}) in this proposal.`);
  seen.add(key);
}

const orderedSplitsOf = (transaction: Transaction) =>
  [...transaction.splits].sort((a, b) => a.id - b.id);

/** Resolve a model-facing split id with one book lookup; unknown → `invalid_proposal`. */
async function locateSplit(
  ctx: AgentToolContext,
  index: number,
  splitId: number,
): Promise<{ transaction_id: number; split_index: number }> {
  const location = await ctx.repos.ledger.getSplitLocation(splitId);
  if (location === null) throw invalid(`Item ${index}: split ${splitId} does not exist.`);
  return location;
}

/** The split at a resolved index; a stale/mismatched index is rejected, never guessed. */
function splitAt(transaction: Transaction, at: number, index: number, splitId: number) {
  const split = orderedSplitsOf(transaction)[at];
  if (split === undefined || split.id !== splitId) {
    throw invalid(`Item ${index}: split ${splitId} does not exist.`);
  }
  return split;
}

const guardFor = (transaction: Transaction, index: number): SplitGuard => {
  const splits = orderedSplitsOf(transaction);
  return { split_count: splits.length, amount_cents: splits[index].amount_cents };
};

function requireItems(items: unknown[], label = "items"): void {
  if (items.length === 0) throw invalid(`"${label}" must contain at least one entry.`);
  if (items.length > MAX_PROPOSAL_ITEMS) {
    throw invalid(`"${label}" may contain at most ${MAX_PROPOSAL_ITEMS} entries.`);
  }
}

function cleanTitle(raw: string): string {
  const title = sanitizeUntrustedText(raw);
  if (title === "") throw invalid('"title" must not be empty.');
  return title;
}

async function stageProposal(
  ctx: AgentToolContext,
  toolName: string,
  rawTitle: string,
  items: NewChangeItem[],
  cache: Map<number, Transaction>,
): Promise<ToolResult> {
  requireItems(items, "items");
  const title = cleanTitle(rawTitle);
  // Every lookup the result needs happens before staging, so a failure cannot leave a
  // staged set behind a query_failed result (a retry would duplicate it).
  const [tree, payees, taxLines] = await Promise.all([
    ctx.repos.agentQueries.accountTree(),
    ctx.repos.payees.list({ includeArchived: true }),
    ctx.repos.taxLines.list({ includeArchived: true }),
  ]);
  const set = await stageChangeSet(ctx.repos, {
    title,
    origin: "agent",
    conversation_id: ctx.conversationId ?? null,
    items,
  });
  const names = {
    accounts: new Map(tree.map((n) => [n.id, sanitizeUntrustedText(n.path)])),
    payees: new Map(payees.map((p) => [p.id, sanitizeUntrustedText(p.name)])),
    taxLines: new Map(taxLines.map((l) => [l.id, sanitizeUntrustedText(l.label)])),
  };
  const described = set.items.map((item) => {
    const d = describeChangeItem(item, names);
    return {
      label: d.label,
      before: sanitizeUntrustedText(d.before),
      after: sanitizeUntrustedText(d.after),
    };
  });
  const txIds = new Set<number>();
  const splitIds = new Set<number>();
  for (const item of set.items) {
    if (item.transaction_id === null) continue;
    txIds.add(item.transaction_id);
    const transaction = cache.get(item.transaction_id);
    if (item.split_index !== null && transaction !== undefined) {
      const split = orderedSplitsOf(transaction)[item.split_index];
      if (split !== undefined) splitIds.add(split.id);
    }
  }
  return success(
    { change_set_id: set.id, status: "staged", item_count: set.items.length, items: described },
    makeProvenance(txIds, splitIds, { tool: toolName }),
  );
}

const TITLE_SCHEMA = text("Short title shown to the user on the Proposals page.", {
  minLength: 1,
  maxLength: 200,
});
const ITEMS_MAX = MAX_PROPOSAL_ITEMS;

const proposeRecategorizeSplits = defineProposeTool(
  "propose_recategorize_splits",
  "Stages a reviewable proposal to move splits to another account. Nothing changes until the user accepts it. Amounts are never changed.",
  obj(
    {
      title: TITLE_SCHEMA,
      items: {
        ...list(
          "Splits to move (split ids from other tools).",
          obj(
            {
              split_id: int("Split id."),
              to_account_id: int("Target account id (from list_accounts)."),
            },
            ["split_id", "to_account_id"],
          ),
        ),
        maxItems: ITEMS_MAX,
      },
    },
    ["title", "items"],
  ),
  async (args, ctx) => {
    const items = args.items as { split_id: number; to_account_id: number }[];
    requireItems(items);
    const reader = proposalReader(ctx);
    const out: NewChangeItem[] = [];
    const seen = new Set<string>();
    for (const [index, item] of items.entries()) {
      claimTarget(seen, String(item.split_id), index, `split ${item.split_id}`);
      const location = await locateSplit(ctx, index, item.split_id);
      const transaction = await reader.tx(index, location.transaction_id);
      const at = location.split_index;
      const current = splitAt(transaction, at, index, item.split_id).account_id;
      const guard = guardFor(transaction, at);
      out.push({
        kind: "recategorize_split",
        transaction_id: transaction.id,
        split_index: at,
        account_id: current,
        before: { account_id: current, guard },
        after: { account_id: item.to_account_id, guard },
      });
    }
    return stageProposal(
      ctx,
      "propose_recategorize_splits",
      args.title as string,
      out,
      reader.cache,
    );
  },
);

const proposeEditMemos = defineProposeTool(
  "propose_edit_memos",
  "Stages a reviewable proposal to edit memos. Without split_id the transaction memo is edited; an empty memo clears it. Nothing changes until the user accepts it.",
  obj(
    {
      title: TITLE_SCHEMA,
      items: {
        ...list(
          "Memo edits.",
          obj(
            {
              transaction_id: int("Transaction id."),
              split_id: int("Split id within that transaction; omit to edit the transaction memo."),
              memo: text("New memo text (max 200 characters); empty string clears it.", {
                maxLength: 200,
              }),
            },
            ["transaction_id", "memo"],
          ),
        ),
        maxItems: ITEMS_MAX,
      },
    },
    ["title", "items"],
  ),
  async (args, ctx) => {
    const items = args.items as { transaction_id: number; split_id?: number; memo: string }[];
    requireItems(items);
    const reader = proposalReader(ctx);
    const out: NewChangeItem[] = [];
    const seen = new Set<string>();
    for (const [index, item] of items.entries()) {
      claimTarget(
        seen,
        item.split_id === undefined ? `t${item.transaction_id}` : `s${item.split_id}`,
        index,
        item.split_id === undefined
          ? `memo of transaction ${item.transaction_id}`
          : `split ${item.split_id}`,
      );
      const transaction = await reader.tx(index, item.transaction_id);
      const cleaned = sanitizeUntrustedText(item.memo);
      const memo = cleaned === "" ? null : cleaned;
      if (item.split_id === undefined) {
        out.push({
          kind: "edit_transaction_memo",
          transaction_id: transaction.id,
          split_index: null,
          account_id: null,
          before: { memo: transaction.memo },
          after: { memo },
        });
        continue;
      }
      const location = await locateSplit(ctx, index, item.split_id);
      if (location.transaction_id !== transaction.id) {
        throw invalid(
          `Item ${index}: split ${item.split_id} is not part of transaction ${transaction.id}.`,
        );
      }
      const at = location.split_index;
      const split = splitAt(transaction, at, index, item.split_id);
      const guard = guardFor(transaction, at);
      out.push({
        kind: "edit_split_memo",
        transaction_id: transaction.id,
        split_index: at,
        account_id: split.account_id,
        before: { memo: split.memo, guard },
        after: { memo, guard },
      });
    }
    return stageProposal(ctx, "propose_edit_memos", args.title as string, out, reader.cache);
  },
);

const proposeSetPayees = defineProposeTool(
  "propose_set_payees",
  "Stages a reviewable proposal to set transaction payees, by existing payee_id or by payee_name (a name that does not exist yet is created only if the user accepts). Give exactly one of the two per item.",
  obj(
    {
      title: TITLE_SCHEMA,
      items: {
        ...list(
          "Payee assignments.",
          obj(
            {
              transaction_id: int("Transaction id."),
              payee_id: int("Existing payee id (from resolve_payee)."),
              payee_name: text("Payee name; matches an existing payee exactly, else a new one.", {
                maxLength: 200,
              }),
            },
            ["transaction_id"],
          ),
        ),
        maxItems: ITEMS_MAX,
      },
    },
    ["title", "items"],
  ),
  async (args, ctx) => {
    const items = args.items as {
      transaction_id: number;
      payee_id?: number;
      payee_name?: string;
    }[];
    requireItems(items);
    const reader = proposalReader(ctx);
    const known = await ctx.repos.payees.list({ includeArchived: true });
    // Active payees win a name collision; archived ones are reused rather than duplicated.
    const byName = new Map<string, (typeof known)[number]>();
    for (const p of known) {
      const key = p.name.trim().toLowerCase();
      const hit = byName.get(key);
      if (hit === undefined || (hit.archived && !p.archived)) byName.set(key, p);
    }
    const nameOf = new Map(known.filter((p) => !p.archived).map((p) => [p.id, p.name]));
    const out: NewChangeItem[] = [];
    const seen = new Set<string>();
    for (const [index, item] of items.entries()) {
      claimTarget(seen, String(item.transaction_id), index, `transaction ${item.transaction_id}`);
      if ((item.payee_id === undefined) === (item.payee_name === undefined)) {
        throw invalid(`Item ${index}: give exactly one of payee_id or payee_name.`);
      }
      const transaction = await reader.tx(index, item.transaction_id);
      let after: { payee_id: number | null; payee_name: string | null };
      if (item.payee_id !== undefined) {
        if (!nameOf.has(item.payee_id)) {
          throw invalid(`Item ${index}: payee ${item.payee_id} does not exist.`);
        }
        after = { payee_id: item.payee_id, payee_name: null };
      } else {
        const name = sanitizeUntrustedText(item.payee_name as string);
        if (name === "") throw invalid(`Item ${index}: payee_name must not be empty.`);
        const match = byName.get(name.toLowerCase());
        after =
          match === undefined
            ? { payee_id: null, payee_name: name }
            : { payee_id: match.id, payee_name: null };
      }
      out.push({
        kind: "set_payee",
        transaction_id: transaction.id,
        split_index: null,
        account_id: null,
        before: {
          payee_id: transaction.payee_id,
          payee_name:
            transaction.payee_id === null
              ? null
              : ((await ctx.repos.payees.get(transaction.payee_id))?.name ?? null),
        },
        after,
      });
    }
    return stageProposal(ctx, "propose_set_payees", args.title as string, out, reader.cache);
  },
);

const proposeTaxLines = defineProposeTool(
  "propose_tax_lines",
  "Stages a reviewable proposal to map accounts to tax lines (tax_line_id from list_tax_lines; omit it to clear the mapping). Nothing changes until the user accepts it.",
  obj(
    {
      title: TITLE_SCHEMA,
      items: {
        ...list(
          "Tax line mappings.",
          obj(
            {
              account_id: int("Account id."),
              tax_line_id: int("Tax line id, or omit/null to clear."),
            },
            ["account_id"],
          ),
        ),
        maxItems: ITEMS_MAX,
      },
    },
    ["title", "items"],
  ),
  async (args, ctx) => {
    const items = args.items as { account_id: number; tax_line_id?: number }[];
    requireItems(items);
    const reader = proposalReader(ctx);
    const out: NewChangeItem[] = [];
    const seen = new Set<string>();
    for (const [index, item] of items.entries()) {
      claimTarget(seen, String(item.account_id), index, `account ${item.account_id}`);
      const account = await ctx.repos.ledger.getAccount(item.account_id);
      if (account === null)
        throw invalid(`Item ${index}: account ${item.account_id} does not exist.`);
      out.push({
        kind: "assign_tax_line",
        transaction_id: null,
        split_index: null,
        account_id: item.account_id,
        before: { tax_line_id: await ctx.repos.taxLines.getAccountTaxLine(item.account_id) },
        after: { tax_line_id: item.tax_line_id ?? null },
      });
    }
    return stageProposal(ctx, "propose_tax_lines", args.title as string, out, reader.cache);
  },
);

const proposeReconcileMarks = defineProposeTool(
  "propose_reconcile_marks",
  "Stages a reviewable proposal to mark an account's splits in the listed transactions as cleared. Nothing changes until the user accepts it.",
  obj(
    {
      title: TITLE_SCHEMA,
      account_id: int("Account whose splits are marked cleared."),
      transaction_ids: {
        ...list("Transactions to mark.", int("Transaction id.")),
        maxItems: ITEMS_MAX,
      },
    },
    ["title", "account_id", "transaction_ids"],
  ),
  async (args, ctx) => {
    const accountId = args.account_id as number;
    const txIds = args.transaction_ids as number[];
    requireItems(txIds, "transaction_ids");
    if ((await ctx.repos.ledger.getAccount(accountId)) === null) {
      throw invalid(`account ${accountId} does not exist.`);
    }
    const reader = proposalReader(ctx);
    const out: NewChangeItem[] = [];
    const seen = new Set<string>();
    for (const [index, txId] of txIds.entries()) {
      claimTarget(seen, String(txId), index, `transaction ${txId}`);
      const transaction = await reader.tx(index, txId);
      const splits = orderedSplitsOf(transaction);
      let found = false;
      splits.forEach((split, at) => {
        if (split.account_id !== accountId || split.reconcile_state !== "n") return;
        found = true;
        const guard = guardFor(transaction, at);
        out.push({
          kind: "reconcile_mark",
          transaction_id: transaction.id,
          split_index: at,
          account_id: accountId,
          before: { reconcile_state: "n", guard },
          after: { reconcile_state: "c", guard },
        });
      });
      if (!found) {
        throw invalid(
          `Item ${index}: transaction ${txId} has no unreconciled split in account ${accountId}.`,
        );
      }
    }
    return stageProposal(ctx, "propose_reconcile_marks", args.title as string, out, reader.cache);
  },
);

/**
 * The agent's tool catalog; `run_readonly_sql` is included only when opted in, and the
 * `propose_*` tools (which stage change sets, never writing the book) only when
 * `proposalsEnabled`.
 */
export function createAgentToolCatalog(options: {
  sqlToolEnabled: boolean;
  proposalsEnabled?: boolean;
  /** Appends the business read and `prepare_*` tools last; default false (catalog unchanged). */
  businessEnabled?: boolean;
}): AgentTool[] {
  const tools = [
    listAccounts,
    resolvePayee,
    resolveAccount,
    listTaxLines,
    sumBy,
    listTransactions,
    comparePeriods,
    taxLineSummary,
    getTransactionTool,
    accountBalance,
    recurringBills,
    findAnomalies,
  ];
  const base = options.sqlToolEnabled ? [...tools, runReadonlySql] : tools;
  const withProposals =
    options.proposalsEnabled === true
      ? [
          ...base,
          proposeRecategorizeSplits,
          proposeEditMemos,
          proposeSetPayees,
          proposeTaxLines,
          proposeReconcileMarks,
        ]
      : base;
  return options.businessEnabled === true
    ? [...withProposals, ...createBusinessToolCatalog()]
    : withProposals;
}
