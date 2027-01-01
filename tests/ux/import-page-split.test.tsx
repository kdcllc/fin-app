/**
 * IMP-B52: the workbook Import page is split into modules under src/pages/import/ and
 * src/pages/ImportPage.tsx stays the entry module with the same exported names.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as entry from "../../src/pages/ImportPage";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/pages");
const lines = (file: string) => readFileSync(resolve(SRC, file), "utf8").split("\n").length;

describe("ImportPage split", () => {
  it("keeps ImportPage.tsx the entry module, exporting ImportPage only", () => {
    expect(Object.keys(entry)).toEqual(["ImportPage"]);
    expect(typeof entry.ImportPage).toBe("function");
  });

  it("keeps the entry module at 400 lines or fewer", () => {
    expect(lines("ImportPage.tsx")).toBeLessThanOrEqual(400);
  });

  it("holds the parts in focused modules under src/pages/import/", () => {
    for (const name of [
      "model.ts",
      "categories.ts",
      "duplicates.ts",
      "parse-workbook.ts",
      "columns.tsx",
      "ImportReviewView.tsx",
      "use-import-rows.ts",
      "use-unparsed-cells.ts",
      "use-review-options.ts",
      "use-row-edits.ts",
    ]) {
      expect(existsSync(resolve(SRC, "import", name)), name).toBe(true);
    }
    for (const file of readdirSync(resolve(SRC, "import"))) {
      expect(lines(`import/${file}`), file).toBeLessThanOrEqual(400);
    }
  });

  it("keeps the module files free of SQL", () => {
    for (const file of readdirSync(resolve(SRC, "import"))) {
      const text = readFileSync(resolve(SRC, "import", file), "utf8");
      expect(/\b(SELECT|INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/.test(text), file).toBe(false);
    }
  });
});
