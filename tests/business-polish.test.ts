import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Source-text guards for two visual polish items (no DOM needed).
const read = (p: string): string => readFileSync(p, "utf8");

describe("business polish", () => {
  it("N6: the invoice and estimate money inputs show a 0.00… placeholder", () => {
    expect(read("src/modules/business/pages/InvoiceEditor.tsx")).toContain('placeholder="0.00…"');
    expect(read("src/modules/business/pages/EstimateEditor.tsx")).toContain('placeholder="0.00…"');
  });

  it("N14: the estimate totals use tabular numbers", () => {
    expect(read("src/styles/pages/estimates.css")).toContain("font-variant-numeric: tabular-nums");
  });
});
