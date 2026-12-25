/**
 * Dealer links for "Check price" on a metal product, and how old a typed price is. fin-app never
 * fetches a dealer's site: it only builds a link the user opens in their own browser, then
 * saves the price they type with the dealer's name (prices.dealer, migration 0046). Pure; no SQL.
 */
import type { Price } from "./investment-types";

export interface MetalDealer {
  id: "apmex" | "jmbullion";
  name: string;
  /** The dealer's site search for `query` (https). */
  searchUrl: (query: string) => string;
}

export const METAL_DEALERS: readonly MetalDealer[] = [
  {
    id: "apmex",
    name: "APMEX",
    searchUrl: (q) => `https://www.apmex.com/search?q=${encodeURIComponent(q)}`,
  },
  {
    id: "jmbullion",
    name: "JM Bullion",
    searchUrl: (q) => `https://www.jmbullion.com/search/?q=${encodeURIComponent(q)}`,
  },
];

/** A typed dealer price older than this many days is shown as out of date. */
export const DEALER_PRICE_STALE_DAYS = 7;

/** What to search a dealer's site for: the product's name, trimmed and single-spaced. */
export function dealerSearchQuery(productName: string): string {
  return productName.trim().replace(/\s+/g, " ");
}

function dayNumber(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

/** Whole days from the price's date to `today` (ISO dates); never negative. */
export function priceAgeDays(price: Pick<Price, "date">, today: string): number {
  return Math.max(0, Math.round(dayNumber(today) - dayNumber(price.date)));
}

/** True when a price is older than {@link DEALER_PRICE_STALE_DAYS}. */
export function isPriceOutOfDate(price: Pick<Price, "date">, today: string): boolean {
  return priceAgeDays(price, today) > DEALER_PRICE_STALE_DAYS;
}

/** "today", "yesterday", "5 days ago". */
export function priceAgeText(price: Pick<Price, "date">, today: string): string {
  const days = priceAgeDays(price, today);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}
