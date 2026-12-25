/** Words for a category's business setting; one place so every screen says the same thing. */
import {
  listBusinesses,
  listCategoryBusiness,
  type CategoryBusinessChoice,
  type CategoryBusinessRow,
  type Repositories,
} from "../../../core";

export interface BusinessName {
  name: string;
  archived: boolean;
}

export type BusinessNames = ReadonlyMap<number, BusinessName>;

export const AUTOMATIC_LABEL = "Automatic";
export const NEVER_LABEL = "Never business";

/** "Always Acme", "Always Acme (archived)", "Never business" or "Automatic". */
export function choiceLabel(choice: CategoryBusinessChoice, names: BusinessNames): string {
  if (choice === "auto") return AUTOMATIC_LABEL;
  if (choice === "never") return NEVER_LABEL;
  const b = names.get(choice);
  if (!b) return "Always a business";
  return b.archived ? `Always ${b.name} (archived)` : `Always ${b.name}`;
}

/** The label of a row: its own setting, or for Automatic what it follows from above. */
export function rowLabel(
  row: CategoryBusinessRow,
  names: BusinessNames,
  rowsById: ReadonlyMap<number, CategoryBusinessRow>,
): string {
  if (row.choice !== "auto" || row.inherited_from === null) return choiceLabel(row.choice, names);
  const parent = rowsById.get(row.inherited_from);
  const effective = row.effective === "never" ? NEVER_LABEL : choiceLabel(row.effective, names);
  return `${AUTOMATIC_LABEL}: follows ${parent?.name ?? "a parent category"} (${effective})`;
}

export function businessNames(
  list: readonly { id: number; name: string; archived: boolean }[],
): Map<number, BusinessName> {
  return new Map(list.map((b) => [b.id, { name: b.name, archived: b.archived }]));
}

/** Select value of a choice and back. */
export function choiceToValue(choice: CategoryBusinessChoice): string {
  return typeof choice === "number" ? `b:${choice}` : choice;
}

export function valueToChoice(value: string): CategoryBusinessChoice {
  return value.startsWith("b:") ? Number(value.slice(2)) : (value as "auto" | "never");
}

/** Option list for one row: Automatic, Never, active businesses, and its own archived business. */
export function choiceOptions(
  names: BusinessNames,
  current: CategoryBusinessChoice | null,
): { value: string; label: string }[] {
  const out = [
    { value: "auto", label: AUTOMATIC_LABEL },
    { value: "never", label: NEVER_LABEL },
  ];
  for (const [id, b] of names) {
    if (b.archived && id !== current) continue;
    out.push({ value: `b:${id}`, label: choiceLabel(id, names) });
  }
  return out;
}

/** Labels for the module slot: one per row of the category list. */
export async function loadCategoryBusinessLabels(
  repos: Repositories,
): Promise<ReadonlyMap<number, string>> {
  const [rows, businesses] = await Promise.all([
    listCategoryBusiness(repos),
    listBusinesses(repos, { includeArchived: true }),
  ]);
  const names = businessNames(businesses);
  const byId = new Map(rows.map((r) => [r.account_id, r]));
  return new Map(rows.map((r) => [r.account_id, rowLabel(r, names, byId)]));
}
