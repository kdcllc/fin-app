/** OFX / QFX statement parser (SGML 1.x and XML 2.x). Pure; money is integer cents. */
import {
  StatementParseError,
  type AccountStatement,
  type ParsedStatementFile,
  type StatementLine,
  type UnparsedLine,
} from "./statement-types";

export interface OfxNode {
  name: string;
  children: OfxNode[];
  value: string | null; // non-null for leaf elements
  start: number;
  end: number;
}

export const OFX_START = /<OFX[\s>]/i;

/** True when the text looks like an OFX document. */
export function isOfx(text: string): boolean {
  return OFX_START.test(text);
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, body: string) => {
    const b = body.toLowerCase();
    switch (b) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
    }
    const code = b.startsWith("#x") ? parseInt(b.slice(2), 16) : parseInt(b.slice(1), 10);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
    try {
      return String.fromCodePoint(code);
    } catch {
      return m;
    }
  });
}

interface Tok {
  close: boolean;
  name: string;
  start: number;
  end: number;
  selfClose: boolean;
}

export function buildTree(text: string): OfxNode {
  const re = /<(\/?)([A-Za-z][\w.]*)([^>]*)>/g;
  const toks: Tok[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    toks.push({
      close: m[1] === "/",
      name: m[2].toUpperCase(),
      start: m.index,
      end: m.index + m[0].length,
      selfClose: m[3].trimEnd().endsWith("/"),
    });
  }
  const root: OfxNode = { name: "#root", children: [], value: null, start: 0, end: text.length };
  const stack: OfxNode[] = [root];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.close) {
      for (let j = stack.length - 1; j > 0; j--) {
        if (stack[j].name === t.name) {
          stack[j].end = t.end;
          stack.length = j;
          break;
        }
      }
      continue;
    }
    const nextStart = i + 1 < toks.length ? toks[i + 1].start : text.length;
    const val = decodeEntities(text.slice(t.end, nextStart)).trim();
    const node: OfxNode = { name: t.name, children: [], value: null, start: t.start, end: t.end };
    stack[stack.length - 1].children.push(node);
    if (t.selfClose) {
      node.value = "";
      continue;
    }
    const next = toks[i + 1];
    const closesSelf = next !== undefined && next.close && next.name === t.name;
    if (val !== "") {
      node.value = val;
      node.end = nextStart;
      if (closesSelf) {
        node.end = next.end;
        i++;
      }
    } else if (closesSelf) {
      node.value = "";
      node.end = next.end;
      i++;
    } else {
      stack.push(node);
    }
  }
  for (const n of stack) if (n !== root) n.end = text.length;
  return root;
}

export function descendants(node: OfxNode, name: string, out: OfxNode[] = []): OfxNode[] {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}

export function first(node: OfxNode | null | undefined, name: string): OfxNode | null {
  return node ? (descendants(node, name)[0] ?? null) : null;
}

export function leaf(node: OfxNode | null | undefined, name: string): string | null {
  const v = first(node, name)?.value;
  return v === undefined || v === null || v === "" ? null : v;
}

/** First non-empty NAME under the node that is not inside a PAYEE aggregate. */
function nameOutsidePayee(node: OfxNode): string | null {
  for (const c of node.children) {
    if (c.name === "PAYEE") continue;
    if (c.name === "NAME" && c.value) return c.value;
    const v = nameOutsidePayee(c);
    if (v) return v;
  }
  return null;
}

type AmountResult = { cents: number } | { error: "invalid" | "subcent" };

function amountDetailed(input: string): AmountResult {
  const m = /^([+-])?(\d+)(?:[.,](\d+))?$/.exec(input.trim());
  if (!m) return { error: "invalid" };
  const frac = m[3] ?? "";
  if (/[1-9]/.test(frac.slice(2))) return { error: "subcent" };
  const digits = (m[2] + frac.slice(0, 2).padEnd(2, "0")).replace(/^0+(?=\d)/, "");
  if (BigInt(digits) > BigInt(Number.MAX_SAFE_INTEGER)) return { error: "invalid" };
  const cents = parseInt(digits, 10);
  return { cents: m[1] === "-" && cents !== 0 ? -cents : cents };
}

/** Parse an OFX amount into signed integer cents (string arithmetic); null when invalid. */
export function parseOfxAmountCents(input: string): number | null {
  const r = amountDetailed(input);
  return "cents" in r ? r.cents : null;
}

/** Parse the YYYYMMDD prefix of an OFX date into YYYY-MM-DD; null when not a real date. */
export function parseOfxDate(input: string): string | null {
  const s = input.trim().slice(0, 8);
  if (!/^\d{8}$/.test(s)) return null;
  const y = parseInt(s.slice(0, 4), 10);
  const mo = parseInt(s.slice(4, 6), 10);
  const d = parseInt(s.slice(6, 8), 10);
  if (mo < 1 || mo > 12 || d < 1) return null;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (d > days) return null;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/** TRNTYPE values that name money going out; a positive amount contradicts them. */
const MONEY_OUT_TYPES = new Set([
  "ATM",
  "CASH",
  "CHECK",
  "DEBIT",
  "FEE",
  "SRVCHG",
  "POS",
  "PAYMENT",
  "DIRECTDEBIT",
  "REPEATPMT",
]);

function parseStatement(
  text: string,
  node: OfxNode,
  isCard: boolean,
  n: number,
  fileUnparsed: UnparsedLine[],
): AccountStatement | null {
  const label = `${node.name} #${n}`;
  const from = first(node, isCard ? "CCACCTFROM" : "BANKACCTFROM");
  const acctId = leaf(from, "ACCTID");
  if (!acctId) {
    fileUnparsed.push({
      raw: text.slice(node.start, node.end).trim(),
      reason: "statement has no ACCTID",
      location: label,
    });
    return null;
  }
  const bankId = isCard ? null : leaf(from, "BANKID");
  const key = {
    bank_id: bankId,
    acct_id: acctId,
    acct_type: isCard ? "CREDITCARD" : (leaf(from, "ACCTTYPE") ?? "CHECKING"),
    statement_key: `ofx:${bankId ?? ""}:${acctId}`,
  };
  const unparsed: UnparsedLine[] = [];
  const list = first(node, "BANKTRANLIST");

  const period = (tag: string): string | null => {
    const raw = leaf(list, tag);
    if (raw === null) return null;
    const d = parseOfxDate(raw);
    if (d === null) {
      unparsed.push({ raw: `${tag}: ${raw}`, reason: `invalid ${tag}`, location: "BANKTRANLIST" });
    }
    return d;
  };
  const period_start = period("DTSTART");
  const period_end = period("DTEND");

  let ledger_balance: AccountStatement["ledger_balance"] = null;
  const lb = first(node, "LEDGERBAL");
  if (lb) {
    const cents = parseOfxAmountCents(leaf(lb, "BALAMT") ?? "");
    const date = parseOfxDate(leaf(lb, "DTASOF") ?? "");
    if (cents !== null && date !== null) {
      ledger_balance = { amount_cents: cents, date };
    } else {
      unparsed.push({
        raw: text.slice(lb.start, lb.end).trim(),
        reason: "missing or invalid LEDGERBAL BALAMT/DTASOF",
        location: "LEDGERBAL",
      });
    }
  }

  const lines: StatementLine[] = [];
  const hashCounts = new Map<string, number>();
  const trns = descendants(node, "STMTTRN");
  trns.forEach((trn, idx) => {
    const raw = text.slice(trn.start, trn.end).trim();
    const location = `STMTTRN #${idx + 1}`;
    const date = parseOfxDate(leaf(trn, "DTPOSTED") ?? "");
    if (date === null) {
      unparsed.push({ raw, reason: "missing or invalid DTPOSTED", location });
      return;
    }
    const amt = amountDetailed(leaf(trn, "TRNAMT") ?? "");
    if (!("cents" in amt)) {
      unparsed.push({
        raw,
        reason:
          amt.error === "subcent" ? "TRNAMT has sub-cent precision" : "missing or invalid TRNAMT",
        location,
      });
      return;
    }
    const payee = nameOutsidePayee(trn) ?? leaf(first(trn, "PAYEE"), "NAME");
    const memo = leaf(trn, "MEMO");
    const fitid = leaf(trn, "FITID");
    let line_key: string;
    if (fitid) {
      line_key = `ofx:${fitid}`;
    } else {
      const base = `${date}|${amt.cents}|${payee ?? ""}|${memo ?? ""}`;
      const c = hashCounts.get(base) ?? 0;
      hashCounts.set(base, c + 1);
      line_key = `ofxh:${base}|${c}`;
    }
    const trnType = (leaf(trn, "TRNTYPE") ?? "").trim().toUpperCase();
    const uncertain =
      amt.cents > 0 && MONEY_OUT_TYPES.has(trnType) && !(isCard && trnType === "PAYMENT");
    lines.push({
      line_key,
      date,
      amount_cents: amt.cents,
      payee,
      memo,
      check_number: leaf(trn, "CHECKNUM"),
      raw,
      ...(uncertain ? { direction_uncertain: true } : {}),
    });
  });

  return {
    key,
    currency: leaf(node, "CURDEF"),
    period_start,
    period_end,
    ledger_balance,
    lines,
    unparsed,
  };
}

/** Parse OFX text into per-account statements; unreadable pieces are surfaced as unparsed. */
export function parseOfx(text: string): ParsedStatementFile {
  const m = OFX_START.exec(text);
  if (!m) throw new StatementParseError("Not an OFX file: no <OFX> element was found.");
  const body = text.slice(m.index);
  const root = buildTree(body);
  const file_unparsed: UnparsedLine[] = [];
  const statements: AccountStatement[] = [];
  const counters: Record<string, number> = {};
  let bankOrCard = 0;
  const visit = (node: OfxNode): void => {
    for (const c of node.children) {
      if (c.name === "STMTRS" || c.name === "CCSTMTRS" || c.name === "INVSTMTRS") {
        counters[c.name] = (counters[c.name] ?? 0) + 1;
        if (c.name === "INVSTMTRS") {
          file_unparsed.push({
            raw: body.slice(c.start, c.end).trim(),
            reason: "investment statements are not supported",
            location: `INVSTMTRS #${counters[c.name]}`,
          });
        } else {
          bankOrCard++;
          const s = parseStatement(body, c, c.name === "CCSTMTRS", counters[c.name], file_unparsed);
          if (s) statements.push(s);
        }
      } else {
        visit(c);
      }
    }
  };
  visit(root);
  if (bankOrCard === 0) {
    throw new StatementParseError("No bank or credit-card statement was found in the OFX file.");
  }
  if (statements.length === 0) {
    throw new StatementParseError("No readable statement was found in the OFX file.");
  }
  return { format: "ofx", statements, file_unparsed };
}
