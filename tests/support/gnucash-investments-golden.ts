/**
 * The invented investments GnuCash book as the Rust reader returns it. The JSON is produced by
 * `read_book_sqlite` on `tests/fixtures/gnucash/investments-book.sql` (see the fixtures README),
 * so the TypeScript tests consume the real reader's output instead of a re-implementation of it.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GnucashBook } from "../../src/core";

export const INVESTMENTS_BOOK_GOLDEN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/gnucash/investments-book-output.json",
);

/** A fresh copy each call, so a test may change it freely. */
export function readInvestmentsBook(): GnucashBook {
  return JSON.parse(readFileSync(INVESTMENTS_BOOK_GOLDEN, "utf8")) as GnucashBook;
}
