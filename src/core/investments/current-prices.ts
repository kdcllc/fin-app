/**
 * Current prices read model (goal investments-polish, task 01): the latest saved price, the
 * previous one and the change for every held security and the four metal spots. Read-only;
 * price math is BigInt (integer, scaled like the price). Spot commodities are created by
 * `refreshPrices(..., { writable: true })` or `ensureMetalSpot`, never here.
 */
import type { Repositories } from "../index";
import { holdings } from "./investments";
import type { Commodity, CommodityKind, Price, PriceSource } from "./investment-types";
import { METALS, SPOT_SYMBOLS, type Metal } from "./metal-types";
import { spotCommodity } from "./metal-valuation";
import { divRoundHalfAway } from "../money-math";
import { isLivePriceSource } from "./price-refresh";

export interface CurrentPriceRow {
  /** Spot rows (tracked or not): `metal:<gold|silver|platinum|palladium>`; securities: `commodity:<id>`. */
  key: string;
  /** Null = the metal spot is not tracked yet. */
  commodityId: number | null;
  kind: CommodityKind;
  /** Set for the four spot rows only. */
  metal: Metal | null;
  symbol: string | null;
  name: string;
  /** The commodity's `price_scale` (an untracked spot row: 1). */
  priceScale: number;
  latest: { price: bigint; date: string; source: PriceSource; fetchedAt: string | null } | null;
  /** The latest price on an EARLIER date than `latest`. */
  previous: { price: bigint; date: string } | null;
  /** latest - previous (scaled like price); `bp` is basis points of previous, half away from zero. */
  change: { amount: bigint; bp: bigint } | null;
  /** The latest price came from a live source. */
  isLive: boolean;
}

export interface CurrentPrices {
  securities: CurrentPriceRow[];
  metals: CurrentPriceRow[];
}

const SPOT_LABELS: Readonly<Record<Metal, string>> = {
  gold: "Gold spot",
  silver: "Silver spot",
  platinum: "Platinum spot",
  palladium: "Palladium spot",
};

/** Of the prices dated before `date`, the one `prices.latest` would pick on the newest such date. */
function previousBefore(rows: readonly Price[], date: string): Price | null {
  let best: Price | null = null;
  for (const r of rows) {
    if (r.date >= date) continue;
    if (best === null || r.date > best.date) {
      best = r;
    } else if (r.date === best.date) {
      const bestManual = best.source === "manual";
      const rowManual = r.source === "manual";
      if (rowManual && !bestManual) best = r;
      else if (rowManual === bestManual && r.id > best.id) best = r;
    }
  }
  return best;
}

async function rowFor(
  repos: Repositories,
  commodity: Commodity | null,
  fallback: { key: string; metal: Metal | null; symbol: string | null; name: string },
  date: string,
): Promise<CurrentPriceRow> {
  const base = {
    key: fallback.key,
    commodityId: commodity === null ? null : commodity.id,
    kind: commodity === null ? ("metal" as const) : commodity.kind,
    metal: fallback.metal,
    symbol: commodity === null ? fallback.symbol : commodity.symbol,
    name: commodity === null ? fallback.name : commodity.name,
    priceScale: commodity === null ? 1 : commodity.price_scale,
  };
  if (commodity === null) {
    return { ...base, latest: null, previous: null, change: null, isLive: false };
  }
  const latestRow = await repos.prices.latest(commodity.id, date);
  if (latestRow === null) {
    return { ...base, latest: null, previous: null, change: null, isLive: false };
  }
  const prevRow = previousBefore(await repos.prices.listByCommodity(commodity.id), latestRow.date);
  const latest = {
    price: BigInt(latestRow.price),
    date: latestRow.date,
    source: latestRow.source,
    fetchedAt: latestRow.fetched_at,
  };
  const previous = prevRow === null ? null : { price: BigInt(prevRow.price), date: prevRow.date };
  const change =
    previous === null || previous.price === 0n
      ? null
      : {
          amount: latest.price - previous.price,
          bp: divRoundHalfAway((latest.price - previous.price) * 10_000n, previous.price),
        };
  return { ...base, latest, previous, change, isLive: isLivePriceSource(latestRow.source) };
}

/** Held securities and the four metal spots with their latest price, previous price and change. */
export async function currentPrices(
  repos: Repositories,
  opts: { date: string },
): Promise<CurrentPrices> {
  const held = new Map<number, Commodity>();
  for (const h of await holdings(repos, { asOf: opts.date })) {
    if (h.quantity === 0 || h.commodity.kind === "metal") continue;
    held.set(h.commodity.id, h.commodity);
  }
  const commodities = [...held.values()].sort(
    (a, b) =>
      (a.symbol ?? "").localeCompare(b.symbol ?? "") || a.name.localeCompare(b.name) || a.id - b.id,
  );
  const securities: CurrentPriceRow[] = [];
  for (const c of commodities) {
    securities.push(
      await rowFor(
        repos,
        c,
        { key: `commodity:${c.id}`, metal: null, symbol: c.symbol, name: c.name },
        opts.date,
      ),
    );
  }
  const metals: CurrentPriceRow[] = [];
  for (const metal of METALS) {
    const spot = await spotCommodity(repos, metal);
    metals.push(
      await rowFor(
        repos,
        spot,
        {
          key: `metal:${metal}`,
          metal,
          symbol: SPOT_SYMBOLS[metal],
          name: SPOT_LABELS[metal],
        },
        opts.date,
      ),
    );
  }
  return { securities, metals };
}
