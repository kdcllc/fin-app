/** Performance (XIRR) report (scaffold: filled by its task). */
import type { Repositories } from "../../index";
import type { PerformancePeriod, PerformanceReport } from "./types";

export async function performance(
  _repos: Repositories,
  _opts: { period: PerformancePeriod; today?: string },
): Promise<PerformanceReport> {
  throw new Error("not implemented");
}

/** Annualized money-weighted return of dated flows (cents, signed), or null when undefined. */
export function xirr(_flows: { date: string; cents: number }[]): number | null {
  throw new Error("not implemented");
}
