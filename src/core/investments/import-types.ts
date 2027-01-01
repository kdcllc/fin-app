/**
 * Contract of staged investment imports (OFX, CSV, GnuCash). Every parser produces a
 * `ParsedInvestmentFile`; `import-engine.ts` turns it into a review model and commits it.
 * Pure types and helpers: no I/O, no SQL.
 *
 * Conventions every parser must follow (they are also the duplicate-hash basis):
 *  - `amount_cents` is the signed net effect on brokerage cash, fees and commissions
 *    included: a buy is negative, a sell or dividend positive. A reinvested_dividend is the
 *    exception: its amount_cents is the positive reinvested dividend value (its net cash
 *    effect is 0); a split carries 0.
 *  - `quantity` is a SIGNED INTEGER STRING scaled by `IMPORT_QUANTITY_SCALE` (1_000_000, the
 *    default commodity scale): positive for shares in, negative for shares out, "0" for
 *    cash-only lines. The engine rescales it to the matched commodity's own scale. Use
 *    `parseScaledDecimal` to read "12.5" into "12500000".
 *  - `price` of a `StagedPrice` is an integer scaled by `IMPORT_PRICE_SCALE` (1_000_000).
 *  - `date` is the trade date (OFX DTTRADE; CSV the mapped trade-date column), not settle.
 *  - `fees_cents` is informational and not part of the hash.
 *  - Line keys: `fitid:<id>` (OFX FITID, GnuCash split), `csvid:<id>` (CSV transaction id) or
 *    `h:<hash>` (no id; repeats get a `#n` suffix). The content hash is built on the security
 *    identity `securityKey` gives (CUSIP when known, else the upper-case symbol); the engine
 *    re-derives it from the matched commodity so OFX and CSV hash the same security alike.
 */
import type { CommodityKind, PriceSource } from "./investment-types";

export type InvestmentImportSource = "ofx" | "csv" | "gnucash";

/** Scale of staged quantities (the default commodity `quantity_scale`). */
export const IMPORT_QUANTITY_SCALE = 1_000_000;
/** Scale of staged prices (the default commodity `price_scale`). */
export const IMPORT_PRICE_SCALE = 1_000_000;

/** The commodity kinds an imported security can take. */
export type StagedSecurityKind = Extract<CommodityKind, "stock" | "etf" | "mutual_fund" | "other">;

export interface StagedSecurity {
  cusip: string | null;
  symbol: string | null;
  name: string;
  kind: StagedSecurityKind;
}

export type StagedLineKind =
  | "buy"
  | "sell"
  | "dividend"
  | "reinvested_dividend"
  | "interest"
  | "fee"
  | "cash_in"
  | "cash_out"
  | "split"
  | "capital_gain_long"
  | "capital_gain_short";

export interface StagedInvestmentLine {
  /** `fitid:<id>` when the source has a transaction id, else `h:<hash>` (see `hashedLineKey`). */
  line_key: string;
  /** `c:<hash>` from `contentHash`; equal for the same trade seen in two sources. */
  content_hash: string;
  kind: StagedLineKind;
  /** ISO trade date. */
  date: string;
  /** Null for cash lines. */
  security: StagedSecurity | null;
  /** Signed integer string scaled by IMPORT_QUANTITY_SCALE. */
  quantity: string;
  /** Signed net effect on brokerage cash in cents (see the file header). */
  amount_cents: number;
  /** Informational; not part of any hash. */
  fees_cents: number;
  memo: string | null;
  /** File, row or element, for messages. */
  source_location: string;
  /** The source's name for the cash side when it lies outside the brokerage. */
  counter_account_hint: string | null;
}

/** Anything not imported, with its raw text or cells (never dropped). */
export interface UnparsedItem {
  location: string;
  content: string;
}

export interface StagedPrice {
  security: StagedSecurity;
  date: string;
  /** Integer scaled by IMPORT_PRICE_SCALE. */
  price: number;
  source: PriceSource;
}

/** A statement holding, shown as a check; never written. */
export interface StagedPosition {
  security: StagedSecurity;
  /** Signed integer string scaled by IMPORT_QUANTITY_SCALE. */
  quantity: string;
  value_cents: number | null;
}

export interface ParsedInvestmentFile {
  source: InvestmentImportSource;
  /** Broker or account id masked to its last 4 characters; never the full number. */
  account_hint: string | null;
  lines: StagedInvestmentLine[];
  unparsed: UnparsedItem[];
  positions?: StagedPosition[];
  prices?: StagedPrice[];
}

// ---------------------------------------------------------------------------
// Pure helpers shared by every parser
// ---------------------------------------------------------------------------

/** 64-bit FNV-1a of `text`, as 16 hex characters. */
function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Identity of a security inside hashes: the CUSIP, else the upper-case symbol, else the name. */
export function securityKey(security: StagedSecurity | null): string {
  if (security === null) return "";
  if (security.cusip !== null && security.cusip.trim() !== "")
    return security.cusip.trim().toUpperCase();
  if (security.symbol !== null && security.symbol.trim() !== "")
    return security.symbol.trim().toUpperCase();
  return security.name.trim();
}

type HashBasis = Pick<
  StagedInvestmentLine,
  "date" | "security" | "quantity" | "amount_cents" | "kind"
>;

function hashBasis(line: HashBasis): string {
  const quantity = /^-?\d+$/.test(line.quantity) ? BigInt(line.quantity).toString() : line.quantity;
  return [
    line.date,
    securityKey(line.security),
    quantity,
    String(line.amount_cents),
    line.kind,
  ].join("|");
}

/** `c:<hash of date|security key|quantity|amount_cents|kind>`; every parser calls this. */
export function contentHash(line: HashBasis): string {
  return `c:${fnv1a64(hashBasis(line))}`;
}

/** Line key for a source with a transaction id. */
export function fitidLineKey(fitid: string): string {
  return `fitid:${fitid}`;
}

/**
 * Line key for a CSV transaction id. A separate namespace from OFX FITIDs: a broker's CSV id and
 * an unrelated OFX FITID that happen to be equal must never count as the same transaction.
 */
export function csvLineKey(id: string): string {
  return `csvid:${id}`;
}

/** True when `line_key` carries the source's own transaction id (not a hash of the content). */
export function hasOwnId(lineKey: string): boolean {
  return !lineKey.startsWith("h:");
}

/** True for a real calendar day written YYYY-MM-DD (2024-02-31 is not). */
export function isRealIsoDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[mo - 1];
}

/** Line key for a source without a transaction id: `h:<hash of the same basis>`. */
export function hashedLineKey(line: HashBasis): string {
  return `h:${fnv1a64(hashBasis(line))}`;
}

/** Build a complete staged line; the key defaults to the hashed key, the content hash is set. */
export function makeStagedLine(
  input: Omit<
    StagedInvestmentLine,
    | "line_key"
    | "content_hash"
    | "fees_cents"
    | "memo"
    | "counter_account_hint"
    | "security"
    | "quantity"
  > &
    Partial<
      Pick<
        StagedInvestmentLine,
        "line_key" | "fees_cents" | "memo" | "counter_account_hint" | "security" | "quantity"
      >
    >,
): StagedInvestmentLine {
  const base = {
    ...input,
    security: input.security ?? null,
    quantity: input.quantity ?? "0",
    fees_cents: input.fees_cents ?? 0,
    memo: input.memo ?? null,
    counter_account_hint: input.counter_account_hint ?? null,
  };
  return {
    ...base,
    line_key: input.line_key ?? hashedLineKey(base),
    content_hash: contentHash(base),
  };
}

/**
 * Read a decimal number such as "-12.5" or "1,234.0625" into an integer string scaled by
 * `scale` (a power of ten). Digits beyond the scale are rounded half away from zero.
 * Returns null when the text is not a plain decimal.
 */
export function parseScaledDecimal(text: string, scale = IMPORT_QUANTITY_SCALE): string | null {
  const clean = text.trim().replace(/,/g, "");
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(clean);
  if (match === null || (match[2] === "" && (match[3] ?? "") === "")) return null;
  const digits = String(scale).length - 1;
  const fraction = (match[3] ?? "").padEnd(digits + 1, "0");
  let value = BigInt((match[2] || "0") + fraction.slice(0, digits));
  if (fraction.charCodeAt(digits) >= 53) value += 1n; // next digit >= 5
  if (match[1] === "-" && value !== 0n) value = -value;
  return value.toString();
}
