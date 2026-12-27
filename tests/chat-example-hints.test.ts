import { describe, expect, it } from "vitest";
import { combineExampleHints } from "../src/pages/chat/example-hints";
import { EXAMPLE_QUESTIONS } from "../src/pages/chat/chat-view";

const BUSINESS =
  "For example “How much did I spend on groceries last year?”, “Create an invoice for Acme for Dec 1–15, 32 hours of API work”, or “Mark INV-2026-014 as paid today”.";
const BILLS =
  "For example “What bills are overdue?”, “Does my home policy cover water damage?” or attach a payment receipt and ask “Record this bill payment”.";
const RECEIPTS =
  "Or attach a store receipt and ask “Record this receipt and split it by category”.";

describe("combineExampleHints (N21)", () => {
  it("says For example once and leaves out an example that is already a chip", () => {
    const text = combineExampleHints([BUSINESS, BILLS, RECEIPTS], EXAMPLE_QUESTIONS);
    expect(text.match(/For example/g)).toHaveLength(1);
    expect(text).not.toContain("groceries");
    expect(text).toContain("Create an invoice for Acme");
    expect(text).toContain("Or “What bills are overdue?”");
    expect(text).toContain("Record this receipt");
  });

  it("keeps a single hint as written when no chip repeats", () => {
    expect(combineExampleHints([BILLS], EXAMPLE_QUESTIONS)).toBe(BILLS);
  });

  it("drops a hint whose only example is a chip, and handles no hints", () => {
    expect(
      combineExampleHints(
        ["For example “How much did I spend on groceries last year?”."],
        EXAMPLE_QUESTIONS,
      ),
    ).toBe("");
    expect(combineExampleHints([], EXAMPLE_QUESTIONS)).toBe("");
  });

  it("cleans up when the repeated chip is the last example", () => {
    const hint = "For example “Find a thing”, or “How do I import a bank statement?”.";
    expect(combineExampleHints([hint], EXAMPLE_QUESTIONS)).toBe("For example “Find a thing”.");
  });
});
