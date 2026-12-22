import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  METALS,
  METAL_CATALOG,
  METAL_FORMS,
  WEIGHT_UNITS,
  defaultProductName,
  formatMetalWeight,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

describe("metal catalog", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("has the 19 listed entries with unique stable ids", () => {
    expect(METAL_CATALOG).toHaveLength(19);
    const ids = METAL_CATALOG.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it("is consistent per entry (P17 rule)", () => {
    for (const e of METAL_CATALOG) {
      expect(METALS, e.id).toContain(e.metal);
      expect(METAL_FORMS, e.id).toContain(e.form);
      expect(WEIGHT_UNITS, e.id).toContain(e.weight_unit);
      expect(e.fineness_ppm, e.id).toBeGreaterThanOrEqual(1);
      expect(e.fineness_ppm, e.id).toBeLessThanOrEqual(1_000_000);
      expect(e.fine_weight, e.id).toBeGreaterThan(0);
      if (e.gross_weight !== null) {
        expect(e.gross_weight, e.id).toBeGreaterThanOrEqual(e.fine_weight);
        const implied = (BigInt(e.gross_weight) * BigInt(e.fineness_ppm)) / 1_000_000n;
        const diff =
          implied > BigInt(e.fine_weight)
            ? implied - BigInt(e.fine_weight)
            : BigInt(e.fine_weight) - implied;
        // |implied - fine| <= 0.05% of fine
        expect(diff * 2000n, e.id).toBeLessThanOrEqual(BigInt(e.fine_weight));
      }
    }
  });

  it("pins fixed entries", () => {
    const by = (id: string) => METAL_CATALOG.find((e) => e.id === id)!;
    expect(by("british-silver-britannia-1oz").fineness_ppm).toBe(999000);
    expect(by("gold-bar-1kg")).toMatchObject({ weight_unit: "gram", fine_weight: 1000000000 });
    expect(by("silver-bar-100oz")).toMatchObject({ series: null, mint: null, country: null });
  });

  it("every entry passes metalProducts.set", async () => {
    for (const e of METAL_CATALOG) {
      const c = await t.repos.commodities.create({ kind: "metal", name: `Sample ${e.id}` });
      const p = await t.repos.metalProducts.set(c.id, {
        metal: e.metal,
        form: e.form,
        fineness_ppm: e.fineness_ppm,
        weight_unit: e.weight_unit,
        fine_weight: e.fine_weight,
        gross_weight: e.gross_weight,
        series: e.series,
        mint: e.mint,
        country: e.country,
      });
      expect(p.fine_weight, e.id).toBe(e.fine_weight);
    }
  });

  it("builds default names", () => {
    const base = { fine_weight: 1000000, weight_unit: "troy_oz" as const, form: "coin" as const };
    expect(defaultProductName({ ...base, year: 2027, series: "American Silver Eagle" })).toBe(
      "2027 American Silver Eagle 1 troy oz coin",
    );
    expect(defaultProductName({ ...base, year: null, series: "American Silver Eagle" })).toBe(
      "American Silver Eagle 1 troy oz coin",
    );
    expect(
      defaultProductName({
        year: 2026,
        series: null,
        fine_weight: 100000000,
        weight_unit: "gram",
        form: "bar",
      }),
    ).toBe("2026 100 g bar");
    expect(defaultProductName({ ...base, year: null, series: null, form: "other" })).toBe(
      "1 troy oz piece",
    );
    expect(formatMetalWeight(31103477, "gram")).toBe("31.103477 g");
    expect(formatMetalWeight(250000, "troy_oz")).toBe("0.25 troy oz");
  });
});
