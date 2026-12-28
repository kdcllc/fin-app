/** Allocation at a date by asset type and by tax treatment (basis points, largest remainder). */
import type { Repositories } from "../../index";
import { valueHoldingsAt } from "./valuation";
import type { AllocationReport, ReportFlag, Slice } from "./types";

/** Slices in descending value order whose basis points sum to exactly 10000. */
function slices(values: Map<string, number>, total: number): Slice[] {
  if (total <= 0) return [];
  const entries = [...values.entries()]
    .filter(([, v]) => v !== 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const parts = entries.map(([key, value]) => {
    const exact = (value * 10000) / total;
    return { key, value, bp: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = 10000 - parts.reduce((s, p) => s + p.bp, 0);
  const byRest = [...parts].sort((a, b) => b.rest - a.rest);
  for (let i = 0; left > 0 && byRest.length > 0; i = (i + 1) % byRest.length, left--) {
    byRest[i]!.bp += 1;
  }
  return parts.map((p) => ({ key: p.key, value_cents: p.value, percent_bp: p.bp }));
}

export async function allocation(
  repos: Repositories,
  opts: { date: string },
): Promise<AllocationReport> {
  const rows = await valueHoldingsAt(repos, opts.date);
  const byType = new Map<string, number>();
  const byTax = new Map<string, number>();
  const flags: ReportFlag[] = [];
  let total = 0;
  for (const h of rows) {
    total += h.valueCents;
    byType.set(h.assetType, (byType.get(h.assetType) ?? 0) + h.valueCents);
    byTax.set(h.taxTreatment, (byTax.get(h.taxTreatment) ?? 0) + h.valueCents);
    if (h.commodity !== null && h.flag !== "priced" && h.quantity !== 0) {
      flags.push({
        accountId: h.accountId,
        accountName: h.accountName,
        date: opts.date,
        flag: h.flag,
        priceDate: h.priceDate,
      });
    }
  }
  return {
    date: opts.date,
    total_cents: total,
    byAssetType: slices(byType, total),
    byTaxTreatment: slices(byTax, total),
    flags,
  };
}
