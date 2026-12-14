/** Pure form logic for the account details dialog (no React, no data access). */
import {
  BANK_DETAILS_FIELDS,
  bankDetailsFieldsFor,
  last4FromAccountNumber,
  parseBankDetails,
  type AccountSave,
  type AccountSubtype,
  type AccountType,
  type BankDetails,
  type BankDetailsField,
  type BankDetailsInput,
  type LedgerAccount,
} from "../../core";
import { SUBTYPES_BY_TYPE, descendantIds, isRoot } from "./account-utils";

export const ALL_ACCOUNT_TYPES: readonly AccountType[] = [
  "ASSET",
  "LIABILITY",
  "INCOME",
  "EXPENSE",
  "EQUITY",
];

export type DetailsFormKey = "name" | "parentId" | "last4" | BankDetailsField;

export interface DetailsFormState {
  name: string;
  parentId: string;
  subtype: string;
  last4: string;
  taxLineId: string;
  details: BankDetailsInput;
}

export type DetailsFormErrors = Partial<Record<DetailsFormKey, string>>;

export function emptyDetailsInput(): BankDetailsInput {
  return Object.fromEntries(BANK_DETAILS_FIELDS.map((f) => [f, ""])) as BankDetailsInput;
}

export function detailsToInput(details: BankDetails | null): BankDetailsInput {
  const input = emptyDetailsInput();
  if (details === null) return input;
  for (const field of BANK_DETAILS_FIELDS) input[field] = details[field] ?? "";
  return input;
}

export function initialAddForm(parentId: number | null): DetailsFormState {
  return {
    name: "",
    parentId: parentId === null ? "" : String(parentId),
    subtype: "",
    last4: "",
    taxLineId: "",
    details: emptyDetailsInput(),
  };
}

export function initialEditForm(
  account: LedgerAccount,
  details: BankDetails | null,
  taxLineId: number | null,
): DetailsFormState {
  return {
    name: account.name,
    parentId: account.parent_id === null ? "" : String(account.parent_id),
    subtype: account.subtype ?? "",
    last4: account.last4 ?? "",
    taxLineId: taxLineId === null ? "" : String(taxLineId),
    details: detailsToInput(details),
  };
}

export function formsEqual(a: DetailsFormState, b: DetailsFormState): boolean {
  return (
    a.name === b.name &&
    a.parentId === b.parentId &&
    a.subtype === b.subtype &&
    a.last4 === b.last4 &&
    a.taxLineId === b.taxLineId &&
    BANK_DETAILS_FIELDS.every((f) => a.details[f] === b.details[f])
  );
}

/** Valid parents: non-placeholder accounts, or a root; never archived. */
export function parentOptionsFor(
  accounts: LedgerAccount[],
  editing: LedgerAccount | null,
  allowedTypes: readonly AccountType[],
): LedgerAccount[] {
  const excluded = editing === null ? new Set<number>() : descendantIds(accounts, editing.id);
  return accounts.filter(
    (account) =>
      !excluded.has(account.id) &&
      (editing === null ? allowedTypes.includes(account.type) : account.type === editing.type) &&
      // The current parent always stays selectable so the picker never hides it.
      ((!account.archived && (!account.placeholder || isRoot(account))) ||
        account.id === editing?.parent_id),
  );
}

export interface FormShape {
  formType: AccountType | null;
  subtypeChoices: readonly AccountSubtype[] | undefined;
  /** The chosen subtype, or null when none applies. */
  subtype: AccountSubtype | null;
  /** Bank fields applying now: none for placeholders, failed loads and non-bank subtypes. */
  fields: readonly BankDetailsField[];
  /** ASSET/LIABILITY accounts without a subtype are asked to choose one. */
  needsSubtype: boolean;
  /** Stored details exist for fields the chosen subtype hides. */
  hiddenDetails: boolean;
}

export function formShape(
  form: DetailsFormState,
  accountsById: Map<number, LedgerAccount>,
  editing: LedgerAccount | null,
  stored: BankDetails | null,
  bankLoaded: boolean,
): FormShape {
  const parent = accountsById.get(Number(form.parentId)) ?? null;
  const formType: AccountType | null = editing !== null ? editing.type : (parent?.type ?? null);
  const subtypeChoices = formType === null ? undefined : SUBTYPES_BY_TYPE[formType];
  const subtype = (
    subtypeChoices !== undefined && form.subtype !== "" ? form.subtype : null
  ) as AccountSubtype | null;
  const placeholder = editing?.placeholder === true;
  const fields = placeholder || !bankLoaded ? [] : bankDetailsFieldsFor(subtype);
  const needsSubtype =
    !placeholder && bankLoaded && subtypeChoices !== undefined && subtype === null;
  const hiddenDetails =
    !placeholder &&
    bankLoaded &&
    stored !== null &&
    BANK_DETAILS_FIELDS.some((f) => !fields.includes(f) && stored[f] !== null);
  return { formType, subtypeChoices, subtype, fields, needsSubtype, hiddenDetails };
}

/** Last 4 derived from the account number when that field applies and holds a usable number. */
export function derivedLast4(form: DetailsFormState, shape: FormShape): string | null {
  if (!shape.fields.includes("account_number")) return null;
  return last4FromAccountNumber(form.details.account_number);
}

/** Every current error, keyed by field. */
export function validateForm(form: DetailsFormState, shape: FormShape): DetailsFormErrors {
  const errors: DetailsFormErrors = {};
  if (form.name.trim().length === 0) errors.name = "Account name is required.";
  if (shape.formType === null || form.parentId === "") errors.parentId = "Choose a parent account.";
  const last4 = form.last4.trim();
  if (derivedLast4(form, shape) === null && last4.length > 0 && !/^\d{4}$/.test(last4)) {
    errors.last4 = "Last 4 must be exactly four digits.";
  }
  Object.assign(errors, parseBankDetails(form.details, shape.fields).errors);
  return errors;
}

/** Visual order of the focusable, validated fields. */
export const FOCUS_ORDER: readonly DetailsFormKey[] = [
  "name",
  "parentId",
  "last4",
  ...BANK_DETAILS_FIELDS,
];

export function firstInvalid(errors: DetailsFormErrors): DetailsFormKey | null {
  return FOCUS_ORDER.find((key) => errors[key] !== undefined) ?? null;
}

/** The form control `name` attribute for a field key. */
export function controlName(key: DetailsFormKey): string {
  return key === "parentId" ? "parent_id" : key;
}

export interface BuiltSave {
  save: AccountSave;
  /** Tax line to store after the account saved, or `undefined` when unchanged or not loaded. */
  taxLine: { id: number | null } | undefined;
}

/** Build the save request from a form that already validated clean. */
export function buildSave(
  form: DetailsFormState,
  shape: FormShape,
  editing: LedgerAccount | null,
  previousTaxLineId: number | null,
  taxLoaded: boolean,
): BuiltSave {
  const derived = derivedLast4(form, shape);
  const typedLast4 = form.last4.trim();
  const last4 = derived ?? (typedLast4.length > 0 ? typedLast4 : null);
  const details: Partial<BankDetails> | undefined =
    shape.fields.length > 0 ? parseBankDetails(form.details, shape.fields).values : undefined;
  const parent_id = Number(form.parentId);
  let save: AccountSave;
  if (editing === null) {
    if (shape.formType === null) throw new Error("Choose a parent account.");
    save = {
      id: null,
      account: {
        name: form.name.trim(),
        type: shape.formType,
        subtype: shape.subtype,
        parent_id,
        last4,
      },
      ...(details !== undefined ? { details } : {}),
    };
  } else {
    save = {
      id: editing.id,
      account: {
        name: form.name.trim(),
        parent_id,
        ...(shape.subtypeChoices !== undefined ? { subtype: shape.subtype } : {}),
        last4,
      },
      ...(details !== undefined ? { details } : {}),
    };
  }
  const wanted = form.taxLineId === "" ? null : Number(form.taxLineId);
  return {
    save,
    taxLine: taxLoaded && wanted !== previousTaxLineId ? { id: wanted } : undefined,
  };
}

/** Label of a bank-details field; credit cards and loans have a lender, not a bank. */
export function fieldLabel(field: BankDetailsField, subtype: AccountSubtype | null): string {
  switch (field) {
    case "bank_name":
      return subtype === "credit_card" || subtype === "loan" ? "Lender" : "Bank name";
    case "holder_name":
      return "Account holder";
    case "routing_number":
      return "Routing number";
    case "wire_routing_number":
      return "Wire routing number";
    case "swift_code":
      return "SWIFT code";
    case "account_number":
      return "Account number";
    case "phone":
      return "Phone";
    case "website":
      return "Website";
    case "address":
      return "Address";
    case "notes":
      return "Notes";
  }
}

export const BANK_GROUP_FIELDS: readonly BankDetailsField[] = [
  "bank_name",
  "holder_name",
  "routing_number",
  "wire_routing_number",
  "swift_code",
  "account_number",
];
export const CONTACT_GROUP_FIELDS: readonly BankDetailsField[] = ["phone", "website", "address"];
export const NOTES_GROUP_FIELDS: readonly BankDetailsField[] = ["notes"];

/** `••••` plus the last four characters (only `••••` when there are four or fewer). */
export function maskAccountNumber(value: string): string {
  return value.length > 4 ? `••••${value.slice(-4)}` : "••••";
}
