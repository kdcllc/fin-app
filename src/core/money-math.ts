/**
 * Shared integer money arithmetic (pure). All quantity x price math goes through BigInt so
 * products above 2^53 stay exact; results are checked back into the safe-integer range.
 */

/** Integer division of `n` by non-zero `d`, rounding half away from zero. */
export function divRoundHalfAway(n: bigint, d: bigint): bigint {
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const q = (2n * abs + d) / (2n * d);
  return negative ? -q : q;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function toSafeBigInt(value: number, name: string): bigint {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer, got ${value}`);
  }
  return BigInt(value);
}

/**
 * Value in cents of `quantity` units at `price`, where the stored quantity is the real
 * quantity times `quantityScale` and the stored price is price per whole unit times
 * `priceScale` (in currency units). Computes
 * round_half_away(quantity * price * 100 / (quantityScale * priceScale)) in BigInt.
 * Throws a RangeError when an input is not a safe integer, a scale is not positive, or the
 * result falls outside the safe-integer range.
 */
export function valueCents(
  quantity: number,
  quantityScale: number,
  price: number,
  priceScale: number,
): number {
  const q = toSafeBigInt(quantity, "quantity");
  const qs = toSafeBigInt(quantityScale, "quantityScale");
  const p = toSafeBigInt(price, "price");
  const ps = toSafeBigInt(priceScale, "priceScale");
  if (qs <= 0n || ps <= 0n) {
    throw new RangeError("quantityScale and priceScale must be positive");
  }
  const cents = divRoundHalfAway(q * p * 100n, qs * ps);
  if (cents > MAX_SAFE || cents < -MAX_SAFE) {
    throw new RangeError("valueCents result exceeds Number.MAX_SAFE_INTEGER");
  }
  return Number(cents);
}
