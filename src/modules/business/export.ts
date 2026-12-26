/** Business hook of the export: the customer list (`!CUST`) of the IIF file. */
import { buildIifCustomers } from "../../core";
import type { ModuleExporter } from "../types";

export const businessExporter: ModuleExporter = {
  iifLists: async (repos) => {
    if (repos.businesses === undefined) return { lists: [], notes: [] };
    return buildIifCustomers(repos);
  },
};
