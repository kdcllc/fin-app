import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  METALS,
  METAL_FORMS,
  METAL_PREMIUM_KINDS,
  METAL_VALUE_BY,
  SPOT_SYMBOLS,
  ValidationError,
  WEIGHT_UNITS,
  addFractions,
  fineFromGross,
  fineOunces,
  formatFineness,
  formatOunces,
  meltValueCents,
  metalOfSpotSymbol,
  parseFineness,
  premiumOf,
} from "../../src/core";

const oz = (w: number) => ({ weight_unit: "troy_oz" as const, fine_weight: w });
const gram = (w: number) => ({ weight_unit: "gram" as const, fine_weight: w });

describe("metal lists", () => {
  it("equal the migration CHECK lists, in order", () => {
    // metal_products is defined last by migration 0046 (value_by gained 'premium').
    const sql = readFileSync(
      resolve(__dirname, "../../src-tauri/migrations/0046_metal_premium_and_dealer.sql"),
      "utf8",
    );
    const list = (col: string) => {
      const m = new RegExp(`${col} TEXT[^\\n]*CHECK \\(${col} IN \\(([^)]*)\\)`).exec(sql);
      return m![1].split(",").map((s) => s.trim().replace(/'/g, ""));
    };
    expect([...METALS]).toEqual(list("metal"));
    expect([...METAL_FORMS]).toEqual(list("form"));
    expect([...WEIGHT_UNITS]).toEqual(list("weight_unit"));
    expect([...METAL_VALUE_BY]).toEqual(list("value_by"));
    const kinds = /premium_kind IN \(([^)]*)\)/.exec(sql)![1];
    expect([...METAL_PREMIUM_KINDS]).toEqual(
      kinds.split(",").map((s) => s.trim().replace(/'/g, "")),
    );
  });

  it("maps spot symbols both ways", () => {
    expect(SPOT_SYMBOLS).toEqual({ gold: "XAU", silver: "XAG", platinum: "XPT", palladium: "XPD" });
    expect(metalOfSpotSymbol(" xag ")).toBe("silver");
    expect(metalOfSpotSymbol("XPD")).toBe("palladium");
    expect(metalOfSpotSymbol("GLD")).toBeNull();
    expect(metalOfSpotSymbol(null)).toBeNull();
  });
});

describe("parseFineness / formatFineness", () => {
  it.each([
    ["0.9999", 999900],
    [".999", 999000],
    ["1", 1000000],
    ["0.99999", 999990],
    ["999.9", 999900],
    ["916.7", 916700],
    ["999", 999000],
    ["999.95", 999950],
    ["1000", 1000000],
    [" 0.9167 ", 916700],
  ])("parses %s", (text, ppm) => {
    expect(parseFineness(text)).toBe(ppm);
  });

  it.each(["0", "1.5", "50", "1000.1", "0.9999999", "999.9999", "-0.9", "9e-1", "", "abc", "."])(
    "refuses %j",
    (text) => {
      expect(() => parseFineness(text)).toThrow(ValidationError);
    },
  );

  it("formats ppm", () => {
    expect(formatFineness(999900)).toBe("0.9999");
    expect(formatFineness(916700)).toBe("0.9167");
    expect(formatFineness(999000)).toBe("0.999");
    expect(formatFineness(1000000)).toBe("1.000");
    expect(formatFineness(999990)).toBe("0.99999");
  });
});

describe("fineFromGross", () => {
  it("rounds half away and reports it", () => {
    expect(fineFromGross(1090900, 916700)).toEqual({ fine: 1000028, rounded: true });
    expect(fineFromGross(1000000000, 999900)).toEqual({ fine: 999900000, rounded: false });
  });
  it("refuses a zero result", () => {
    expect(() => fineFromGross(1, 1)).toThrow(ValidationError);
  });
});

describe("fineOunces", () => {
  it("is exact for grams", () => {
    expect(fineOunces(1, 1, gram(311034768))).toEqual({ num: 10n, den: 1n });
    const f = fineOunces(1, 1, gram(31103477));
    expect(f.num).not.toBe(f.den);
    expect(f.den).not.toBe(1n);
  });
  it("keeps the sign and honours the quantity scale", () => {
    expect(fineOunces(-1, 1, oz(1000000))).toEqual({ num: -1n, den: 1n });
    expect(fineOunces(0, 1, oz(1000000))).toEqual({ num: 0n, den: 1n });
    expect(fineOunces(3000000, 1000000, oz(1000000))).toEqual({ num: 3n, den: 1n });
  });
});

describe("meltValueCents", () => {
  it("matches hand-computed values", () => {
    expect(meltValueCents(3, 1, oz(1000000), 2345678901, 1000000)).toBe(703704);
    expect(meltValueCents(1, 1, gram(1000000000), 30000000, 1000000)).toBe(96452);
    expect(meltValueCents(1, 1, gram(50000000), 2345678901, 1000000)).toBe(377077);
  });
  it("rounds an exact half away from zero", () => {
    expect(meltValueCents(1, 1, oz(100000), 50000, 1000000)).toBe(1);
    expect(meltValueCents(-1, 1, oz(100000), 50000, 1000000)).toBe(-1);
  });
  it("gives the same melt at any quantity scale", () => {
    expect(meltValueCents(3000000, 1000000, oz(1000000), 2345678901, 1000000)).toBe(
      meltValueCents(3, 1, oz(1000000), 2345678901, 1000000),
    );
  });
  it("throws RangeError above the safe-integer range and on bad scales", () => {
    expect(() => meltValueCents(Number.MAX_SAFE_INTEGER, 1, oz(1000000000), 1e15, 1)).toThrow(
      RangeError,
    );
    expect(() => meltValueCents(1, 0, oz(1), 1, 1)).toThrow(RangeError);
    expect(() => meltValueCents(1, 1, oz(1), 1, 0)).toThrow(RangeError);
    expect(() => meltValueCents(1.5, 1, oz(1), 1, 1)).toThrow(RangeError);
  });
});

describe("ounces and premium", () => {
  it("formats and sums fine ounces", () => {
    expect(formatOunces(fineOunces(1, 1, gram(1000000000)))).toBe("32.1507");
    const sum = addFractions(fineOunces(3, 1, oz(1000000)), fineOunces(1, 1, gram(50000000)));
    expect(formatOunces(sum)).toBe("4.6075");
    expect(addFractions()).toEqual({ num: 0n, den: 1n });
    expect(formatOunces({ num: 1234567n, den: 1n }, 2)).toBe("1,234,567.00");
    expect(formatOunces({ num: -1n, den: 3n })).toBe("-0.3333");
  });
  it("computes premium and basis points", () => {
    expect(premiumOf(39500, 31235)).toEqual({ premiumCents: 8265, premiumBp: 2646 });
    expect(premiumOf(100, 0)).toEqual({ premiumCents: 100, premiumBp: null });
    expect(premiumOf(90, 100)).toEqual({ premiumCents: -10, premiumBp: -1000 });
  });
});

describe("fineFromGross input guards", () => {
  it("F4: refuses negative or zero gross weight and fineness", () => {
    expect(() => fineFromGross(-1_000_000, 916_700)).toThrow(ValidationError);
    expect(() => fineFromGross(0, 916_700)).toThrow(ValidationError);
    expect(() => fineFromGross(1_000_000, 0)).toThrow(ValidationError);
    expect(() => fineFromGross(1_000_000, -5)).toThrow(ValidationError);
  });
});
