/** Investments hook of the export: brokerage and investment accounts are listed as skipped. */
import type { ModuleExporter } from "../types";

export const investmentsExporter: ModuleExporter = {
  skipAccounts: (repos) => repos.investmentExportSkips.list(),
};
