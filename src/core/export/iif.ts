/**
 * IIF writer (QuickBooks Desktop). Pure: selection in, text out. Tab-delimited, CRLF line endings.
 *
 * Layout: `!ACCNT` header and rows (parents of ":" paths are added so QuickBooks finds them),
 * then module list blocks (`extra.lists`, e.g. `!CUST`), then `!TRNS`/`!SPL`/`!ENDTRNS` headers
 * and per transaction one TRNS row, its SPL rows and `ENDTRNS`.
 *
 * - ACCNTTYPE: bank and cash -> BANK, credit_card -> CCARD, other_asset -> OCASSET,
 *   other_liability -> OCLIAB, equity -> EQUITY, income -> INC, expense -> EXP. FIXASSET, LTLIAB,
 *   AR and AP are not used: the book has no such distinction.
 * - Amounts keep the ledger's debit-positive sign; every TRNS+SPL group sums to exactly 0 cents
 *   (checked; an unbalanced transaction throws). The TRNS row is the register (non-income/expense)
 *   split whose account name sorts first.
 * - TRNSTYPE: CHECK when there is a check number and the TRNS split takes money out of a bank or
 *   cash account; DEPOSIT when it puts money into a bank account with no check number; otherwise
 *   GENERAL JOURNAL. DOCNUM is the check number, NAME the payee.
 * - Where accounts under a parent map to different types, they are not nested: the parent and
 *   child segments are joined as "Assets - House" (see the flattening block), with a note.
 * - Dates are `MM/DD/YYYY`. Tabs, line breaks are replaced by a space and double quotes by single
 *   quotes in every field.
 * - Encoding: UTF-8. QuickBooks Desktop often reads IIF as ANSI, so `notes` carries a warning when
 *   any non-ASCII character is present.
 */
import { formatCents, formatUsDate, hasNonAscii, singleLine } from "./money";
import type {
  ExportAccount,
  ExportAccountKind,
  ExportSelection,
  ExportTransaction,
  IifExtraBlocks,
} from "./types";

export interface IifResult {
  text: string;
  notes: string[];
}

export const IIF_ENCODING_NOTE =
  "Names with accents may not import correctly in QuickBooks Desktop.";

const IIF_TYPE: Record<ExportAccountKind, string> = {
  bank: "BANK",
  cash: "BANK",
  credit_card: "CCARD",
  other_asset: "OCASSET",
  other_liability: "OCLIAB",
  equity: "EQUITY",
  income: "INC",
  expense: "EXP",
};

function field(value: string | number | null | undefined): string {
  return singleLine(value === null || value === undefined ? "" : String(value)).replace(/"/g, "'");
}

function isCategory(a: ExportAccount): boolean {
  return a.kind === "income" || a.kind === "expense";
}

export function toIif(selection: ExportSelection, extra?: IifExtraBlocks): IifResult {
  const rows: string[] = [];
  const row = (cells: (string | number | null | undefined)[]) =>
    rows.push(cells.map(field).join("\t"));
  const byId = new Map(selection.accounts.map((a) => [a.id, a]));

  // QuickBooks needs a subaccount to have its parent's type. Where the accounts under a path
  // prefix map to different types, the prefix is not nested: the prefix and the next segment are
  // joined into one top-level name with " - " (Assets:House -> "Assets - House"); deeper
  // segments stay nested. The same mapped name is used in the ACCNT, TRNS and SPL rows.
  const typesUnder = new Map<string, Set<string>>();
  for (const a of selection.accounts) {
    const parts = a.name.split(":");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join(":");
      const set = typesUnder.get(prefix) ?? new Set<string>();
      set.add(IIF_TYPE[a.kind]);
      typesUnder.set(prefix, set);
    }
  }
  let flattened = false;
  const mapped = new Map<number, string>();
  for (const a of selection.accounts) {
    const parts = a.name.split(":");
    let k = 0;
    for (let i = 1; i < parts.length; i++) {
      if ((typesUnder.get(parts.slice(0, i).join(":"))?.size ?? 0) > 1) k = i;
    }
    if (k === 0) {
      mapped.set(a.id, a.name);
    } else {
      flattened = true;
      mapped.set(a.id, [parts.slice(0, k + 1).join(" - "), ...parts.slice(k + 1)].join(":"));
    }
  }

  // Accounts, with missing parents (typed like their first child).
  const typed = new Map<string, string>();
  for (const a of selection.accounts) typed.set(mapped.get(a.id)!, IIF_TYPE[a.kind]);
  for (const a of selection.accounts) {
    const parts = mapped.get(a.id)!.split(":");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join(":");
      if (!typed.has(parent)) typed.set(parent, IIF_TYPE[a.kind]);
    }
  }
  row(["!ACCNT", "NAME", "ACCNTTYPE"]);
  for (const name of [...typed.keys()].sort((x, y) => x.localeCompare(y))) {
    row(["ACCNT", name, typed.get(name)]);
  }

  for (const block of extra?.lists ?? []) {
    const head = block.header.slice();
    if (head.length > 0 && !head[0].startsWith("!")) head[0] = `!${head[0]}`;
    row(head);
    for (const r of block.rows) row(r);
  }

  row(["!TRNS", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "NAME"]);
  row(["!SPL", "TRNSTYPE", "DATE", "ACCNT", "AMOUNT", "DOCNUM", "MEMO", "NAME"]);
  rows.push("!ENDTRNS");

  for (const tx of selection.transactions) writeTransaction(row, rows, tx, byId, mapped);

  const text = rows.join("\r\n") + "\r\n";
  const notes = [...(extra?.notes ?? [])];
  if (flattened) {
    notes.push(
      "Some accounts were written without their parent because QuickBooks needs a subaccount to have its parent's type.",
    );
  }
  if (hasNonAscii(text)) notes.push(IIF_ENCODING_NOTE);
  return { text, notes };
}

function writeTransaction(
  row: (cells: (string | number | null | undefined)[]) => void,
  rows: string[],
  tx: ExportTransaction,
  byId: Map<number, ExportAccount>,
  mapped: Map<number, string>,
): void {
  if (tx.splits.length === 0) return;
  const total = tx.splits.reduce((sum, s) => sum + s.amountCents, 0);
  if (total !== 0) throw new Error(`Transaction ${tx.id} does not balance; cannot write IIF.`);
  const nameOf = (id: number) => mapped.get(id) ?? `Account ${id}`;
  const rank = (id: number) => (byId.get(id) && isCategory(byId.get(id)!) ? 1 : 0);
  const ordered = tx.splits
    .map((s, i) => ({ s, i }))
    .sort(
      (x, y) =>
        rank(x.s.accountId) - rank(y.s.accountId) ||
        (rank(x.s.accountId) === 0
          ? nameOf(x.s.accountId).localeCompare(nameOf(y.s.accountId))
          : 0) ||
        x.i - y.i,
    )
    .map((o) => o.s);
  const lead = ordered[0];
  const leadKind = byId.get(lead.accountId)?.kind;
  let type = "GENERAL JOURNAL";
  if (tx.checkNumber && lead.amountCents < 0 && (leadKind === "bank" || leadKind === "cash")) {
    type = "CHECK";
  } else if (!tx.checkNumber && lead.amountCents > 0 && leadKind === "bank") {
    type = "DEPOSIT";
  }
  const date = formatUsDate(tx.date);
  ordered.forEach((s, i) => {
    row([
      i === 0 ? "TRNS" : "SPL",
      type,
      date,
      nameOf(s.accountId),
      formatCents(s.amountCents),
      tx.checkNumber ?? "",
      i === 0 ? (tx.memo ?? s.memo) : (s.memo ?? tx.memo),
      tx.payee,
    ]);
  });
  rows.push("ENDTRNS");
}
