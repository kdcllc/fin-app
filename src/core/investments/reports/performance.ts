/** Performance (XIRR) report: money-weighted annual return per brokerage and overall. */
import type { Repositories } from "../../index";
import { localToday } from "../../local-date";
import { valueHoldingsAt } from "./valuation";
import type {
  PerformancePeriod,
  PerformanceReport,
  PerformanceRow,
  ReportFlag,
  ValuedHolding,
} from "./types";

const DAY_MS = 86_400_000;
const MIN_DAYS = 30;
const LOW = -0.9999;
const HIGH = 10;
const TOLERANCE = 1e-10;
const MAX_ITERATIONS = 100;

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10);
}

function minusYears(date: string, years: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  const month = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  // Feb 29 minus whole years lands on Mar 1: step back to the last day of February.
  if (d.getUTCMonth() !== month) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

export interface XirrResult {
  rate: number | null;
  /** Why `rate` is null: flows lack both signs (or one day), or the solver failed. */
  reason?: "no_sign_change" | "did_not_converge";
  /** True when the dated flows change sign more than once, so other rates may also fit. */
  multipleRates: boolean;
}

/** Number of sign changes in the flows, taken in date order (same-day flows netted). */
function signChanges(flows: { date: string; cents: number }[]): number {
  const byDate = new Map<string, number>();
  for (const f of flows) byDate.set(f.date, (byDate.get(f.date) ?? 0) + f.cents);
  const signs = [...byDate]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, c]) => Math.sign(c))
    .filter((x) => x !== 0);
  let changes = 0;
  for (let i = 1; i < signs.length; i++) if (signs[i] !== signs[i - 1]) changes += 1;
  return changes;
}

/** XIRR with the reason a rate is missing and whether several rates could fit. */
export function xirrDetailed(flows: { date: string; cents: number }[]): XirrResult {
  const items = flows.filter((f) => f.cents !== 0);
  const multipleRates = signChanges(items) > 1;
  const none: XirrResult = { rate: null, reason: "no_sign_change", multipleRates };
  if (!items.some((f) => f.cents > 0) || !items.some((f) => f.cents < 0)) return none;
  const days = items.map((f) => dayNumber(f.date));
  const first = Math.min(...days);
  if (Math.max(...days) === first) return none;
  const t = days.map((d) => (d - first) / 365);
  const amounts = items.map((f) => f.cents);
  const failed: XirrResult = { rate: null, reason: "did_not_converge", multipleRates };

  const value = (r: number): number => {
    let sum = 0;
    for (let i = 0; i < amounts.length; i++) sum += amounts[i] * Math.pow(1 + r, -t[i]);
    return sum;
  };
  const slope = (r: number): number => {
    let sum = 0;
    for (let i = 0; i < amounts.length; i++) {
      sum += -t[i] * amounts[i] * Math.pow(1 + r, -t[i] - 1);
    }
    return sum;
  };

  // Newton's method from 10%; accepted only when it converges inside the bracket.
  let r = 0.1;
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const d = slope(r);
    if (!Number.isFinite(d) || d === 0) break;
    const next = r - value(r) / d;
    if (!Number.isFinite(next) || next <= LOW || next >= HIGH) break;
    if (Math.abs(next - r) < TOLERANCE) return { rate: next, multipleRates };
    r = next;
  }

  // Bisection fallback on [LOW, HIGH].
  let lo = LOW;
  let hi = HIGH;
  let fLo = value(lo);
  const fHi = value(hi);
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || fLo * fHi > 0) return failed;
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const mid = (lo + hi) / 2;
    const fMid = value(mid);
    if (fMid === 0 || (hi - lo) / 2 < TOLERANCE) return { rate: mid, multipleRates };
    if (fLo * fMid < 0) hi = mid;
    else {
      lo = mid;
      fLo = fMid;
    }
  }
  return failed;
}

/** Annualized money-weighted return of dated flows (cents, signed), or null when undefined. */
export function xirr(flows: { date: string; cents: number }[]): number | null {
  return xirrDetailed(flows).rate;
}

interface Flow {
  date: string;
  /** Brokerage-signed cents: positive is money moved into the brokerage. */
  cents: number;
}

function sumValues(rows: ValuedHolding[]): number {
  return rows.reduce((sum, r) => sum + r.valueCents, 0);
}

function buildRow(
  scope: number | "all",
  period: PerformancePeriod,
  today: string,
  start: string | null,
  startValue: number,
  endValue: number,
  rawFlows: Flow[],
): PerformanceRow {
  // Sum per date so a transfer between two brokerages nets to zero for scope "all".
  const byDate = new Map<string, number>();
  for (const f of rawFlows) byDate.set(f.date, (byDate.get(f.date) ?? 0) + f.cents);
  const flows = [...byDate].filter(([, c]) => c !== 0).map(([date, cents]) => ({ date, cents }));
  const net = flows.reduce((sum, f) => sum + f.cents, 0);
  const row: PerformanceRow = {
    scope,
    period,
    start_value_cents: startValue,
    end_value_cents: endValue,
    net_flows_cents: net,
    xirr: null,
  };
  if (flows.length === 0 && startValue === 0 && endValue === 0) {
    row.reason = "no activity";
    return row;
  }
  const dated: { date: string; cents: number }[] = [];
  if (start !== null && startValue !== 0) dated.push({ date: start, cents: -startValue });
  for (const f of flows) dated.push({ date: f.date, cents: -f.cents });
  dated.push({ date: today, cents: endValue });
  const earliest = dated.reduce((min, f) => (f.date < min ? f.date : min), today);
  if (dayNumber(today) - dayNumber(earliest) < MIN_DAYS) {
    row.reason = "under 30 days";
    return row;
  }
  const result = xirrDetailed(dated);
  if (result.multipleRates) row.note = "multiple_rates_possible";
  if (result.rate === null) {
    row.reason = result.reason === "did_not_converge" ? "did_not_converge" : "no_sign_change";
  } else row.xirr = result.rate;
  return row;
}

export async function performance(
  repos: Repositories,
  opts: { period: PerformancePeriod; today?: string },
): Promise<PerformanceReport> {
  const { period } = opts;
  const today = opts.today ?? localToday();
  const brokerageIds = (await repos.investmentAccounts.list()).map((b) => b.account_id);

  let start: string | null = null;
  if (period === "ytd") start = `${today.slice(0, 4)}-01-01`;
  else if (period === "1y") start = minusYears(today, 1);
  else if (period === "3y") start = minusYears(today, 3);

  // "all" starts from zero: the first deposit is itself a flow, so no opening value.
  const flowRows = await repos.investmentReports.brokerageCashFlows({
    brokerageIds,
    from: start === null ? "0000-01-01" : addDays(start, 1),
    to: today,
  });
  // Rule (IR-F16): "all" counts only what sits under a brokerage. A holding with no brokerage
  // has no cash flows in this report, so including its value would inflate XIRR; it is left
  // out of both the values and the flags.
  const brokerageSet = new Set(brokerageIds);
  const underBrokerage = (rows: ValuedHolding[]) =>
    rows.filter((r) => r.brokerageId !== null && brokerageSet.has(r.brokerageId));
  const startValued = start === null ? [] : underBrokerage(await valueHoldingsAt(repos, start));
  const endValued = underBrokerage(await valueHoldingsAt(repos, today));

  const flags: ReportFlag[] = [];
  const seen = new Set<string>();
  const collect = (rows: ValuedHolding[], date: string) => {
    for (const r of rows) {
      if (r.quantity === 0 || r.flag === "priced") continue;
      const key = `${r.accountId}|${date}`;
      if (seen.has(key)) continue;
      seen.add(key);
      flags.push({
        accountId: r.accountId,
        accountName: r.accountName,
        date,
        flag: r.flag,
        priceDate: r.priceDate,
      });
    }
  };
  collect(endValued, today);
  if (start !== null) collect(startValued, start);

  const rows: PerformanceRow[] = [];
  for (const id of brokerageIds) {
    const flows = flowRows.filter((f) => f.brokerage_id === id);
    const begin = startValued.filter((v) => v.brokerageId === id);
    const end = endValued.filter((v) => v.brokerageId === id);
    rows.push(buildRow(id, period, today, start, sumValues(begin), sumValues(end), flows));
  }
  rows.push(
    buildRow("all", period, today, start, sumValues(startValued), sumValues(endValued), flowRows),
  );
  return { rows, flags };
}
