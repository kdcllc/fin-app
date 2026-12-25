/**
 * TXF (tax exchange format) v042 export built from accounts' effective tax lines.
 * Money is integer cents; amounts are formatted with string/integer arithmetic only.
 *
 * Reference: GnuCash 5.9 `gnucash/report/reports/locale-specific/us/taxtxf.scm`
 * (https://github.com/Gnucash/gnucash/blob/5.9/gnucash/report/reports/locale-specific/us/taxtxf.scm).
 */
import type { Repositories } from "./index";
import { resolveEffectiveTaxLines } from "./repositories/tax-lines";
import type { TxfExportOptions, TxfExportResult } from "./txf-types";

const CRLF = "\r\n";
/** Application-name field of the `A` header line (Cargo.toml / tauri.conf.json app version). */
const APP_HEADER = "fin-app 0.9.0";

/** Cents -> `-1234.56` / `1234.56` / `0.00`. */
export function formatTxfAmount(cents: number): string {
  const abs = Math.abs(Math.trunc(cents));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${cents < 0 && abs !== 0 ? "-" : ""}${whole}.${frac}`;
}

/** ISO `YYYY-MM-DD` (or a longer ISO timestamp) -> `MM/DD/YYYY`. */
function toTxfDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) throw new Error(`Invalid date: ${iso}`);
  return `${m[2]}/${m[3]}/${m[1]}`;
}

/** TXF is line/record oriented: CR, LF and the `^` record terminator must not appear in text. */
function cleanText(text: string | null | undefined): string {
  return (text ?? "").replace(/[\r\n^]/g, "");
}

/**
 * Sign convention, as in taxtxf.scm lines 506-510 ("in txf output, income is positive;
 * expense negative; liabilities are positive, assets are negative; essentially, just
 * reverse signs on dr's & cr's"): amount = -(debit-positive sum). Income kinds (credits)
 * export positive; deduction / expense kinds (debits) export negative.
 */
function exportCents(debitPositiveCents: number): number {
  return debitPositiveCents === 0 ? 0 : -debitPositiveCents;
}

/** The TXF header records (`V`, `A`, `D`, `^`), without line terminators. */
export function txfHeaderLines(generatedOn: string): string[] {
  return ["V042", `A${APP_HEADER}`, `D${toTxfDate(generatedOn)}`, "^"];
}

/** One summary record (`TS`) for a TXF code; `amountCents` is already export-signed. */
export function txfSummaryRecord(txfCode: string, amountCents: number): string[] {
  return ["TS", `N${txfCode}`, "C1", "L1", `$${formatTxfAmount(amountCents)}`, "^"];
}

/** Joins records with CRLF and the closing terminator. */
export function joinTxfLines(lines: string[]): string {
  return lines.join(CRLF) + CRLF;
}

interface TaxSplit {
  date: string;
  cents: number; // debit-positive
  payee: string;
  memo: string;
}

async function loadTaxAccounts(repos: Repositories) {
  // Category rules live in the Business module; a book without it has none.
  const hasBusiness = (await repos.moduleSchema.version("business")) !== null;
  const [accounts, mappings, lines, rules, businesses] = await Promise.all([
    repos.ledger.listAccounts(),
    repos.taxLines.listMappings(),
    repos.taxLines.list({ includeArchived: true }),
    hasBusiness ? repos.businessFinance.listCategoryRules() : Promise.resolve([]),
    repos.businesses.listBusinesses(true),
  ]);
  const tree = accounts.map((a) => ({ id: a.id, parentId: a.parent_id }));
  const effective = resolveEffectiveTaxLines(tree, mappings);
  // A business that files its own return is not on the owner's Schedule C.
  const ownReturn = new Set(
    businesses.filter((b) => (b.tax_treatment ?? "schedule_c") !== "schedule_c").map((b) => b.id),
  );
  const scheduleC = new Set(lines.filter((l) => l.code.startsWith("SCH_C_")).map((l) => l.id));
  const owners = resolveEffectiveTaxLines(
    tree,
    rules.map((r) => ({ accountId: r.account_id, taxLineId: r.business_id ?? 0 })),
  );
  for (const [accountId, lineId] of effective) {
    if (lineId !== null && scheduleC.has(lineId) && ownReturn.has(owners.get(accountId) ?? 0)) {
      effective.set(accountId, null);
    }
  }
  return { effective, lines };
}

export async function buildTxfExport(
  repos: Repositories,
  options: TxfExportOptions,
): Promise<TxfExportResult> {
  const { tax_year, mode, generated_on } = options;
  const { effective, lines } = await loadTaxAccounts(repos);
  const from = `${tax_year}-01-01`;
  const to = `${tax_year}-12-31`;

  const accountsByLine = new Map<number, number[]>();
  for (const [accountId, lineId] of effective) {
    if (lineId === null) continue;
    const list = accountsByLine.get(lineId) ?? [];
    list.push(accountId);
    accountsByLine.set(lineId, list);
  }

  const payeeNames = new Map<number, string>();
  async function payeeName(id: number | null): Promise<string> {
    if (id === null) return "";
    if (!payeeNames.has(id)) payeeNames.set(id, (await repos.payees.get(id))?.name ?? "");
    return payeeNames.get(id) ?? "";
  }

  const skipped: TxfExportResult["skipped"] = [];
  const totals: Record<string, number> = {};
  const out: string[] = txfHeaderLines(generated_on);
  let records = 0;

  for (const line of lines) {
    if (line.archived) continue;
    const accountIds = accountsByLine.get(line.id);
    if (!accountIds || accountIds.length === 0) continue;
    if (line.txfCode === null) {
      skipped.push({ tax_line_code: line.code, reason: "no TXF code" });
      continue;
    }
    if (line.kind === "info") {
      // GnuCash's txf.scm has no informational (HSA) codes to export; never emit them.
      skipped.push({ tax_line_code: line.code, reason: "informational" });
      continue;
    }

    const splits: TaxSplit[] = [];
    for (const accountId of accountIds) {
      const rows = await repos.ledger.listSplitsForAccount(accountId, { from, to });
      for (const r of rows) {
        splits.push({
          date: r.date,
          cents: r.amount_cents,
          payee: await payeeName(r.payee_id),
          memo: r.split_memo ?? r.transaction_memo ?? "",
        });
      }
    }
    if (splits.length === 0) continue;
    splits.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    const sum = splits.reduce((acc, s) => acc + s.cents, 0);
    // GnuCash taxtxf.scm:459-460 skips zero-valued amounts (gnc-numeric-zero-p account-value):
    // no summary record or total for a zero-sum line, and no detail record for a zero split.
    if (sum !== 0) totals[line.code] = exportCents(sum);

    if (mode === "summary") {
      if (sum === 0) continue;
      // taxtxf.scm format 1 summary record: T, N, C, L, $ (lines 535-585).
      out.push(...txfSummaryRecord(line.txfCode, totals[line.code]));
      records += 1;
    } else {
      // taxtxf.scm format 6 detail record: T, N, C, L, D, $, P, X.
      for (const s of splits) {
        if (s.cents === 0) continue;
        out.push(
          "TD",
          `N${line.txfCode}`,
          "C1",
          "L1",
          `D${toTxfDate(s.date)}`,
          `$${formatTxfAmount(exportCents(s.cents))}`,
          `P${cleanText(s.payee)}`,
          `X${cleanText(s.memo)}`,
          "^",
        );
        records += 1;
      }
    }
  }

  return {
    text: joinTxfLines(out),
    records,
    skipped,
    total_cents_by_code: totals,
  };
}

/** Years with splits in tax-mapped accounts, newest first. */
export async function listTxfTaxYears(repos: Repositories): Promise<number[]> {
  const { effective, lines } = await loadTaxAccounts(repos);
  // Informational lines are never exported, so they must not offer a year (F36).
  const coded = new Set(
    lines.filter((l) => !l.archived && l.txfCode !== null && l.kind !== "info").map((l) => l.id),
  );
  const years = new Set<number>();
  for (const [accountId, lineId] of effective) {
    if (lineId === null || !coded.has(lineId)) continue;
    for (const r of await repos.ledger.listSplitsForAccount(accountId)) {
      years.add(Number(r.date.slice(0, 4)));
    }
  }
  return [...years].sort((a, b) => b - a);
}
