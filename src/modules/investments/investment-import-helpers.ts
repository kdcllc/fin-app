/**
 * Pure helpers of the investment import review: file kind by extension, scaled-number display and
 * entry, account choices, and the multi-account notes of an OFX file. No SQL, no I/O.
 */
import {
  IMPORT_QUANTITY_SCALE,
  parseScaledDecimal,
  type GnucashBook,
  type LedgerAccount,
  type UnparsedItem,
} from "../../core";

export type InvestmentSourceKind = "ofx" | "csv" | "gnucash";

const GNUCASH_EXTENSIONS: ReadonlySet<string> = new Set(["gnucash", "sqlite", "db", "sql", "xml"]);

export function extensionOf(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

export function baseNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Which source a chosen file is, by extension; null for anything else. */
export function sourceKindOf(path: string): InvestmentSourceKind | null {
  const ext = extensionOf(path);
  if (ext === "ofx" || ext === "qfx") return "ofx";
  if (ext === "csv") return "csv";
  return GNUCASH_EXTENSIONS.has(ext) ? "gnucash" : null;
}

/** A signed scaled integer string (1_000_000 = 1) as plain decimal text, such as "-12.5". */
export function formatScaled(scaled: string): string {
  if (!/^-?\d+$/.test(scaled)) return scaled;
  const value = BigInt(scaled);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = BigInt(IMPORT_QUANTITY_SCALE);
  const whole = (abs / scale).toString();
  const fraction = (abs % scale).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/** Positive share quantity text ("12.5") as a scaled integer string; null when not a positive number. */
export function parseQuantityInput(text: string): string | null {
  const scaled = parseScaledDecimal(text);
  return scaled !== null && BigInt(scaled) > 0n ? scaled : null;
}

/** Dollar text ("1,234.56") as integer cents; null when not a number >= 0. No floats. */
export function parseCentsInput(text: string): number | null {
  const scaled = parseScaledDecimal(text, 100);
  if (scaled === null) return null;
  const n = Number(scaled);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export interface AccountChoice {
  id: number;
  path: string;
}

/**
 * Accounts a cash side can land in: open, non-placeholder accounts outside the chosen brokerage,
 * named by their full path, sorted by path.
 */
export function accountChoices(
  accounts: readonly LedgerAccount[],
  brokerageId: number | null,
): AccountChoice[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const pathOf = (account: LedgerAccount): { path: string; underBrokerage: boolean } => {
    const names: string[] = [];
    let under = false;
    for (let cur: LedgerAccount | undefined = account; cur !== undefined;) {
      if (cur.id === brokerageId) under = true;
      names.unshift(cur.name);
      cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
    }
    return { path: names.join(":"), underBrokerage: under };
  };
  return accounts
    .filter((a) => !a.placeholder && !a.archived)
    .map((a) => ({ id: a.id, ...pathOf(a) }))
    .filter((a) => !a.underBrokerage)
    .map(({ id, path }) => ({ id, path }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The accounts an OFX file named after its first (task 02 notes them as "account ending XXXX
 * differs from YYYY"), last 4 only.
 */
export function otherAccountNotes(unparsed: readonly UnparsedItem[]): string[] {
  const found: string[] = [];
  for (const item of unparsed) {
    const match = /account ending (\S+) differs from/.exec(item.content);
    if (match !== null && !found.includes(match[1])) found.push(match[1]);
  }
  return found;
}

/** The book's own currency: the most used currency of its accounts (ties by name). */
export function bookCurrencyOf(book: GnucashBook): string {
  const counts = new Map<string, number>();
  for (const account of book.accounts) {
    if (account.commodity_namespace !== "CURRENCY") continue;
    counts.set(account.commodity_mnemonic, (counts.get(account.commodity_mnemonic) ?? 0) + 1);
  }
  let best = "USD";
  let bestCount = 0;
  for (const [mnemonic, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (count > bestCount) {
      best = mnemonic;
      bestCount = count;
    }
  }
  return best;
}
