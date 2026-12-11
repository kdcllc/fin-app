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

function validateBusinessFields(fields: BusinessPatch): void {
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
  for (const key of ["number_pattern", "credit_number_pattern"] as const) {
    const pattern = fields[key];
    if (pattern === undefined) continue;
    const error = validateNumberPattern(pattern);
    if (error) throw new ValidationError(`${key}: ${error}`);
  }
  if (fields.logo_png_base64 !== undefined && fields.logo_png_base64 !== null) {
    const error = validateLogoBase64(fields.logo_png_base64);
    if (error) throw new ValidationError(`logo_png_base64: ${error}`);
  }
}

function businessFields(fields: BusinessPatch): FieldMap {
  const out: FieldMap = { ...fields };
  if (fields.name !== undefined) out.name = fields.name.trim();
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
  validateBusinessFields(patch);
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
    if (raises) await tx.businesses.setNextSeq(businessId, kind, seq, year);
  });
}

function validateCustomerFields(fields: CustomerPatch): void {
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
  validateCustomerFields(patch);
  return repos.withTransaction(async (tx) => {
    const existing = await requireCustomer(tx, id);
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

export async function saveCustomFields(
  repos: Repositories,
  owner: CustomFieldOwner,
  fields: NewCustomField[],
): Promise<CustomField[]> {
  for (const field of fields) {
    if (field.label.trim() === "")
      throw new ValidationError("custom field label must not be empty");
  }
  await repos.businesses.replaceCustomFields(owner, fields);
  return repos.businesses.listCustomFields(owner);
}
