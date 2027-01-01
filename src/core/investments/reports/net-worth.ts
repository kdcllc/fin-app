/** Net worth over time: ledger balances with holding accounts replaced by market value. */
import type { Repositories } from "../../index";
import { naturalBalance } from "../../ledger";
import { ValidationError } from "../../errors";
import { valueHoldingsOverDates } from "./valuation";
import type { NetWorthPoint, NetWorthReport, ReportFlag } from "./types";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Month-end dates for `months` months ending with endDate's month; the last is endDate itself. */
export function netWorthDates(months: number, endDate: string): string[] {
  const year = Number(endDate.slice(0, 4));
  const month = Number(endDate.slice(5, 7));
  const out: string[] = [];
  for (let i = months - 1; i >= 1; i--) {
    const index = year * 12 + (month - 1) - i;
    const y = Math.floor(index / 12);
    const m = (index % 12) + 1;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    out.push(`${y}-${pad(m)}-${pad(lastDay)}`);
  }
  out.push(endDate);
  return out;
}

function isIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (m === null) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

export async function netWorth(
  repos: Repositories,
  opts: { months?: number; endDate?: string },
): Promise<NetWorthReport> {
  const months = Math.max(1, Math.floor(opts.months ?? 24));
  const endDate = opts.endDate ?? todayIso();
  if (!isIsoDate(endDate)) throw new ValidationError("End date must be a valid date (YYYY-MM-DD).");
  const dates = netWorthDates(months, endDate);
  const accounts = await repos.ledger.listAccounts();
  const balances = new Map<string, number>();
  for (const row of await repos.investmentReports.accountBalancesAt(dates)) {
    balances.set(`${row.account_id}|${row.date}`, row.balance_cents);
  }

  // One cumulative read values every date (no per-date lot replay).
  const valuedByDate = await valueHoldingsOverDates(repos, dates);
  const points: NetWorthPoint[] = [];
  const flags: ReportFlag[] = [];
  for (const date of dates) {
    let assets = 0;
    let liabilities = 0;
    for (const account of accounts) {
      if (account.type !== "ASSET" && account.type !== "LIABILITY") continue;
      // Holding accounts are valued at market below, never at their ledger cost.
      if (account.commodity_id !== undefined && account.commodity_id !== null) continue;
      const raw = balances.get(`${account.id}|${date}`) ?? 0;
      const natural = naturalBalance(account.type, raw);
      if (account.type === "ASSET") assets += natural;
      else liabilities += natural;
    }
    let flagged = 0;
    for (const h of valuedByDate.get(date) ?? []) {
      assets += h.valueCents;
      if (h.flag !== "priced" && h.quantity !== 0) {
        flagged += 1;
        flags.push({
          accountId: h.accountId,
          accountName: h.accountName,
          date,
          flag: h.flag,
          priceDate: h.priceDate,
        });
      }
    }
    points.push({
      date,
      assets_cents: assets,
      liabilities_cents: liabilities,
      net_cents: assets - liabilities,
      flagged,
    });
  }
  return { points, flags };
}
