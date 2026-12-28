/** Planner for pushing fin-app transactions into a GnuCash book (scaffold; filled by a later task). */
import type { GnucashBook } from "./gnucash-types";
import type { PushCandidate, PushPayload, PushResult } from "./gnucash-push-types";
import type { Repositories } from "./index";

/**
 * The default "push from" date: the day after the newest transaction with `source = 'gnucash'`
 * or a `gnucash_import_links` row, else 30 days before today.
 */
export async function pushFromDefault(repos: Repositories): Promise<string> {
  void repos;
  throw new Error("not implemented");
}

/** Classify the transactions on or after `opts.pushFrom` for the review. */
export async function planPush(
  repos: Repositories,
  book: GnucashBook,
  opts: { pushFrom: string },
): Promise<PushCandidate[]> {
  void [repos, book, opts];
  throw new Error("not implemented");
}

/** Build the writer payload for the chosen transactions. */
export async function buildPayload(
  repos: Repositories,
  book: GnucashBook,
  transactionIds: number[],
): Promise<PushPayload> {
  void [repos, book, transactionIds];
  throw new Error("not implemented");
}

/** Record a successful push (push row, push links and import links). */
export async function recordPushResult(
  repos: Repositories,
  result: PushResult,
  payload: PushPayload,
  bookPathHash: string,
): Promise<void> {
  void [repos, result, payload, bookPathHash];
  throw new Error("not implemented");
}
