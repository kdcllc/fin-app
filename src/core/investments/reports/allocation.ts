/** Allocation report (scaffold: filled by its task). */
import type { Repositories } from "../../index";
import type { AllocationReport } from "./types";

export async function allocation(
  _repos: Repositories,
  _opts: { date: string },
): Promise<AllocationReport> {
  throw new Error("not implemented");
}
