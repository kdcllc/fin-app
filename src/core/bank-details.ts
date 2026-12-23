/**
 * Bank details for an account — validation and normalisation (pure), plus the
 * atomic account-and-details save. No SQL here: it lives in
 * `repositories/bank-details.ts`. Error messages never contain an account or
 * routing number.
 */
import type { Repositories } from "./index";
import type {
  AccountSubtype,
  LedgerAccount,
  LedgerAccountPatch,
  NewLedgerAccount,
} from "./entities";
import { ValidationError } from "./errors";

export interface BankDetails {
  bank_name: string | null;
  holder_name: string | null;
  routing_number: string | null;
  wire_routing_number: string | null;
  swift_code: string | null;
  account_number: string | null;
  phone: string | null;
  website: string | null;
  address: string | null;
  notes: string | null;
}

export type BankDetailsField = keyof BankDetails;
/** Raw form text per field; "" means empty. */
export type BankDetailsInput = Record<BankDetailsField, string>;

export const EMPTY_BANK_DETAILS: Readonly<BankDetails> = Object.freeze({
  bank_name: null,
  holder_name: null,
  routing_number: null,
  wire_routing_number: null,
  swift_code: null,
  account_number: null,
  phone: null,
  website: null,
  address: null,
  notes: null,
});

export const BANK_DETAILS_FIELDS: readonly BankDetailsField[] = Object.freeze([
  "bank_name",
  "holder_name",
  "routing_number",
  "wire_routing_number",
  "swift_code",
  "account_number",
  "phone",
  "website",
  "address",
  "notes",
]) as readonly BankDetailsField[];

const CARD_FIELDS: readonly BankDetailsField[] = BANK_DETAILS_FIELDS.filter(
  (f) => f !== "routing_number" && f !== "wire_routing_number" && f !== "swift_code",
);

/** Which fields apply to an account of this subtype. */
export function bankDetailsFieldsFor(subtype: AccountSubtype | null): readonly BankDetailsField[] {
  switch (subtype) {
    case "bank":
    case "savings":
      return BANK_DETAILS_FIELDS;
    case "credit_card":
    case "loan":
      return CARD_FIELDS;
    default:
      return [];
  }
}

/** Nine digits, not all zeros, and the ABA checksum 3-7-1 is a multiple of ten. */
export function isValidRoutingNumber(value: string): boolean {
  if (!/^\d{9}$/.test(value) || /^0{9}$/.test(value)) return false;
  const d = [...value].map(Number);
  const sum = 3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8]);
  return sum % 10 === 0;
}

const MAX_LENGTHS: Partial<Record<BankDetailsField, number>> = {
  bank_name: 120,
  holder_name: 120,
  phone: 40,
  website: 300,
  address: 500,
  notes: 2000,
};

const ROUTING_FORMAT_ERROR = "Enter the 9-digit routing number.";
const ROUTING_CHECKSUM_ERROR = "This routing number isn't valid. Check for a typo.";
const SWIFT_ERROR = "A SWIFT code has 8 or 11 letters and numbers.";
const ACCOUNT_NUMBER_ERROR = "Use up to 34 letters and numbers.";
const WEBSITE_ERROR = "Enter a web address, such as chase.com.";

/** Normalise a typed website; `null` when it is not an acceptable http(s) address. */
function normalizeWebsite(text: string): string | null {
  // A scheme is `name:` not followed by a digit (so "chase.com:8080" is a host and port).
  const hasScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text);
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname.includes(".")) return null;
  // Every label must be non-empty ("." and ".." are not hosts); one trailing dot is allowed.
  const labels = url.hostname.replace(/\.$/, "").split(".");
  if (labels.length < 2 || labels.some((label) => label === "")) return null;
  if (url.username !== "" || url.password !== "") return null;
  let href = url.href;
  if (url.pathname === "/" && url.search === "" && url.hash === "" && href.endsWith("/")) {
    href = href.slice(0, -1);
  }
  return href;
}

/**
 * Validate and normalise form text. Only the listed `fields` are read; a field
 * not listed appears in neither `values` nor `errors`, so it is never cleared.
 */
export function parseBankDetails(
  input: BankDetailsInput,
  fields: readonly BankDetailsField[],
): { values: Partial<BankDetails>; errors: Partial<Record<BankDetailsField, string>> } {
  const values: Partial<BankDetails> = {};
  const errors: Partial<Record<BankDetailsField, string>> = {};
  for (const field of fields) {
    const raw = (input[field] ?? "").trim();
    let text = raw;
    if (field === "routing_number" || field === "wire_routing_number") {
      text = raw.replace(/[\s-]/g, "");
    } else if (field === "account_number") {
      text = raw.replace(/[\s-]/g, "");
    } else if (field === "swift_code") {
      text = raw.replace(/\s/g, "").toUpperCase();
    }
    if (text === "") {
      values[field] = null;
      continue;
    }
    const max = MAX_LENGTHS[field];
    if (max !== undefined && text.length > max) {
      errors[field] = `Use ${max} characters or fewer.`;
      continue;
    }
    switch (field) {
      case "routing_number":
      case "wire_routing_number":
        if (!/^\d{9}$/.test(text)) errors[field] = ROUTING_FORMAT_ERROR;
        else if (!isValidRoutingNumber(text)) errors[field] = ROUTING_CHECKSUM_ERROR;
        else values[field] = text;
        break;
      case "swift_code":
        if (!/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(text)) errors[field] = SWIFT_ERROR;
        else values[field] = text;
        break;
      case "account_number":
        if (!/^[A-Za-z0-9]{1,34}$/.test(text)) errors[field] = ACCOUNT_NUMBER_ERROR;
        else values[field] = text;
        break;
      case "website": {
        const site = normalizeWebsite(text);
        if (site === null) errors[field] = WEBSITE_ERROR;
        else if (max !== undefined && site.length > max)
          errors[field] = `Use ${max} characters or fewer.`;
        else values[field] = site;
        break;
      }
      default:
        values[field] = text;
    }
  }
  return { values, errors };
}

/** The last four digits of an account number, or `null` when they are not four digits. */
export function last4FromAccountNumber(value: string): string | null {
  const cleaned = value.replace(/[\s-]/g, "");
  if (cleaned.length < 4) return null;
  const tail = cleaned.slice(-4);
  return /^\d{4}$/.test(tail) ? tail : null;
}

export interface StatementNumbers {
  routing_number: string | null;
  account_number: string | null;
}

/** Routing and account numbers hidden in an `ofx:<BANKID>:<ACCTID>` statement key. */
export function numbersFromStatementKey(key: string): StatementNumbers | null {
  const match = /^ofx:([^:]*):(.+)$/.exec(key);
  if (match === null) return null;
  const bankId = match[1].trim();
  const rawAcct = match[2];
  if (/\*/.test(rawAcct) || /x{2,}/i.test(rawAcct)) return null;
  const acct = rawAcct.replace(/[\s-]/g, "");
  if (/x{2,}/i.test(acct)) return null;
  if (!/^[A-Za-z0-9]{4,34}$/.test(acct) || !/\d{4}$/.test(acct)) return null;
  return {
    routing_number: isValidRoutingNumber(bankId) ? bankId : null,
    account_number: acct,
  };
}

export type AccountSave =
  | { id: null; account: NewLedgerAccount; details?: Partial<BankDetails> }
  | { id: number; account: LedgerAccountPatch; details?: Partial<BankDetails> };

/**
 * Save an account and its bank details in ONE transaction: if either part
 * fails nothing is stored. A non-null account number sets the account's `last4`.
 */
export function saveAccountWithBankDetails(
  repos: Repositories,
  save: AccountSave,
): Promise<LedgerAccount> {
  const details = save.details;
  const hasDetails = details !== undefined && Object.values(details).some((v) => v !== undefined);
  const last4 =
    hasDetails && details.account_number != null
      ? last4FromAccountNumber(details.account_number)
      : null;

  return repos.withTransaction(async (tx) => {
    let saved: LedgerAccount;
    if (save.id === null) {
      saved = await tx.ledger.insertAccount(
        last4 === null ? save.account : { ...save.account, last4 },
      );
    } else {
      const patch = last4 === null ? save.account : { ...save.account, last4 };
      const updated = await tx.ledger.updateAccount(save.id, patch);
      if (updated === null) throw new ValidationError("This account no longer exists.");
      saved = updated;
    }
    if (hasDetails) await tx.bankDetails.save(saved.id, details);
    return saved;
  });
}
