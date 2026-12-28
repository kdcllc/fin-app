/** Capital gains report (scaffold: filled by its task). */
import type { Repositories } from "../../index";
import type { CapitalGainsReport } from "./types";

export async function capitalGains(
  _repos: Repositories,
  _opts: { taxYear: number },
): Promise<CapitalGainsReport> {
  throw new Error("not implemented");
}

export function capitalGainsCsv(_report: CapitalGainsReport): string {
  throw new Error("not implemented");
}
