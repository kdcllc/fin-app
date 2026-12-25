import { ValidationError } from "../core";

/** The one sentence shown for any failure that is not meant for the user to read. */
export const GENERIC_ERROR_TEXT = "Something went wrong. Try again.";

/**
 * The error's own message when it is a `ValidationError` (written for the user); `null` for
 * every other error, whose text may hold database, path or system wording.
 */
export function validationMessage(e: unknown): string | null {
  if (!(e instanceof ValidationError)) return null;
  const m = e.message.trim();
  return m === "" ? null : m;
}
