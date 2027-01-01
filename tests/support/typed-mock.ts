import { vi, type Mock } from "vitest";

/**
 * A mock whose call signature is declared (so `mock.calls[n][i]` and callers type-check) while the
 * implementation ignores its arguments. Writing `vi.fn(async (_path: string) => ...)` for the
 * same purpose trips the unused-variable lint.
 */
export function mockTaking<A extends unknown[]>() {
  return <R>(impl: () => R): Mock<(...args: A) => R> => vi.fn<(...args: A) => R>(impl);
}
