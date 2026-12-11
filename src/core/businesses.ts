/** Business, customer, deposit-account and custom-field operations. */
import type {
  Business,
  BusinessPatch,
  CustomField,
  CustomFieldOwner,
  Customer,
  CustomerPatch,
  NewBusiness,
  NewCustomField,
  NewCustomer,
} from "./business-types";
import { ValidationError } from "./errors";
import type { Repositories } from "./index";
import { validateNumberPattern } from "./invoice-numbering";
import type { FieldMap } from "./repositories/businesses";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_LOGO_BYTES = 1_048_576;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Pure: an error message, or null when the base64 PNG logo is acceptable. */
export function validateLogoBase64(b64: string): string | null {
  if (b64.length === 0 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
    return "Logo must be valid base64";
  }
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const decodedLength = (b64.length / 4) * 3 - padding;
  if (decodedLength > MAX_LOGO_BYTES) return "Logo must be at most 1 MiB";
  if (decodedLength < PNG_SIGNATURE.length) return "Logo must be a PNG image";
  let head: string;
  try {
    head = atob(b64.slice(0, 12));
  } catch {
    return "Logo must be valid base64";
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (head.charCodeAt(i) !== PNG_SIGNATURE[i]) return "Logo must be a PNG image";
  }
  return null;
}

function isIntInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

const LATE_FEE_KINDS: readonly string[] = ["none", "percent", "flat"];
const TEMPLATE_KEYS = [
  "invoice_email_subject",
  "invoice_email_body",
  "reminder_email_subject",
  "reminder_email_body",
  "estimate_email_subject",
  "estimate_email_body",
] as const;
const MAX_LATE_FEE_VALUE = 100_000_000;

/** Shared late-fee rule checks; `kind` is the effective kind (patch, else stored). */
function validateLateFeeFields(
  fields: {
    late_fee_kind?: unknown;
    late_fee_value?: unknown;
    late_fee_after_days?: unknown;
  },
  effectiveKind: unknown,
  effectiveValue: unknown,
  nullable: boolean,
): void {
  const { late_fee_kind: kind, late_fee_value: value, late_fee_after_days: days } = fields;
  if (kind !== undefined && !(nullable && kind === null)) {
    if (typeof kind !== "string" || !LATE_FEE_KINDS.includes(kind)) {
      throw new ValidationError("late_fee_kind must be none, percent or flat");
    }
  }
  if (value !== undefined && !(nullable && value === null)) {
    if (!isIntInRange(value, 0, MAX_LATE_FEE_VALUE)) {
      throw new ValidationError("late_fee_value must be an integer from 0 to 100000000");
    }
  }
  if (effectiveKind === "percent" && typeof effectiveValue === "number" && effectiveValue > 10000) {
    throw new ValidationError("late_fee_value must be at most 10000 basis points for percent");
  }
  if (days !== undefined && !(nullable && days === null)) {
    if (!isIntInRange(days, 0, 365)) {
      throw new ValidationError("late_fee_after_days must be an integer from 0 to 365");
    }
  }
}

function validateBusinessFields(fields: BusinessPatch, stored?: Business): void {
  if (fields.name !== undefined && fields.name.trim() === "") {
    throw new ValidationError("name must not be empty");
  }
  if (fields.payment_terms_days !== undefined && !isIntInRange(fields.payment_terms_days, 0, 365)) {
    throw new ValidationError("payment_terms_days must be an integer from 0 to 365");
  }
  if (
    fields.default_tax_rate_bp !== undefined &&
    !isIntInRange(fields.default_tax_rate_bp, 0, 10000)
  ) {
    throw new ValidationError("default_tax_rate_bp must be an integer from 0 to 10000");
  }
  for (const key of [
    "number_pattern",
    "credit_number_pattern",
    "estimate_number_pattern",
  ] as const) {
    const pattern = fields[key];
    if (pattern === undefined) continue;
    const error = validateNumberPattern(pattern);
    if (error) throw new ValidationError(`${key}: ${error}`);
  }
  if (fields.logo_png_base64 !== undefined && fields.logo_png_base64 !== null) {
    const error = validateLogoBase64(fields.logo_png_base64);
    if (error) throw new ValidationError(`logo_png_base64: ${error}`);
  }
  if (
    fields.estimate_valid_days !== undefined &&
    !isIntInRange(fields.estimate_valid_days, 0, 365)
  ) {
    throw new ValidationError("estimate_valid_days must be an integer from 0 to 365");
  }
  validateLateFeeFields(
    fields,
    fields.late_fee_kind ?? stored?.late_fee_kind ?? "none",
    fields.late_fee_value ?? stored?.late_fee_value,
    false,
  );
  for (const key of TEMPLATE_KEYS) {
    const value: unknown = fields[key];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new ValidationError(`${key} must be text or null`);
    }
  }
}

function businessFields(fields: BusinessPatch): FieldMap {
  const out: FieldMap = { ...fields };
  if (fields.name !== undefined) out.name = fields.name.trim();
  for (const key of TEMPLATE_KEYS) {
    const value = fields[key];
    if (typeof value === "string" && value.trim() === "") out[key] = null;
  }
  return out;
}

async function requireBusiness(repos: Repositories, id: number): Promise<Business> {
  const business = await repos.businesses.getBusiness(id);
  if (!business) throw new ValidationError(`business ${id} does not exist`);
  return business;
}

export function listBusinesses(
  repos: Repositories,
  opts?: { includeArchived?: boolean },
): Promise<Business[]> {
  return repos.businesses.listBusinesses(opts?.includeArchived ?? false);
}

export function getBusiness(repos: Repositories, id: number): Promise<Business | null> {
  return repos.businesses.getBusiness(id);
}

export function getDefaultBusiness(repos: Repositories): Promise<Business | null> {
  return repos.businesses.getDefaultBusiness();
}

export async function createBusiness(repos: Repositories, input: NewBusiness): Promise<Business> {
  validateBusinessFields(input);
  return repos.withTransaction(async (tx) => {
    const hasDefault = (await tx.businesses.getDefaultBusiness()) !== null;
    const id = await tx.businesses.insertBusiness(businessFields(input), !hasDefault);
    return requireBusiness(tx, id);
  });
}

export async function updateBusiness(
  repos: Repositories,
  id: number,
  patch: BusinessPatch,
): Promise<Business> {
  const stored = await repos.businesses.getBusiness(id);
  validateBusinessFields(patch, stored ?? undefined);
  await requireBusiness(repos, id);
  await repos.businesses.updateBusiness(id, businessFields(patch));
  return requireBusiness(repos, id);
}

export async function setDefaultBusiness(repos: Repositories, id: number): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const business = await requireBusiness(tx, id);
    if (business.archived) throw new ValidationError("an archived business cannot be the default");
    await tx.businesses.clearDefault();
    await tx.businesses.markDefault(id);
  });
}

export async function archiveBusiness(
  repos: Repositories,
  id: number,
  archived: boolean,
): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const business = await requireBusiness(tx, id);
    if (archived) {
      if (business.is_default) {
        if ((await tx.businesses.countActiveExcluding(id)) > 0) {
          throw new ValidationError(
            "the default business cannot be archived: choose a new default first",
          );
        }
        await tx.businesses.clearDefault();
      }
      await tx.businesses.setBusinessArchived(id, true);
      return;
    }
    await tx.businesses.setBusinessArchived(id, false);
    if ((await tx.businesses.getDefaultBusiness()) === null) await tx.businesses.markDefault(id);
  });
}

/** COUNT of non-archived businesses (drives the Business sidebar group). */
export function countActiveBusinesses(repos: Repositories): Promise<number> {
  return repos.businesses.countActive();
}

export function listDepositAccounts(repos: Repositories, businessId: number): Promise<number[]> {
  return repos.businesses.listDepositAccountIds(businessId);
}

export async function setDepositAccounts(
  repos: Repositories,
  businessId: number,
  accountIds: number[],
): Promise<void> {
  const ids = [...new Set(accountIds)];
  await repos.withTransaction(async (tx) => {
    await requireBusiness(tx, businessId);
    const info = new Map((await tx.businesses.accountInfo(ids)).map((row) => [row.id, row]));
    for (const id of ids) {
      const account = info.get(id);
      if (!account) throw new ValidationError(`account ${id} does not exist`);
      if (account.type !== "ASSET" || account.placeholder) {
        throw new ValidationError(`account ${id} must be a non-placeholder asset account`);
      }
    }
    await tx.businesses.replaceDepositAccounts(businessId, ids);
  });
}

/** Raises the stored next sequence (never lowers it). `kind` defaults to `'invoice'`. */
export async function raiseNextSeq(
  repos: Repositories,
  businessId: number,
  seq: number,
  year: number,
  kind: "invoice" | "credit_note" = "invoice",
): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const business = await requireBusiness(tx, businessId);
    const credit = kind === "credit_note";
    const storedSeq = credit ? business.credit_next_seq : business.next_seq;
    const storedYear = credit ? business.credit_seq_year : business.seq_year;
    let raises: boolean;
    if (!business.seq_reset_yearly) raises = seq > storedSeq;
    else if (storedYear === null || year > storedYear) raises = true;
    else raises = year === storedYear && seq > storedSeq;
    // with yearly reset off the stored year only ever moves forward
    const recordYear =
      !business.seq_reset_yearly && storedYear !== null && storedYear > year ? storedYear : year;
    if (raises) await tx.businesses.setNextSeq(businessId, kind, seq, recordYear);
  });
}

function validateCustomerFields(fields: CustomerPatch, stored?: Customer): void {
  if (fields.name !== undefined && fields.name.trim() === "") {
    throw new ValidationError("name must not be empty");
  }
  const rate = fields.default_rate_cents;
  if (rate !== undefined && rate !== null && !isIntInRange(rate, 0, Number.MAX_SAFE_INTEGER)) {
    throw new ValidationError("default_rate_cents must be an integer >= 0 or null");
  }
  const terms = fields.payment_terms_days;
  if (terms !== undefined && terms !== null && !isIntInRange(terms, 0, 365)) {
    throw new ValidationError("payment_terms_days must be an integer from 0 to 365 or null");
  }
  const override = fields.late_fee_override;
  if (override !== undefined && typeof override !== "boolean") {
    throw new ValidationError("late_fee_override must be a boolean");
  }
  const kind = fields.late_fee_kind !== undefined ? fields.late_fee_kind : stored?.late_fee_kind;
  validateLateFeeFields(
    fields,
    kind ?? null,
    fields.late_fee_value !== undefined ? fields.late_fee_value : stored?.late_fee_value,
    true,
  );
  const effective = (patchValue: unknown, storedValue: unknown) =>
    patchValue !== undefined ? patchValue : (storedValue ?? null);
  if (override ?? stored?.late_fee_override ?? false) {
    if (
      kind == null ||
      effective(fields.late_fee_value, stored?.late_fee_value) === null ||
      effective(fields.late_fee_after_days, stored?.late_fee_after_days) === null
    ) {
      throw new ValidationError(
        "a late-fee override needs late_fee_kind, late_fee_value and late_fee_after_days",
      );
    }
  }
}

/** `includeArchived` defaults to false. */
export function listCustomers(
  repos: Repositories,
  businessId: number,
  opts?: { includeArchived?: boolean },
): Promise<Customer[]> {
  return repos.businesses.listCustomers(businessId, opts?.includeArchived ?? false);
}

export function getCustomer(repos: Repositories, id: number): Promise<Customer | null> {
  return repos.businesses.getCustomer(id);
}

async function requireCustomer(repos: Repositories, id: number): Promise<Customer> {
  const customer = await repos.businesses.getCustomer(id);
  if (!customer) throw new ValidationError(`customer ${id} does not exist`);
  return customer;
}

async function assertNameFree(
  repos: Repositories,
  businessId: number,
  name: string,
  excludeId?: number,
): Promise<void> {
  if (await repos.businesses.findCustomerByName(businessId, name, excludeId)) {
    throw new ValidationError(`a customer named "${name}" already exists`);
  }
}

export async function createCustomer(repos: Repositories, input: NewCustomer): Promise<Customer> {
  validateCustomerFields(input);
  return repos.withTransaction(async (tx) => {
    await requireBusiness(tx, input.business_id);
    const name = input.name.trim();
    await assertNameFree(tx, input.business_id, name);
    const id = await tx.businesses.insertCustomer({ ...input, name });
    return requireCustomer(tx, id);
  });
}

export async function updateCustomer(
  repos: Repositories,
  id: number,
  patch: CustomerPatch,
): Promise<Customer> {
  return repos.withTransaction(async (tx) => {
    const existing = await requireCustomer(tx, id);
    validateCustomerFields(patch, existing);
    const fields: FieldMap = { ...patch };
    if (patch.name !== undefined) {
      fields.name = patch.name.trim();
      await assertNameFree(tx, existing.business_id, fields.name as string, id);
    }
    await tx.businesses.updateCustomer(id, fields);
    return requireCustomer(tx, id);
  });
}

export async function archiveCustomer(
  repos: Repositories,
  id: number,
  archived: boolean,
): Promise<void> {
  await requireCustomer(repos, id);
  await repos.businesses.setCustomerArchived(id, archived);
}

/** Pure: the customer's own terms when set, else the business default. */
export function effectiveTermsDays(
  customer: Pick<Customer, "payment_terms_days">,
  business: Pick<Business, "payment_terms_days">,
): number {
  return customer.payment_terms_days ?? business.payment_terms_days;
}

export function listCustomFields(
  repos: Repositories,
  owner: CustomFieldOwner,
): Promise<CustomField[]> {
  return repos.businesses.listCustomFields(owner);
}

async function assertCustomFieldOwner(repos: Repositories, owner: CustomFieldOwner): Promise<void> {
  let kind: string;
  let id: number;
  let found: unknown;
  if ("business_id" in owner) {
    [kind, id] = ["business", owner.business_id];
    found = await repos.businesses.getBusiness(id);
  } else if ("customer_id" in owner) {
    [kind, id] = ["customer", owner.customer_id];
    found = await repos.businesses.getCustomer(id);
  } else {
    [kind, id] = ["invoice", owner.invoice_id];
    found = await repos.invoices.getInvoiceRow(id);
  }
  if (!found) throw new ValidationError(`${kind} ${id} not found`);
}

export async function saveCustomFields(
  repos: Repositories,
  owner: CustomFieldOwner,
  fields: NewCustomField[],
): Promise<CustomField[]> {
  for (const field of fields) {
    if (field.label.trim() === "")
      throw new ValidationError("custom field label must not be empty");
  }
  await assertCustomFieldOwner(repos, owner);
  await repos.businesses.replaceCustomFields(owner, fields);
  return repos.businesses.listCustomFields(owner);
}
