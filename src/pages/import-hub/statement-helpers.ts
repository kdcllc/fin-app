/** Small pure helpers of the statement entry points (no React). */
import type { LedgerAccount } from "../../core";

/** Open, postable bank, cash, savings and credit-card accounts. */
export function isStatementAccount(a: LedgerAccount): boolean {
  return (
    !a.placeholder &&
    !a.archived &&
    a.system_role === null &&
    (a.subtype === "bank" ||
      a.subtype === "savings" ||
      a.subtype === "cash" ||
      a.subtype === "credit_card")
  );
}

export function isPdfPath(path: string): boolean {
  return /\.pdf$/i.test(path);
}
