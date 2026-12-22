import { describe, expect, it } from "vitest";
import { makeBlankDraft, validateDraft } from "../src/pages/register/draft";

const choices = [
  { id: 1, path: "Assets : Checking", name: "Checking", archived: false },
  { id: 9, path: "Expenses : Uncategorized", name: "Uncategorized", archived: false },
];
const base = { currentId: 1, choices, firstColumn: "Deposit", secondColumn: "Withdrawal" };

describe("register blank Transfer", () => {
  // Fails if a blank Transfer still blocks saving when the book has an Uncategorized account.
  it("posts a blank Transfer to Uncategorized", () => {
    const draft = { ...makeBlankDraft("2026-05-04"), credit: "12.34" };
    const result = validateDraft(draft, { ...base, uncategorizedId: 9 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.splits.map((s) => s.account_id).sort()).toEqual([1, 9]);
  });

  it("still asks for the other side when no Uncategorized account is known", () => {
    const draft = { ...makeBlankDraft("2026-05-04"), credit: "12.34" };
    const result = validateDraft(draft, base);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toBe("transfer");
  });
});
