/**
 * Staged investment import engine: `buildReview` (pure analysis, writes nothing) turns a
 * `ParsedInvestmentFile` into a review model; `commitReview` writes the reviewed lines through
 * the existing `record*` operations in ONE `repos.withTransaction`.
 *
 * Nesting: every `record*` function opens its own `repos.withTransaction`; on a transaction
 * handle that runs inline (no BEGIN/COMMIT of its own), so the whole commit is atomic and
 * the `record*` functions were not refactored.
 *
 * Quantities stage at IMPORT_QUANTITY_SCALE and are rescaled to the commodity's own scale
 * here; money is integer cents.
 */
import type { LedgerAccount } from "../entities";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { divRoundHalfAway } from "../money-math";
import {
  IMPORT_PRICE_SCALE,
  IMPORT_QUANTITY_SCALE,
  contentHash,
  hasOwnId,
  isRealIsoDate,
  securityKey,
  type InvestmentImportSource,
  type ParsedInvestmentFile,
  type StagedInvestmentLine,
  type StagedPosition,
  type StagedPrice,
  type StagedSecurity,
  type UnparsedItem,
} from "./import-types";
import type { Commodity } from "./investment-types";
import {
  addHolding,
  recordBuy,
  recordCapitalGainDistribution,
  recordCashTransfer,
  recordDividend,
  recordInterest,
  recordInvestmentFee,
  recordOpeningPosition,
  recordReinvestedDividend,
  recordSell,
  recordStockSplit,
} from "./investments";
import type { NewInvestmentImportLine } from "./repositories/investment-imports";

export type ReviewStatus =
  "ready" | "duplicate" | "basis_unknown" | "needs_account" | "not_supported";

export interface ReviewSecurity {
  /** `securityKey` of the staged security; lines refer to it. */
  key: string;
  staged: StagedSecurity;
  /** The matched commodity, or null for a `new` one (created only at commit). */
  commodityId: number | null;
  isNew: boolean;
}

export interface ReviewLine {
  line: StagedInvestmentLine;
  status: ReviewStatus;
  /** Why the line is not `ready` (plain language); null when ready. */
  reason: string | null;
  /** Key into `ImportReview.securities`; null for cash lines. */
  securityKey: string | null;
  /** The counter account resolved by default (hint = full account path); null when unresolved. */
  counterAccountId: number | null;
  /** True when the line needs a counter account (cash_in/cash_out, or a hint). */
  needsCounter: boolean;
  /** True when this line's `line_key` is already stored or repeats earlier in the file. */
  keyKnown: boolean;
  /**
   * True on a `duplicate` that only repeats an earlier id-less line of the same file (same date,
   * security, quantity and amount, no transaction id): the user may keep both
   * (`ImportResolutions.keepBoth`). False for anything already stored.
   */
  keepable: boolean;
}

export interface ImportReview {
  source: InvestmentImportSource;
  fileName: string;
  accountId: number;
  accountHint: string | null;
  securities: ReviewSecurity[];
  /** In date order (ties keep file order). */
  lines: ReviewLine[];
  prices: StagedPrice[];
  positions: StagedPosition[];
  /** Passed through unchanged. */
  unparsed: UnparsedItem[];
}

/** How the user settled a line with no known cost basis. */
export type BasisResolution =
  | {
      kind: "opening";
      date: string;
      /** Signed-free integer string scaled by IMPORT_QUANTITY_SCALE (> 0). */
      quantity: string;
      cost_cents: number;
    }
  | { kind: "skip" };

export interface ImportResolutions {
  /** By `line_key`. */
  basis?: Record<string, BasisResolution>;
  /**
   * Ledger account ids, keyed by the line's `counter_account_hint` or, for any line, by its
   * `line_key` ("cash moves" of a hint-less cash_in/cash_out line). The line key wins.
   */
  accounts?: Record<string, number>;
  /**
   * By `line_key`: keep a `keepable` duplicate (an id-less row identical to an earlier one) as a
   * second, real transaction. Default: not kept, the row stays a flagged duplicate.
   */
  keepBoth?: Record<string, boolean>;
}

/** Commit refused: lines still need a basis or an account. Nothing was written. */
export class ImportUnresolvedError extends ValidationError {
  readonly unresolved: { line_key: string; status: ReviewStatus; reason: string }[];
  constructor(unresolved: { line_key: string; status: ReviewStatus; reason: string }[]) {
    super(
      `${unresolved.length} line${unresolved.length === 1 ? " needs" : "s need"} an answer before importing.`,
    );
    this.name = "ImportUnresolvedError";
    this.unresolved = unresolved;
  }
}

export interface ImportCommitResult {
  importId: number;
  created: number;
  skippedDuplicates: number;
  skippedByUser: number;
  unparsed: number;
  transactionIds: number[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SCALED_INT = /^-?\d+$/;

function toCommodityScale(staged: string, scale: number): bigint {
  return divRoundHalfAway(BigInt(staged) * BigInt(scale), BigInt(IMPORT_QUANTITY_SCALE));
}

function safe(value: bigint, label: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new ValidationError(`${label} is out of range.`);
  return n;
}

function pathsOf(accounts: readonly LedgerAccount[], account: LedgerAccount): string[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const names: string[] = [];
  for (let cur: LedgerAccount | undefined = account; cur !== undefined;) {
    names.unshift(cur.name);
    cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
  }
  // With and without the root account's own name ("Assets:Bank" and "Bank").
  return [names.join(":"), names.slice(1).join(":")].filter((p) => p !== "");
}

/** The account whose full path equals `hint` (case-insensitive), or null. */
function accountForHint(accounts: readonly LedgerAccount[], hint: string): number | null {
  const wanted = hint.trim().toLowerCase();
  if (wanted === "") return null;
  const hit = accounts.find(
    (a) =>
      !a.archived &&
      !a.placeholder &&
      (a.commodity_id === undefined || a.commodity_id === null) &&
      pathsOf(accounts, a).some((p) => p.toLowerCase() === wanted),
  );
  return hit?.id ?? null;
}

function needsCounter(line: StagedInvestmentLine): boolean {
  if (line.kind === "cash_in" || line.kind === "cash_out") return true;
  if (line.kind === "reinvested_dividend" || line.kind === "split") return false;
  return line.counter_account_hint !== null && line.counter_account_hint.trim() !== "";
}

/** Why a line cannot be imported, or null when its fields fit its kind. */
function unsupportedReason(line: StagedInvestmentLine): string | null {
  if (!isRealIsoDate(line.date)) return "The date is not a real day (YYYY-MM-DD).";
  if (!SCALED_INT.test(line.quantity)) return "The quantity is not a whole scaled number.";
  if (!Number.isSafeInteger(line.amount_cents)) return "The amount is not whole cents.";
  const q = BigInt(line.quantity);
  const fees = line.fees_cents;
  if (!Number.isSafeInteger(fees) || fees < 0) return "The fee is not whole cents of zero or more.";
  const needSecurity = (): string | null =>
    line.security === null ? "This kind of line needs a security." : null;
  switch (line.kind) {
    case "buy":
      return (
        needSecurity() ??
        (q <= 0n
          ? "A buy needs a positive quantity."
          : -line.amount_cents - fees <= 0
            ? "A buy needs a negative amount larger than its fee."
            : null)
      );
    case "sell":
      return (
        needSecurity() ??
        (q >= 0n
          ? "A sell needs a negative quantity."
          : line.amount_cents + fees < 0
            ? "A sell's proceeds cannot be negative."
            : null)
      );
    case "reinvested_dividend":
      return (
        needSecurity() ??
        (q <= 0n || line.amount_cents <= 0
          ? "A reinvested dividend needs a positive quantity and amount."
          : null)
      );
    case "split":
      return needSecurity() ?? (q === 0n ? "A split must change the number of units." : null);
    case "dividend":
    case "interest":
    case "capital_gain_long":
    case "capital_gain_short":
    case "cash_in":
      return line.amount_cents > 0 ? null : "This line needs a positive amount.";
    case "fee":
    case "cash_out":
      return line.amount_cents < 0 ? null : "This line needs a negative amount.";
    default:
      return "This kind of line is not supported.";
  }
}

async function openQuantity(
  repos: Repositories,
  accounts: readonly LedgerAccount[],
  accountId: number,
  commodityId: number,
): Promise<bigint> {
  const holding = accounts.find((a) => a.parent_id === accountId && a.commodity_id === commodityId);
  if (holding === undefined) return 0n;
  let total = 0n;
  for (const lot of await repos.lots.listOpenByAccount(holding.id)) {
    const assigned = await repos.lots.listAssignmentsByLot(lot.id);
    total += BigInt(lot.quantity) - assigned.reduce((sum, a) => sum + BigInt(a.quantity), 0n);
  }
  return total;
}

function matchCommodity(commodities: readonly Commodity[], s: StagedSecurity): Commodity | null {
  const cusip = s.cusip?.trim().toUpperCase() ?? "";
  if (cusip !== "") {
    const hit = commodities.find((c) => c.cusip?.trim().toUpperCase() === cusip);
    if (hit !== undefined) return hit;
  }
  const symbol = s.symbol?.trim().toUpperCase() ?? "";
  if (symbol !== "") {
    const hit = commodities.find((c) => c.symbol?.trim().toUpperCase() === symbol);
    if (hit !== undefined) return hit;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------

const SECURITY_KINDS = new Set(["buy", "sell", "reinvested_dividend", "split", "dividend"]);

/** Pre-0.58 CSV id lines were stored as `fitid:<id>`; the keys to look up besides the new one. */
function legacyCsvKeys(lineKey: string): string[] {
  return lineKey.startsWith("csvid:") ? [`fitid:${lineKey.slice("csvid:".length)}`] : [];
}

/**
 * The hash the pre-0.58 CSV parser gave a line: it dropped the security of interest, fee and cash
 * rows. Null when the line's hash did not change (not a CSV id line, or no security on it).
 */
function legacyCsvHash(line: StagedInvestmentLine): string | null {
  if (!line.line_key.startsWith("csvid:") || line.security === null) return null;
  if (SECURITY_KINDS.has(line.kind)) return null;
  return contentHash({ ...line, security: null });
}

function gnucashGuidOf(line: StagedInvestmentLine): string {
  const prefix = "gnucash:txn:";
  return line.source_location.startsWith(prefix) ? line.source_location.slice(prefix.length) : "";
}

/** GnuCash transaction ids of the file's cash lines that the full book import already stored. */
async function fullyImportedGnucashGuids(
  repos: Repositories,
  parsed: ParsedInvestmentFile,
): Promise<Set<string>> {
  if (parsed.source !== "gnucash") return new Set();
  const guids = [...new Set(parsed.lines.map(gnucashGuidOf).filter((g) => g !== ""))];
  if (guids.length === 0) return new Set();
  const [refs, links] = await Promise.all([
    repos.ledger.listTransactionsByExternalRef("gnucash", guids),
    repos.ledger.listGnucashImportLinks(guids),
  ]);
  return new Set([...refs.map((r) => r.external_ref), ...links.map((l) => l.txn_guid)]);
}

/**
 * Analyse a parsed file against the book. Writes nothing. Statuses:
 * `duplicate` (the `line_key` or `content_hash` is stored for the account, or repeats in the
 * file), `basis_unknown` (a sell or reverse split larger than the open quantity from the book
 * plus earlier staged buys), `needs_account` (a counter account is not resolved yet),
 * `not_supported` (fields do not fit the kind), else `ready`.
 */
export async function buildReview(
  repos: Repositories,
  parsed: ParsedInvestmentFile,
  accountId: number,
  fileName = "import",
): Promise<ImportReview> {
  const [commodities, accounts] = await Promise.all([
    repos.commodities.list(),
    repos.ledger.listAccounts(),
  ]);

  // Securities: one entry per staged identity, matched by CUSIP then ticker.
  const securities = new Map<string, ReviewSecurity>();
  const noteSecurity = (s: StagedSecurity | null): string | null => {
    if (s === null) return null;
    const key = securityKey(s);
    if (!securities.has(key)) {
      const match = matchCommodity(commodities, s);
      securities.set(key, {
        key,
        staged: s,
        commodityId: match?.id ?? null,
        isNew: match === null,
      });
    }
    return key;
  };
  for (const l of parsed.lines) noteSecurity(l.security);
  for (const p of parsed.prices ?? []) noteSecurity(p.security);

  // The content hash is built on the identity of the matched commodity (CUSIP when it has one,
  // else the symbol), so an OFX trade with a CUSIP and the same trade in a CSV that only names
  // the symbol hash alike. The parser's own hash is kept for lookups of earlier imports.
  const commodityOfKey = (key: string | null): Commodity | null => {
    const id = key === null ? null : (securities.get(key)?.commodityId ?? null);
    return id === null ? null : (commodities.find((c) => c.id === id) ?? null);
  };
  const canonicalHash = (line: StagedInvestmentLine): string => {
    const key = line.security === null ? null : securityKey(line.security);
    const commodity = commodityOfKey(key);
    if (commodity === null || line.security === null) return line.content_hash;
    return contentHash({
      ...line,
      security: {
        cusip: commodity.cusip,
        symbol: commodity.symbol,
        name: commodity.name,
        kind: line.security.kind,
      },
    });
  };
  const stagedLines = parsed.lines.map((line) => ({
    line: { ...line, content_hash: canonicalHash(line) },
    parserHash: line.content_hash,
    legacyHash: legacyCsvHash(line),
  }));

  // Already-stored keys and hashes. A CSV id line is also looked up under the pre-0.58 key form
  // (`fitid:<id>`) and hash, so a file imported before the upgrade is not imported twice.
  const storedKeys = await repos.investmentImports.existingLineKeys(
    accountId,
    stagedLines.flatMap((l) => [l.line.line_key, ...legacyCsvKeys(l.line.line_key)]),
  );
  const storedHashes = await repos.investmentImports.existingContentHashes(
    accountId,
    stagedLines.flatMap((l) => [
      l.line.content_hash,
      l.parserHash,
      ...(l.legacyHash === null ? [] : [l.legacyHash]),
    ]),
  );

  // E25 legacy: cash-only brokerage transactions an earlier full GnuCash import already brought
  // in are found by the GnuCash transaction id the full import stored (external ref or link).
  const importedGuids = await fullyImportedGnucashGuids(repos, parsed);

  // Running open quantity per security, in the commodity's scale.
  const running = new Map<string, bigint>();
  const scaleOf = (key: string): number =>
    commodityOfKey(key)?.quantity_scale ?? IMPORT_QUANTITY_SCALE;
  for (const sec of securities.values()) {
    running.set(
      sec.key,
      sec.commodityId === null
        ? 0n
        : await openQuantity(repos, accounts, accountId, sec.commodityId),
    );
  }

  const seenKeys = new Set<string>();
  const seenHashes = new Set<string>();
  const ordered = stagedLines
    .map(({ line, parserHash, legacyHash }, index) => ({ line, parserHash, legacyHash, index }))
    .sort((a, b) =>
      a.line.date === b.line.date ? a.index - b.index : a.line.date < b.line.date ? -1 : 1,
    );

  const lines: ReviewLine[] = [];
  for (const { line, parserHash, legacyHash } of ordered) {
    const key = noteSecurity(line.security);
    const counter =
      line.counter_account_hint === null
        ? null
        : accountForHint(accounts, line.counter_account_hint);
    const base = {
      line,
      securityKey: key,
      counterAccountId: counter,
      needsCounter: needsCounter(line),
    };
    const keyStored =
      storedKeys.has(line.line_key) || legacyCsvKeys(line.line_key).some((k) => storedKeys.has(k));
    const inLedger = importedGuids.has(gnucashGuidOf(line));
    const keyKnown = keyStored || seenKeys.has(line.line_key);
    // Lines that carry their own transaction id are told apart by it: two different FITIDs or
    // CSV ids are never a repeat in one file, however alike their content. Only id-less rows
    // repeat by content.
    const ownId = hasOwnId(line.line_key);
    const hashStored =
      storedHashes.has(line.content_hash) ||
      storedHashes.has(parserHash) ||
      (legacyHash !== null && storedHashes.has(legacyHash));
    const hashRepeats = !ownId && seenHashes.has(line.content_hash);

    const unsupported = unsupportedReason(line);
    if (unsupported !== null) {
      lines.push({
        ...base,
        status: "not_supported",
        reason: unsupported,
        keyKnown: true,
        keepable: false,
      });
      continue;
    }
    if (keyKnown || hashStored || hashRepeats || inLedger) {
      lines.push({
        ...base,
        status: "duplicate",
        reason: inLedger
          ? "Already imported from the GnuCash book."
          : "Already imported or repeated in this file.",
        keyKnown,
        keepable: !ownId && !keyStored && !hashStored && !inLedger,
      });
      seenKeys.add(line.line_key);
      if (!ownId) seenHashes.add(line.content_hash);
      continue;
    }
    seenKeys.add(line.line_key);
    if (!ownId) seenHashes.add(line.content_hash);

    // Basis check: units in add to the running quantity; units out must fit it.
    let status: ReviewStatus = "ready";
    let reason: string | null = null;
    if (key !== null) {
      const delta = toCommodityScale(line.quantity, scaleOf(key));
      const open = running.get(key) ?? 0n;
      if (delta < 0n && (line.kind === "sell" || line.kind === "split") && -delta > open) {
        status = "basis_unknown";
        reason = "Sells more than the book holds; give an opening position or skip it.";
        running.set(key, 0n);
      } else if (
        line.kind === "buy" ||
        line.kind === "reinvested_dividend" ||
        line.kind === "split" ||
        line.kind === "sell"
      ) {
        running.set(key, open + delta);
      }
    }
    if (status === "ready" && base.needsCounter && counter === null) {
      status = "needs_account";
      reason =
        line.counter_account_hint === null
          ? "Choose the account the cash moves with."
          : `No account matches "${line.counter_account_hint}"; choose one.`;
    }
    lines.push({ ...base, status, reason, keyKnown: false, keepable: false });
  }

  return {
    source: parsed.source,
    fileName,
    accountId,
    accountHint: parsed.account_hint,
    securities: [...securities.values()],
    lines,
    prices: parsed.prices ?? [],
    positions: parsed.positions ?? [],
    unparsed: parsed.unparsed,
  };
}

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

function counterFor(rl: ReviewLine, resolutions: ImportResolutions): number | null {
  const accounts = resolutions.accounts ?? {};
  const hint = rl.line.counter_account_hint;
  return (
    accounts[rl.line.line_key] ??
    (hint === null ? undefined : accounts[hint]) ??
    rl.counterAccountId
  );
}

/** True when the user chose to keep a `keepable` duplicate as a second transaction. */
function isKept(rl: ReviewLine, resolutions: ImportResolutions): boolean {
  return (
    rl.status === "duplicate" && rl.keepable && resolutions.keepBoth?.[rl.line.line_key] === true
  );
}

/** Lines that block commit: unresolved basis or counter account. Pure. */
export function unresolvedLines(
  review: ImportReview,
  resolutions: ImportResolutions,
): ImportUnresolvedError["unresolved"] {
  const out: ImportUnresolvedError["unresolved"] = [];
  for (const rl of review.lines) {
    if ((rl.status === "duplicate" && !isKept(rl, resolutions)) || rl.status === "not_supported") {
      continue;
    }
    const basis = resolutions.basis?.[rl.line.line_key];
    if (basis?.kind === "skip") continue;
    if (basis?.kind === "opening" && (!isRealIsoDate(basis.date) || basis.date > rl.line.date)) {
      out.push({
        line_key: rl.line.line_key,
        status: "basis_unknown",
        reason: !isRealIsoDate(basis.date)
          ? `The opening position date ${basis.date} is not a real day.`
          : `The opening position is dated ${basis.date}, after the ${rl.line.date} sale it covers; date it on or before the sale.`,
      });
    } else if (rl.status === "basis_unknown" && basis === undefined) {
      out.push({ line_key: rl.line.line_key, status: "basis_unknown", reason: rl.reason ?? "" });
    } else if (rl.needsCounter && counterFor(rl, resolutions) === null) {
      out.push({
        line_key: rl.line.line_key,
        status: "needs_account",
        reason: rl.reason ?? "Needs an account.",
      });
    }
  }
  return out;
}

/**
 * Write the reviewed lines. Refuses (throws `ImportUnresolvedError`, writes nothing) while a
 * `basis_unknown` or `needs_account` line has no resolution. Duplicates and unsupported lines
 * are never written. All writes run in one `repos.withTransaction`.
 */
export async function commitReview(
  repos: Repositories,
  review: ImportReview,
  resolutions: ImportResolutions = {},
): Promise<ImportCommitResult> {
  const unresolved = unresolvedLines(review, resolutions);
  if (unresolved.length > 0) throw new ImportUnresolvedError(unresolved);

  const kept = (rl: ReviewLine): boolean => isKept(rl, resolutions);
  const toWrite = review.lines.filter((rl) => {
    if ((rl.status === "duplicate" && !kept(rl)) || rl.status === "not_supported") return false;
    return resolutions.basis?.[rl.line.line_key]?.kind !== "skip";
  });
  const skippedByUser = review.lines.filter(
    (rl) =>
      ((rl.status !== "duplicate" && rl.status !== "not_supported") || kept(rl)) &&
      resolutions.basis?.[rl.line.line_key]?.kind === "skip",
  ).length;

  return repos.withTransaction(async (tx) => {
    // 1. Create the new securities that a written line, opening position or price needs.
    const commodityIds = new Map<string, number>();
    for (const sec of review.securities) {
      if (sec.commodityId !== null) commodityIds.set(sec.key, sec.commodityId);
    }
    const used = new Set<string>();
    for (const rl of toWrite) if (rl.securityKey !== null) used.add(rl.securityKey);
    for (const p of review.prices) used.add(securityKey(p.security));
    for (const sec of review.securities) {
      if (!sec.isNew || !used.has(sec.key)) continue;
      const created = await tx.commodities.create({
        kind: sec.staged.kind,
        name: sec.staged.name,
        symbol: sec.staged.symbol,
        cusip: sec.staged.cusip,
      });
      commodityIds.set(sec.key, created.id);
    }
    const commodityOf = async (key: string): Promise<Commodity> => {
      const id = commodityIds.get(key);
      const commodity = id === undefined ? null : await tx.commodities.get(id);
      if (commodity === null) throw new ValidationError("A security of this import is missing.");
      return commodity;
    };

    // 2. Opening positions that settle unknown bases (dated by the user, so order is free).
    for (const rl of toWrite) {
      const basis = resolutions.basis?.[rl.line.line_key];
      if (basis?.kind !== "opening" || rl.securityKey === null) continue;
      const commodity = await commodityOf(rl.securityKey);
      await recordOpeningPosition(tx, {
        investmentAccountId: review.accountId,
        commodityId: commodity.id,
        date: basis.date,
        quantity: safe(toCommodityScale(basis.quantity, commodity.quantity_scale), "Quantity"),
        cost_cents: basis.cost_cents,
      });
    }

    // 3. The lines, in date order.
    const lineRows: NewInvestmentImportLine[] = [];
    const transactionIds: number[] = [];
    for (const rl of toWrite) {
      const l = rl.line;
      const fee = l.fees_cents;
      const common = { date: l.date, memo: l.memo };
      let txnId: number;
      const holdingOf = async (): Promise<{ id: number; commodity: Commodity }> => {
        if (rl.securityKey === null) throw new ValidationError("This line has no security.");
        const commodity = await commodityOf(rl.securityKey);
        const holding = await addHolding(tx, review.accountId, commodity.id);
        return { id: holding.id, commodity };
      };
      switch (l.kind) {
        case "buy": {
          const h = await holdingOf();
          txnId = (
            await recordBuy(tx, {
              ...common,
              holdingAccountId: h.id,
              quantity: safe(toCommodityScale(l.quantity, h.commodity.quantity_scale), "Quantity"),
              costCents: -l.amount_cents - fee,
              feeCents: fee,
            })
          ).id;
          break;
        }
        case "sell": {
          const h = await holdingOf();
          txnId = (
            await recordSell(tx, {
              ...common,
              holdingAccountId: h.id,
              quantity: safe(-toCommodityScale(l.quantity, h.commodity.quantity_scale), "Quantity"),
              proceedsCents: l.amount_cents + fee,
              feeCents: fee,
            })
          ).id;
          break;
        }
        case "reinvested_dividend": {
          const h = await holdingOf();
          txnId = (
            await recordReinvestedDividend(tx, {
              ...common,
              holdingAccountId: h.id,
              amountCents: l.amount_cents,
              quantity: safe(toCommodityScale(l.quantity, h.commodity.quantity_scale), "Quantity"),
            })
          ).id;
          break;
        }
        case "split": {
          const h = await holdingOf();
          txnId = (
            await recordStockSplit(tx, {
              ...common,
              holdingAccountId: h.id,
              quantityChange: safe(
                toCommodityScale(l.quantity, h.commodity.quantity_scale),
                "Quantity",
              ),
            })
          ).id;
          break;
        }
        case "dividend":
          txnId = (
            await recordDividend(tx, {
              ...common,
              accountId: review.accountId,
              amountCents: l.amount_cents,
            })
          ).id;
          break;
        case "interest":
          txnId = (
            await recordInterest(tx, {
              ...common,
              accountId: review.accountId,
              amountCents: l.amount_cents,
            })
          ).id;
          break;
        case "capital_gain_long":
        case "capital_gain_short":
          txnId = (
            await recordCapitalGainDistribution(tx, {
              ...common,
              accountId: review.accountId,
              ...(l.kind === "capital_gain_long"
                ? { longTermCents: l.amount_cents }
                : { shortTermCents: l.amount_cents }),
            })
          ).id;
          break;
        case "fee":
          txnId = (
            await recordInvestmentFee(tx, {
              ...common,
              accountId: review.accountId,
              amountCents: -l.amount_cents,
            })
          ).id;
          break;
        case "cash_in":
        case "cash_out": {
          const counter = counterFor(rl, resolutions);
          if (counter === null) throw new ValidationError("A cash line has no account.");
          txnId = (
            await recordCashTransfer(tx, {
              ...common,
              investmentAccountId: review.accountId,
              counterAccountId: counter,
              amount_cents: l.amount_cents,
            })
          ).id;
          break;
        }
        default:
          throw new ValidationError("This kind of line is not supported.");
      }
      transactionIds.push(txnId);
      // A line whose cash lies outside the brokerage: move the same amount the other way, so
      // the money leaves (or arrives in) the right account.
      if (l.kind !== "cash_in" && l.kind !== "cash_out" && rl.needsCounter) {
        const counter = counterFor(rl, resolutions);
        if (counter === null) throw new ValidationError("A line has no counter account.");
        transactionIds.push(
          (
            await recordCashTransfer(tx, {
              ...common,
              investmentAccountId: review.accountId,
              counterAccountId: counter,
              amount_cents: -l.amount_cents,
            })
          ).id,
        );
      }
      // A kept duplicate shares its key with the line it repeats; the stored key must be unique.
      let rowKey = l.line_key;
      for (let n = 1; lineRows.some((r) => r.line_key === rowKey); n += 1) {
        rowKey = `${l.line_key}#k${n}`;
      }
      lineRows.push({
        line_key: rowKey,
        content_hash: l.content_hash,
        action: "created",
        transaction_id: txnId,
      });
    }

    // 4. Staged prices (upserted per commodity, date and source).
    for (const p of review.prices) {
      const commodity = await commodityOf(securityKey(p.security));
      await tx.prices.upsert({
        commodity_id: commodity.id,
        date: p.date,
        price: safe(
          divRoundHalfAway(
            BigInt(p.price) * BigInt(commodity.price_scale),
            BigInt(IMPORT_PRICE_SCALE),
          ),
          "Price",
        ),
        source: p.source,
      });
    }

    // 5. The import and its line rows; duplicates under a new key are remembered too, so a
    // later file with that key (an OFX after a CSV) is recognised.
    const written = new Set(lineRows.map((r) => r.line_key));
    for (const rl of review.lines) {
      if (rl.status !== "duplicate" || rl.keyKnown || kept(rl) || written.has(rl.line.line_key)) {
        continue;
      }
      written.add(rl.line.line_key);
      lineRows.push({
        line_key: rl.line.line_key,
        content_hash: rl.line.content_hash,
        action: "skipped_duplicate",
        transaction_id: null,
      });
    }
    const skippedDuplicates = review.lines.filter(
      (rl) => rl.status === "duplicate" && !kept(rl),
    ).length;
    const stored = await tx.investmentImports.createImport({
      source: review.source,
      file_name: review.fileName,
      investment_account_id: review.accountId,
      created_count: toWrite.length,
      skipped_count: skippedDuplicates,
      unparsed_count: review.unparsed.length,
    });
    await tx.investmentImports.recordLines(stored.id, review.accountId, lineRows);
    return {
      importId: stored.id,
      created: toWrite.length,
      skippedDuplicates,
      skippedByUser,
      unparsed: review.unparsed.length,
      transactionIds,
    };
  });
}
