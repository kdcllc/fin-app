/** Net worth over time report (scaffold: filled by its task). */
import type { Repositories } from "../../index";
import type { NetWorthReport } from "./types";

export async function netWorth(
  _repos: Repositories,
  _opts: { months?: number; endDate?: string },
): Promise<NetWorthReport> {
  throw new Error("not implemented");
}
