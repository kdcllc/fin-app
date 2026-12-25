import { ValidationError } from "../core";

/** The one sentence shown for any failure that is not meant for the user to read. */
export const GENERIC_ERROR_TEXT = "Something went wrong. Try again.";

/** Shown when the user's mail program cannot be opened for a mailto link. */
export const MAIL_PROGRAM_ERROR_TEXT =
  "Couldn't open your email program. Check that a default email app is set, or copy the email and send it yourself.";

/**
 * The error's own message when it is a `ValidationError` (written for the user); `null` for
 * every other error, whose text may hold database, path or system wording.
 */
export function validationMessage(e: unknown): string | null {
  if (!(e instanceof ValidationError)) return null;
  const m = e.message.trim();
  return m === "" ? null : m;
}
