import { createContext } from "react";
import type { StatementFile } from "../../core";

/**
 * Looks up a stored statement for a citation token. Provided by the Ask page; without a provider
 * (or while a lookup runs) the token stays literal text.
 */
export interface StatementCitationLookup {
  get: (fileId: number) => Promise<StatementFile | null>;
}

export const StatementCitationContext = createContext<StatementCitationLookup | null>(null);
