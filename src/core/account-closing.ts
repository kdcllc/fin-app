/**
 * Closing and reopening accounts. A closed account is the stored `archived` flag: it is hidden
 * from lists, keeps its history and still counts in every balance and report.
 */
import { ValidationError } from "./errors";
import type { LedgerAccount } from "./entities";
import type { LedgerRepo } from "./repositories/ledger";

/** The slice of the repositories this module needs. */
export interface AccountClosingRepos {
  ledger: LedgerRepo;
}

/** What the surface calls the thing being closed: Entities calls expense accounts categories. */
export type ClosingNoun = "account" | "category";

/** The open accounts anywhere below `account`, in tree order. */
function openDescendants(account: LedgerAccount, all: readonly LedgerAccount[]): LedgerAccount[] {
  const found: LedgerAccount[] = [];
  const seen = new Set<number>([account.id]);
  const queue = [account.id];
  while (queue.length > 0) {
    const parentId = queue.shift() as number;
    for (const child of all) {
      if (child.parent_id !== parentId || seen.has(child.id)) continue;
      seen.add(child.id);
      queue.push(child.id);
      if (!child.archived) found.push(child);
    }
  }
  return found;
}

/**
 * Why an account cannot be closed, or `null` when it can. Open accounts at any depth below it
 * are named.
 */
export function closeBlocker(
  account: LedgerAccount,
  all: readonly LedgerAccount[],
  noun: ClosingNoun = "account",
): string | null {
  const plural = noun === "category" ? "categories" : "accounts";
  if (account.parent_id === null || account.system_role !== null) {
    return `Root and system ${plural} cannot be closed.`;
  }
  const open = openDescendants(account, all);
  if (open.length > 0) {
    const sub = noun === "category" ? "subcategories" : "subaccounts";
    return `Close its open ${sub} first: ${open.map((a) => a.name).join(", ")}.`;
  }
  return null;
}

/**
 * Close an account (hide it, keep its history).
 * @throws ValidationError for an unknown, root or system account, or one with an open account below it
 */
export async function closeAccount(
  repos: AccountClosingRepos,
  accountId: number,
  noun: ClosingNoun = "account",
): Promise<void> {
  const all = await repos.ledger.listAccounts();
  const account = all.find((a) => a.id === accountId);
  if (account === undefined) {
    throw new ValidationError(
      `${noun === "category" ? "Category" : "Account"} ${accountId} does not exist.`,
    );
  }
  const blocker = closeBlocker(account, all, noun);
  if (blocker !== null) throw new ValidationError(`${account.name} cannot be closed. ${blocker}`);
  if (account.archived) return;
  await repos.ledger.updateAccount(accountId, { archived: true });
}

/**
 * Reopen a closed account. A subaccount of a closed parent may be reopened.
 * @throws ValidationError for an unknown account
 */
export async function reopenAccount(repos: AccountClosingRepos, accountId: number): Promise<void> {
  const account = await repos.ledger.getAccount(accountId);
  if (account === null) throw new ValidationError(`Account ${accountId} does not exist.`);
  if (!account.archived) return;
  await repos.ledger.updateAccount(accountId, { archived: false });
}
