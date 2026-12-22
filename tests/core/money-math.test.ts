import { describe, expect, it } from "vitest";
import { divRoundHalfAway, lineAmountCents, valueCents } from "../../src/core";

describe("divRoundHalfAway", () => {
  it("rounds halves away from zero in both directions", () => {
    expect(divRoundHalfAway(5n, 2n)).toBe(3n);
    expect(divRoundHalfAway(-5n, 2n)).toBe(-3n);
    expect(divRoundHalfAway(5n, -2n)).toBe(-3n);
    expect(divRoundHalfAway(7n, 3n)).toBe(2n);
    expect(divRoundHalfAway(-7n, 3n)).toBe(-2n);
    expect(divRoundHalfAway(0n, 9n)).toBe(0n);
  });

  it("leaves invoice line math unchanged", () => {
    // 1.5 units at 3.33 = 4.995 -> 5.00 (half away from zero)
    expect(lineAmountCents(1500, 333)).toBe(500);
    expect(lineAmountCents(-1500, 333)).toBe(-500);
  });
});

describe("valueCents", () => {
  const SCALE = 1_000_000;

  it("values whole units at a whole price", () => {
    // 10 units at 12.34 = 123.40
    expect(valueCents(10 * SCALE, SCALE, 12_340_000, SCALE)).toBe(12_340);
  });

  it("values fractional units and rounds half away from zero", () => {
    // 0.5 units at 0.03 = 0.015 -> 0.02
    expect(valueCents(500_000, SCALE, 30_000, SCALE)).toBe(2);
    // -0.5 units at 0.03 = -0.015 -> -0.02
    expect(valueCents(-500_000, SCALE, 30_000, SCALE)).toBe(-2);
    // 0.25 units at 0.03 = 0.0075 -> 0.01
    expect(valueCents(250_000, SCALE, 30_000, SCALE)).toBe(1);
    // 0.1 units at 0.04 = 0.004 -> 0.00
    expect(valueCents(100_000, SCALE, 40_000, SCALE)).toBe(0);
  });

  it("supports other scales", () => {
    // 3 units (scale 1) at 7.5 (scale 100) = 22.50
    expect(valueCents(3, 1, 750, 100)).toBe(2_250);
  });

  it("stays exact when the intermediate product exceeds 2^53", () => {
    // 123,456.789012 units at 9,876.543210 per unit.
    const quantity = 123_456_789_012;
    const price = 9_876_543_210;
    expect(quantity * price * 100).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    // Exact value 1,219,326,311.24487... -> 121,932,631,124 cents
    expect(valueCents(quantity, SCALE, price, SCALE)).toBe(121_932_631_124);
    // The exact intermediate product, which a float could not hold.
    expect(BigInt(quantity) * BigInt(price) * 100n).toBe(121_932_631_124_487_120_852_000n);
  });

  it("throws when the result is too large for a safe integer", () => {
    expect(() => valueCents(Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER, 1)).toThrow(
      RangeError,
    );
  });

  it("rejects non-integer inputs and non-positive scales", () => {
    expect(() => valueCents(1.5, SCALE, 1, SCALE)).toThrow(RangeError);
    expect(() => valueCents(1, 0, 1, SCALE)).toThrow(RangeError);
    expect(() => valueCents(1, SCALE, 1, -1)).toThrow(RangeError);
  });
});
