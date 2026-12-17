/**
 * The Business module's support for the Categories tab of Manage Entities: groups by purpose,
 * the form's purpose and tax line, and saving them. No UI here (see the components next to it).
 */
import {
  ValidationError,
  createCategory,
  listBusinesses,
  listCategoryPurposes,
  listPersonalTaxLineOptions,
  taxFormLabel,
  updateCategory,
  type Business,
  type CategoryPurposeRow,
  type PersonalTaxLineOption,
  type Repositories,
} from "../../../core";
import type {
  CategoryFormValue,
  CategoryGrouping,
  CategoryGroupInfo,
  CategoryRowInfo,
} from "../../../modules/types";
import {
  NO_LINE_TEXT,
  PERSONAL_KEY,
  PERSONAL_LABEL,
  REVIEW_KEY,
  REVIEW_LABEL,
  businessKey,
  keyToPurpose,
  purposeToKey,
} from "./purpose-text";

const PERSONAL_RANK = 1_000_000;
const REVIEW_RANK = 1_000_001;

/** "Schedule C · line 18", or the line's label when its form has no number. */
function lineText(
  row: CategoryPurposeRow,
  businesses: ReadonlyMap<number, Business>,
  personal: ReadonlyMap<string, PersonalTaxLineOption>,
): string {
  const line = row.tax_line;
  if (line === null) return NO_LINE_TEXT;
  let form: string | null = null;
  if (row.purpose.kind === "business") {
    const treatment = businesses.get(row.purpose.business_id)?.tax_treatment;
    form = treatment ? taxFormLabel(treatment) : null;
  } else if (line.code !== null) {
    form = personal.get(line.code)?.form ?? null;
  }
  const where = line.number ? `line ${line.number}` : line.label;
  return form ? `${form} · ${where}` : where;
}

function parentPathOf(row: CategoryPurposeRow, byId: ReadonlyMap<number, CategoryPurposeRow>) {
  if (row.parent_id === null) return null;
  const names: string[] = [];
  const seen = new Set<number>();
  let current = byId.get(row.parent_id);
  while (current !== undefined && !seen.has(current.account_id)) {
    seen.add(current.account_id);
    names.unshift(current.name);
    current = current.parent_id === null ? undefined : byId.get(current.parent_id);
  }
  return names.length === 0 ? null : names.join(" : ");
}

export async function loadCategoryGrouping(repos: Repositories): Promise<CategoryGrouping> {
  const [rows, businesses, personalOptions] = await Promise.all([
    listCategoryPurposes(repos),
    listBusinesses(repos, { includeArchived: true }),
    listPersonalTaxLineOptions(repos),
  ]);
  const byBusiness = new Map(businesses.map((b) => [b.id, b]));
  const personal = new Map(personalOptions.map((o) => [o.code, o]));
  const byId = new Map(rows.map((r) => [r.account_id, r]));
  const used = new Set<number>();
  const info = new Map<number, CategoryRowInfo>();
  for (const row of rows) {
    const groupKey =
      row.purpose.kind === "business"
        ? businessKey(row.purpose.business_id)
        : row.purpose.kind === "personal"
          ? PERSONAL_KEY
          : REVIEW_KEY;
    if (row.purpose.kind === "business") used.add(row.purpose.business_id);
    info.set(row.account_id, {
      groupKey,
      parentPath: parentPathOf(row, byId),
      line: lineText(row, byBusiness, personal),
    });
  }
  const groups: CategoryGroupInfo[] = businesses
    .filter((b) => !b.archived || used.has(b.id))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
    .map((b, rank) => ({
      key: businessKey(b.id),
      label: b.archived ? `${b.name} (archived)` : b.name,
      rank,
      canAdd: !b.archived,
    }));
  groups.push(
    { key: PERSONAL_KEY, label: PERSONAL_LABEL, rank: PERSONAL_RANK, canAdd: false },
    { key: REVIEW_KEY, label: REVIEW_LABEL, rank: REVIEW_RANK, canAdd: false },
  );
  return { unsortedGroupKey: REVIEW_KEY, groups, rows: info };
}

const BLANK: CategoryFormValue = { purpose: PERSONAL_KEY, taxLine: "" };

export async function loadCategoryForm(
  repos: Repositories,
  accountId: number | null,
): Promise<CategoryFormValue> {
  if (accountId === null) return BLANK;
  const row = (await listCategoryPurposes(repos)).find((r) => r.account_id === accountId);
  if (row === undefined) return BLANK;
  const own = row.tax_line !== null && row.tax_line.from_account_id === accountId;
  return {
    purpose: purposeToKey(row.purpose),
    taxLine: own && row.tax_line ? (row.tax_line.line_key ?? row.tax_line.code ?? "") : "",
  };
}

/** Only the name changed: an inherited purpose stays inherited and every stored line stays. */
async function renameOnly(
  repos: Repositories,
  accountId: number,
  name: string,
): Promise<{ accountId: number }> {
  const wanted = name.trim();
  const rows = await listCategoryPurposes(repos);
  const row = rows.find((r) => r.account_id === accountId);
  if (row === undefined) throw new ValidationError(`Category ${accountId} does not exist.`);
  if (wanted === row.name) return { accountId };
  const taken = rows.some(
    (r) =>
      r.account_id !== accountId &&
      r.parent_id === row.parent_id &&
      !r.archived &&
      r.name.trim().toLowerCase() === wanted.toLowerCase(),
  );
  if (taken) throw new ValidationError(`A category named "${wanted}" already exists.`);
  await repos.categories.update(accountId, { name: wanted });
  return { accountId };
}

export async function saveCategoryForm(
  repos: Repositories,
  accountId: number | null,
  name: string,
  value: CategoryFormValue,
): Promise<{ accountId: number }> {
  if (accountId !== null) {
    const before = await loadCategoryForm(repos, accountId);
    if (before.purpose === value.purpose && before.taxLine === value.taxLine) {
      return renameOnly(repos, accountId, name);
    }
  }
  const form = {
    name,
    purpose: keyToPurpose(value.purpose),
    taxLine: value.taxLine === "" ? null : value.taxLine,
  };
  const result =
    accountId === null
      ? await createCategory(repos, form)
      : await updateCategory(repos, accountId, form);
  return { accountId: result.account.id };
}
