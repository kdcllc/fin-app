import {
  DatabaseLockedError,
  GnucashMappingConflictError,
  localToday,
  SUPPORTED_GNUCASH_RESAVE,
  type FullImportPlan,
  type GnucashAccount,
  type GnucashAccountType,
  type GnucashBookProbe,
} from "../../core";
import { formatCents } from "../../ui-format";

export type GnuCashTab = "link" | "mapping" | "push" | "import" | "full-import";
export type ImportStep = "setup" | "review" | "done";
export type OverlapChoice = "link" | "import";
export type FullPlanAccount = FullImportPlan["accounts"][number];

export const TABS: { id: GnuCashTab; label: string }[] = [
  { id: "link", label: "Link book" },
  { id: "mapping", label: "Account mapping" },
  { id: "push", label: "Push" },
  { id: "import", label: "Import" },
  { id: "full-import", label: "Full import" },
];

export const ACCOUNT_ELIGIBLE_TYPES = new Set<GnucashAccountType>([
  "BANK",
  "CASH",
  "CREDIT",
  "LIABILITY",
]);

export const XML_LINKED_NOTE =
  "XML book linked — use Full import. Account mapping and Import need a sqlite3 book.";

export const LINK_CHANGE_WARNING =
  "Changing this link means a later Full import may create a second account for it.";
export const LINK_CHANGE_WARNING_ORPHAN = `${LINK_CHANGE_WARNING} This can't be undone here.`;

/** Asked before a different GnuCash book replaces the linked one. */
export const BOOK_CHANGE_WARNING =
  "Your saved account mappings and earlier GnuCash imports refer to the book that is linked now. A different book may not match them, and a date-range import from it may add transactions twice.";

/** Why a date-range import cannot start before any fin-app account is mapped. */
export const NO_ACCOUNT_MAPPING_REASON =
  "Map at least one fin-app account to a GnuCash account before importing a date range.";

export const FULL_IMPORT_CONFIRM =
  "This backs up your fin-app book, then imports the reviewed items. Continue?";

export function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  if (error instanceof GnucashMappingConflictError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function defaultYearDateWindow(): { from: string; to: string } {
  const today = localToday();
  return { from: `${today.slice(0, 4)}-01-01`, to: today };
}

export function probeBlockingMessage(probe: GnucashBookProbe): string {
  switch (probe.status) {
    case "missing":
      return "The linked GnuCash book file could not be found. It may have been moved or deleted.";
    case "xml":
      return "The linked file is a GnuCash XML book. Use Full import, or open it in GnuCash, choose File → Save As, save as sqlite3, and link that file for mapping or import.";
    case "unknown-schema":
      return `The linked GnuCash book uses an unsupported schema (${probe.detail}). Re-save the book in GnuCash with GnuCash-Resave ${SUPPORTED_GNUCASH_RESAVE}.`;
    case "unreadable":
      return probe.detail.length > 0
        ? `The linked GnuCash book could not be read: ${probe.detail}`
        : "The linked GnuCash book could not be read.";
    default:
      return "The linked GnuCash book is not usable.";
  }
}

export function formatDiffValue(field: string, value: string | number | null): string {
  if (value === null) return "—";
  if (field === "amount_cents" && typeof value === "number") {
    return formatCents(value);
  }
  return String(value);
}

export interface AccountTreeNode {
  account: GnucashAccount;
  children: AccountTreeNode[];
}

export function buildAccountTree(allAccounts: GnucashAccount[]): AccountTreeNode[] {
  // The ROOT account is bookkeeping, never a row; its children render at the top level.
  const accounts = allAccounts.filter((account) => account.account_type !== "ROOT");
  const knownGuids = new Set(accounts.map((account) => account.guid));
  const childrenByParent = new Map<string | null, GnucashAccount[]>();
  for (const account of accounts) {
    // Accounts whose parent is absent from the input (e.g. filtered-out ROOT or
    // placeholder parents) become roots so they are never orphaned.
    const parent =
      account.parent_guid !== null && knownGuids.has(account.parent_guid)
        ? account.parent_guid
        : null;
    const siblings = childrenByParent.get(parent) ?? [];
    siblings.push(account);
    childrenByParent.set(parent, siblings);
  }

  function build(parentGuid: string | null): AccountTreeNode[] {
    const siblings = (childrenByParent.get(parentGuid) ?? []).sort((a, b) =>
      a.full_path.localeCompare(b.full_path),
    );
    return siblings.map((account) => ({
      account,
      children: build(account.guid),
    }));
  }

  return build(null);
}

export function normalizeName(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim().toLowerCase();
}

export function eligibleImportAccounts(accounts: GnucashAccount[]): GnucashAccount[] {
  return accounts.filter(
    (account) => !account.placeholder && ACCOUNT_ELIGIBLE_TYPES.has(account.account_type),
  );
}

export function isTabBlocked(
  tab: GnuCashTab,
  bookPath: string | null,
  probe: GnucashBookProbe | null,
  probing: boolean,
): boolean {
  if (tab === "link") return false;
  if (bookPath === null) return true;
  if (probing || probe === null) return true;
  return probe.status !== "ok";
}

export function tabBlockingReason(
  bookPath: string | null,
  probe: GnucashBookProbe | null,
  probing: boolean,
): string {
  if (bookPath === null) {
    return "Link a GnuCash sqlite3 book before using mapping or import.";
  }
  if (probing || probe === null) {
    return "Checking linked GnuCash book…";
  }
  if (probe.status !== "ok") {
    return probeBlockingMessage(probe);
  }
  return "";
}

/** Same-named active candidate and archived look-alike that a "Create new" choice would shadow. */
export function matchLookalikes(account: FullPlanAccount) {
  if (account.match !== null) return { duplicate: undefined, archivedLookalike: undefined };
  const leaf = normalizeName(account.full_path.split(":").pop() ?? "");
  const duplicate = account.match_candidates.find(
    (candidate) => !candidate.archived && normalizeName(candidate.name) === leaf,
  );
  const archivedLookalike = account.match_candidates.find(
    (candidate) =>
      candidate.archived &&
      (normalizeName(candidate.name) === leaf ||
        (candidate.last4 !== null &&
          /^\d{4}$/.test(candidate.last4) &&
          account.full_path.split(":").pop()?.includes(candidate.last4) === true)),
  );
  return { duplicate, archivedLookalike };
}
