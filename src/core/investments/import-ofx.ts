/** OFX/QFX investment statement parser (INVSTMTRS). Pure: no I/O, no SQL; money is integer cents. */
import {
  OFX_START,
  buildTree,
  descendants,
  first,
  isOfx,
  leaf,
  parseOfxAmountCents,
  parseOfxDate,
  type OfxNode,
} from "../statement-ofx";
import {
  fitidLineKey,
  makeStagedLine,
  parseScaledDecimal,
  type ParsedInvestmentFile,
  type StagedInvestmentLine,
  type StagedLineKind,
  type StagedPosition,
  type StagedSecurity,
  type StagedSecurityKind,
  type UnparsedItem,
} from "./import-types";

/** True when `text` is an OFX file holding an investment statement. */
export function isInvestmentOfx(text: string): boolean {
  return isOfx(text) && /<INVSTMTRS[\s>]/i.test(text);
}

/** INCOMETYPE values of the OFX spec and the staged kind each one imports as. */
const INCOME_KINDS: Record<string, StagedLineKind> = {
  DIV: "dividend",
  INTEREST: "interest",
  MISC: "dividend",
  CGLONG: "capital_gain_long",
  CGSHORT: "capital_gain_short",
};

const BUY_TAGS = new Set(["BUYSTOCK", "BUYMF", "BUYOTHER"]);
const SELL_TAGS = new Set(["SELLSTOCK", "SELLMF", "SELLOTHER"]);

class Malformed extends Error {}

function maskId(id: string): string {
  return id.length <= 4 ? id : id.slice(-4);
}

function secKey(type: string | null, id: string): string {
  return `${(type ?? "").toUpperCase()}:${id.toUpperCase()}`;
}

function kindOfInfo(tag: string): StagedSecurityKind {
  if (tag === "STOCKINFO") return "stock";
  if (tag === "MFINFO") return "mutual_fund";
  return "other";
}

type SecurityMap = Map<string, StagedSecurity>;

function buildSecurityList(
  root: OfxNode,
  unparsed: UnparsedItem[],
  raw: (n: OfxNode) => string,
): SecurityMap {
  const map: SecurityMap = new Map();
  for (const list of descendants(root, "SECLIST")) {
    for (const info of list.children) {
      if (info.value !== null) continue;
      const id = leaf(info, "UNIQUEID");
      if (id === null) {
        unparsed.push({
          location: `SECLIST ${info.name}`,
          content: `no UNIQUEID: ${raw(info)}`,
        });
        continue;
      }
      const type = leaf(info, "UNIQUEIDTYPE");
      const ticker = leaf(info, "TICKER");
      const isCusip = (type ?? "").toUpperCase() === "CUSIP";
      map.set(secKey(type, id), {
        cusip: isCusip ? id : null,
        symbol: ticker,
        name: leaf(info, "SECNAME") ?? ticker ?? id,
        kind: kindOfInfo(info.name),
      });
    }
  }
  return map;
}

/** Resolve the SECID under `node`; a missing SECLIST entry gives a placeholder and a note. */
function resolveSecurity(
  node: OfxNode,
  securities: SecurityMap,
  location: string,
  notes: UnparsedItem[],
): StagedSecurity {
  const secid = first(node, "SECID");
  const id = leaf(secid, "UNIQUEID");
  if (id === null) throw new Malformed("missing SECID");
  const type = leaf(secid, "UNIQUEIDTYPE");
  const found = securities.get(secKey(type, id));
  if (found) return found;
  const isCusip = (type ?? "").toUpperCase() === "CUSIP";
  notes.push({
    location,
    content: `security ${id} (${type ?? "unknown type"}) is not in the SECLIST; staged as Unknown`,
  });
  return {
    cusip: isCusip ? id : null,
    symbol: isCusip ? null : id,
    name: `Unknown (${isCusip ? "CUSIP" : (type ?? "ID")} ${id})`,
    kind: "other",
  };
}

function cents(node: OfxNode, tag: string, required: boolean): number {
  const raw = leaf(node, tag);
  if (raw === null) {
    if (required) throw new Malformed(`missing ${tag}`);
    return 0;
  }
  const c = parseOfxAmountCents(raw);
  if (c === null) throw new Malformed(`invalid ${tag}`);
  return c;
}

function units(node: OfxNode, tag: string): bigint {
  const raw = leaf(node, tag);
  if (raw === null) throw new Malformed(`missing ${tag}`);
  const s = parseScaledDecimal(raw);
  if (s === null) throw new Malformed(`invalid ${tag}`);
  return BigInt(s);
}

function tradeDate(node: OfxNode): string {
  const raw = leaf(node, "DTTRADE") ?? leaf(node, "DTPOSTED");
  if (raw === null) throw new Malformed("missing DTTRADE");
  const d = parseOfxDate(raw);
  if (d === null) throw new Malformed("invalid DTTRADE");
  return d;
}

function lineKey(node: OfxNode): string | undefined {
  const fitid = leaf(first(node, "INVTRAN") ?? first(node, "STMTTRN") ?? node, "FITID");
  return fitid === null ? undefined : fitidLineKey(fitid);
}

function memoOf(node: OfxNode): string | null {
  return leaf(node, "MEMO");
}

interface Group {
  /** Grouping key: the full ACCTID when splitting, else "". */
  id: string;
  /** Full ACCTID of the first statement that named one (never shown; only last 4 leave). */
  acct: string | null;
  account_hint: string | null;
  lines: StagedInvestmentLine[];
  unparsed: UnparsedItem[];
  positions: StagedPosition[];
}

/** Leaves of a list that the parser does not read (DTSTART, DTEND, ...) are shown, never dropped. */
function noteSkippedLeaves(
  list: OfxNode | null | undefined,
  label: string,
  unparsed: UnparsedItem[],
): void {
  for (const child of list?.children ?? []) {
    if (child.value === null) continue;
    unparsed.push({
      location: `${label} ${list?.name ?? ""} ${child.name}`,
      content: `${child.name} is not imported: ${child.value}`,
    });
  }
}

/**
 * Parse an OFX investment statement into staged files. `split` false puts every statement into
 * one file (the account of the first statement names it); `split` true gives one file per
 * distinct ACCTID, in file order. Unknown elements go to `unparsed`, never dropped.
 */
function parseOfx(text: string, split: boolean): ParsedInvestmentFile[] {
  const m = OFX_START.exec(text);
  if (!m) throw new Error("Not an OFX file: no <OFX> element was found.");
  const body = text.slice(m.index);
  const root = buildTree(body);
  const shared: UnparsedItem[] = [];
  const groups: Group[] = [];
  const raw = (n: OfxNode): string => body.slice(n.start, n.end).trim();
  const securities = buildSecurityList(root, shared, raw);

  for (const name of ["STMTRS", "CCSTMTRS"]) {
    descendants(root, name).forEach((n, i) => {
      shared.push({
        location: `${name} #${i + 1}`,
        content: `bank/card statement is not imported by the investments import: ${raw(n)}`,
      });
    });
  }

  const statements = descendants(root, "INVSTMTRS");
  const firstId = statements
    .map((stmt) => leaf(first(stmt, "INVACCTFROM"), "ACCTID"))
    .find((id) => id !== null);
  const groupFor = (acct: string | null): Group => {
    const id = split ? (acct ?? firstId ?? "") : "";
    let found = groups.find((g) => g.id === id);
    if (found === undefined) {
      found = { id, acct: null, account_hint: null, lines: [], unparsed: [], positions: [] };
      groups.push(found);
    }
    return found;
  };
  if (statements.length === 0) groupFor(null);

  statements.forEach((stmt, si) => {
    const stmtLabel = `INVSTMTRS #${si + 1}`;
    const acct = leaf(first(stmt, "INVACCTFROM"), "ACCTID");
    const group = groupFor(acct);
    const { lines, unparsed, positions } = group;
    if (acct === null) {
      unparsed.push({
        location: stmtLabel,
        content: `${stmtLabel} has no ACCTID; its account cannot be checked against the one you chose`,
      });
    } else if (group.account_hint === null) {
      group.account_hint = maskId(acct);
      group.acct = acct;
    } else if (!split && acct !== group.acct) {
      // Full ids decide: two accounts can end in the same 4 digits.
      const same = maskId(acct) === group.account_hint;
      unparsed.push({
        location: stmtLabel,
        content: `account ending ${maskId(acct)} differs from ${group.account_hint}${
          same ? " (another account number with the same last digits)" : ""
        }; its lines are staged into this import`,
      });
    }

    // Every other child of the statement is listed, never dropped.
    const HANDLED = new Set(["INVACCTFROM", "INVTRANLIST", "INVPOSLIST", "DTASOF", "CURDEF"]);
    for (const child of stmt.children) {
      if (HANDLED.has(child.name)) continue;
      unparsed.push({
        location: `${stmtLabel} ${child.name}`,
        content: `${child.name} is not imported: ${raw(child)}`,
      });
    }

    const list = first(stmt, "INVTRANLIST");
    noteSkippedLeaves(list, stmtLabel, unparsed);
    const entries = (list?.children ?? []).filter((c) => c.value === null);
    entries.forEach((el, ei) => {
      const location = `${stmtLabel} ${el.name} #${ei + 1}`;
      const bad = (reason: string): void => {
        unparsed.push({ location, content: `${reason}: ${raw(el)}` });
      };
      const notSupported = (reason: string): void => bad(reason);
      try {
        const push = (
          kind: StagedLineKind,
          security: StagedSecurity | null,
          quantity: bigint,
          amount_cents: number,
          fees_cents: number,
          node: OfxNode,
          memo: string | null = memoOf(node),
        ): void => {
          lines.push(
            makeStagedLine({
              line_key: lineKey(node),
              kind,
              date: tradeDate(node),
              security,
              quantity: quantity.toString(),
              amount_cents,
              fees_cents,
              memo,
              source_location: location,
            }),
          );
        };
        const name = el.name;
        if (BUY_TAGS.has(name) || SELL_TAGS.has(name)) {
          const buy = BUY_TAGS.has(name);
          const sec = resolveSecurity(el, securities, location, unparsed);
          let q = units(el, "UNITS");
          if (q < 0n) q = -q;
          const total = Math.abs(cents(el, "TOTAL", true));
          // Commission, fees, taxes and load are all part of TOTAL; together they are the fee.
          const fees = ["COMMISSION", "FEES", "TAXES", "LOAD"].reduce(
            (sum, tag) => sum + Math.abs(cents(el, tag, false)),
            0,
          );
          push(buy ? "buy" : "sell", sec, buy ? q : -q, buy ? -total : total, fees, el);
        } else if (name === "INCOME") {
          const type = (leaf(el, "INCOMETYPE") ?? "").toUpperCase();
          const kind = INCOME_KINDS[type];
          if (kind === undefined) {
            notSupported(`income type ${type || "(none)"} is not imported`);
            return;
          }
          const sec = resolveSecurity(el, securities, location, unparsed);
          // MISC has no kind of its own: it is staged as a dividend and the memo says so.
          const memo = type === "MISC" ? (leaf(el, "MEMO") ?? "Miscellaneous income") : null;
          push(kind, sec, 0n, cents(el, "TOTAL", true), 0, el, memo);
        } else if (name === "REINVEST") {
          const sec = resolveSecurity(el, securities, location, unparsed);
          let q = units(el, "UNITS");
          if (q < 0n) q = -q;
          push("reinvested_dividend", sec, q, Math.abs(cents(el, "TOTAL", true)), 0, el);
        } else if (name === "INVBANKTRAN") {
          const amt = cents(el, "TRNAMT", true);
          push(amt >= 0 ? "cash_in" : "cash_out", null, 0n, amt, 0, el);
        } else if (name === "INVEXPENSE") {
          const secid = first(el, "SECID");
          const sec = secid ? resolveSecurity(el, securities, location, unparsed) : null;
          push("fee", sec, 0n, -Math.abs(cents(el, "TOTAL", true)), 0, el);
        } else if (name === "SPLIT") {
          const sec = resolveSecurity(el, securities, location, unparsed);
          const delta = units(el, "NEWUNITS") - units(el, "OLDUNITS");
          if (leaf(el, "NUMERATOR") === null || leaf(el, "DENOMINATOR") === null)
            throw new Malformed("missing NUMERATOR/DENOMINATOR");
          push("split", sec, delta, 0, 0, el);
        } else {
          notSupported(`${name} is not imported`);
        }
      } catch (e) {
        if (e instanceof Malformed) bad(e.message);
        else throw e;
      }
    });

    // Positions: kept for a check, never written.
    const poslist = first(stmt, "INVPOSLIST");
    noteSkippedLeaves(poslist, stmtLabel, unparsed);
    for (const pos of poslist?.children ?? []) {
      if (pos.value !== null) continue;
      const location = `${stmtLabel} ${pos.name}`;
      try {
        const security = resolveSecurity(pos, securities, location, unparsed);
        const q = units(pos, "UNITS");
        const mv = leaf(pos, "MKTVAL");
        const value = mv === null ? null : parseOfxAmountCents(mv);
        positions.push({ security, quantity: q.toString(), value_cents: value });
      } catch (e) {
        if (e instanceof Malformed)
          unparsed.push({ location, content: `${e.message}: ${raw(pos)}` });
        else throw e;
      }
    }
  });

  const files = groups.map<ParsedInvestmentFile>((g) => ({
    source: "ofx",
    account_hint: g.account_hint,
    lines: g.lines,
    unparsed: g.unparsed,
    positions: g.positions,
  }));
  files[0].unparsed.unshift(...shared);
  return files;
}

/** Parse an OFX investment statement into staged lines; unknown elements go to `unparsed`. */
export function parseInvestmentOfx(text: string): ParsedInvestmentFile {
  return parseOfx(text, false)[0];
}

/**
 * Parse an OFX investment file into one staged file per account (INVACCTFROM/ACCTID), each to
 * be mapped to its own investment account. A single-account file gives one file, as
 * `parseInvestmentOfx` does.
 */
export function parseInvestmentOfxByAccount(text: string): ParsedInvestmentFile[] {
  return parseOfx(text, true);
}
