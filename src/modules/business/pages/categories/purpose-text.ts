/** Words and value codes of the category purpose form; one place so every screen agrees. */
import type { CategoryPurpose } from "../../../../core";

export const PERSONAL_KEY = "personal";
export const REVIEW_KEY = "review";
export const businessKey = (id: number): string => `business:${id}`;

export function purposeToKey(purpose: CategoryPurpose): string {
  if (purpose.kind === "business") return businessKey(purpose.business_id);
  return purpose.kind === "personal" ? PERSONAL_KEY : REVIEW_KEY;
}

export function keyToPurpose(key: string): CategoryPurpose {
  if (key.startsWith("business:")) {
    return { kind: "business", business_id: Number(key.slice("business:".length)) };
  }
  return key === PERSONAL_KEY ? { kind: "personal" } : { kind: "review" };
}

export const PERSONAL_LABEL = "Personal";
export const REVIEW_LABEL = "Needs review";
export const NO_LINE_TEXT = "No tax line";
export const PAST_YEARS_NOTE =
  "Past years' business reports can change, because a category's purpose applies to all of its transactions.";
