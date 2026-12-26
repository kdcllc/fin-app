/**
 * QIF writer (GnuCash-importable). Pure: selection in, text out.
 *
 * Layout: `!Option:AutoSwitch`, the `!Account` list, `!Clear:AutoSwitch`, a `!Type:Cat` list of
 * the income/expense categories used, then one `!Account` + `!Type:<kind>` block per account that
 * has transactions. Lines end with LF; no header comment (QIF does not allow one).
 *
 * - Dates are `MM/DD/YYYY` (accepted by GnuCash).
 * - Account types: bank -> Bank, cash -> Cash, credit_card -> CCard, other_asset -> Oth A,
 *   other_liability and equity -> Oth L (equity is written as an account block).
 * - Income and expense accounts are categories (full ":" path), never account blocks.
 * - A transaction is written once, in the register account (any non-income/expense account) whose
 *   name sorts first among its splits, so a transfer between two accounts is not doubled: GnuCash
 *   builds the other side from `L[Other Account]`.
 * - `T` is the sum of that account's splits in the ledger's sign (money in positive; for a card a
 *   charge is negative). With one counter-account the `L` line names it (`[Name]` for an account,
 *   the plain path for a category). With several, `S`/`E`/`$` lines follow: `$` has the sign of
 *   `T`'s direction (counter split amount negated) and the `$` amounts sum exactly to `T`
 *   (checked; an unbalanced transaction throws).
 * - A transaction with no register account (only income/expense splits) cannot be a QIF
 *   transaction; it is left out and counted in `notes`.
 */
import { formatCents, formatUsDate, singleLine } from "./money";
import type { ExportAccount, ExportAccountKind, ExportSelection, ExportTransaction } from "./types";

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface QifOptions {}

export interface QifResult {
  text: string;
  notes: string[];
}

const QIF_TYPE: Record<ExportAccountKind, string | null> = {
  bank: "Bank",
  cash: "Cash",
  credit_card: "CCard",
  other_asset: "Oth A",
  other_liability: "Oth L",
  equity: "Oth L",
  income: null,
  expense: null,
};

function isCategory(a: ExportAccount): boolean {
  return a.kind === "income" || a.kind === "expense";
}

export function toQif(selection: ExportSelection, opts: QifOptions = {}): QifResult {
  void opts;
  const byId = new Map(selection.accounts.map((a) => [a.id, a]));
  const registers = selection.accounts.filter((a) => !isCategory(a));
  const categories = selection.accounts.filter(isCategory);
  const lines: string[] = [];
  const notes: string[] = [];

  lines.push("!Option:AutoSwitch", "!Account");
  for (const a of registers) lines.push(`N${singleLine(a.name)}`, `T${QIF_TYPE[a.kind]}`, "^");
  lines.push("!Clear:AutoSwitch", "!Type:Cat");
  for (const c of categories) {
    lines.push(`N${singleLine(c.name)}`, c.kind === "income" ? "I" : "E", "^");
  }

  // Group transactions under their home register account.
  const home = new Map<number, ExportTransaction[]>();
  let unplaced = 0;
  for (const tx of selection.transactions) {
    const regIds = tx.splits
      .map((s) => byId.get(s.accountId))
      .filter((a): a is ExportAccount => !!a && !isCategory(a))
      .sort((x, y) => x.name.localeCompare(y.name) || x.id - y.id);
    if (regIds.length === 0) {
      unplaced++;
      continue;
    }
    const list = home.get(regIds[0].id);
    if (list) list.push(tx);
    else home.set(regIds[0].id, [tx]);
  }
  if (unplaced > 0) {
    notes.push(
      `${unplaced} transaction(s) between income or expense categories only could not be written to QIF.`,
    );
  }

  for (const a of registers) {
    const txs = home.get(a.id);
    if (!txs?.length) continue;
    lines.push("!Account", `N${singleLine(a.name)}`, `T${QIF_TYPE[a.kind]}`, "^");
    lines.push(`!Type:${QIF_TYPE[a.kind]}`);
    for (const tx of txs) writeTransaction(lines, tx, a.id, byId);
  }
  return { text: lines.join("\n") + "\n", notes };
}

function writeTransaction(
  lines: string[],
  tx: ExportTransaction,
  homeId: number,
  byId: Map<number, ExportAccount>,
): void {
  const mine = tx.splits.filter((s) => s.accountId === homeId);
  const others = tx.splits.filter((s) => s.accountId !== homeId);
  const total = mine.reduce((sum, s) => sum + s.amountCents, 0);
  const counter = others.reduce((sum, s) => sum - s.amountCents, 0);
  if (others.length > 0 && counter !== total) {
    throw new Error(`Transaction ${tx.id} does not balance; cannot write QIF.`);
  }
  const label = (id: number): string => {
    const a = byId.get(id);
    const name = singleLine(a?.name ?? `Account ${id}`);
    return a && !isCategory(a) ? `[${name}]` : name;
  };
  lines.push(`D${formatUsDate(tx.date)}`, `T${formatCents(total)}`);
  if (tx.payee) lines.push(`P${singleLine(tx.payee)}`);
  if (tx.memo) lines.push(`M${singleLine(tx.memo)}`);
  if (tx.checkNumber) lines.push(`N${singleLine(tx.checkNumber)}`);
  if (others.length === 1) {
    lines.push(`L${label(others[0].accountId)}`);
  } else if (others.length > 1) {
    let sum = 0;
    for (const s of others) {
      const amount = -s.amountCents;
      sum += amount;
      lines.push(`S${label(s.accountId)}`);
      if (s.memo) lines.push(`E${singleLine(s.memo)}`);
      lines.push(`$${formatCents(amount)}`);
    }
    if (sum !== total) throw new Error(`Split amounts of transaction ${tx.id} do not sum to T.`);
  }
  lines.push("^");
}
