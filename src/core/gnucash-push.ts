/**
 * Planner for pushing fin-app transactions into a GnuCash book.
 *
 * Pure TypeScript over the core repositories: classifies fin-app transactions for the review,
 * builds the writer payload (exact rationals from integer cents) and records a successful push.
 * Sign convention: a GnuCash split value is positive for a debit, the same as fin-app's
 * `splits.amount_cents`, so cents map straight onto the numerator.
 */
import type { LedgerAccount } from "./entities";
import type { GnucashBook, GnucashBookAccount } from "./gnucash-types";
import type {
  PushCandidate,
  PushCandidateStatus,
  PushPayload,
  PushResult,
  PushSplit,
  PushTransaction,
} from "./gnucash-push-types";
import type { AdoptedLink, PushSourceTransaction } from "./repositories/gnucash-pushes";
import type { Repositories } from "./index";

/** GnuCash neutral time: the post date never shows a day off in any time zone. */
const POST_TIME = "10:59:00";
const CURRENCY_NAMESPACES = new Set(["CURRENCY", "ISO4217"]);
/** Transaction values are integer cents, so only currencies with a fraction of 100 can be pushed. */
const CURRENCY_FRACTION = 100;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The push time in GnuCash's stored format (UTC). */
function nowStamp(): string {
  const n = new Date();
  return `${n.getUTCFullYear()}-${pad(n.getUTCMonth() + 1)}-${pad(n.getUTCDate())} ${pad(
    n.getUTCHours(),
  )}:${pad(n.getUTCMinutes())}:${pad(n.getUTCSeconds())}`;
}

/**
 * The default "push from" date: the day after the newest transaction already pushed to this
 * book (`bookPathHash`); with no pushes to it, the day after the newest transaction that came
 * from the GnuCash import (`source = 'gnucash'` or an import link without a push link), else 30
 * days before today.
 */
export async function pushFromDefault(repos: Repositories, bookPathHash: string): Promise<string> {
  const pushed = await repos.gnucashPushes.newestPushedDate(bookPathHash);
  if (pushed !== null) return addDays(pushed, 1);
  const newest = await repos.gnucashPushes.newestImportedDate();
  return newest === null ? addDays(todayIso(), -30) : addDays(newest, 1);
}

/** Exact rational for `cents` at `fraction`, or null when it cannot be represented exactly. */
function toRational(cents: number, fraction: number): { num: number; denom: number } | null {
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(fraction) || fraction <= 0) return null;
  let num: number;
  if (fraction % 100 === 0) {
    num = cents * (fraction / 100);
  } else if (100 % fraction === 0) {
    const step = 100 / fraction;
    if (cents % step !== 0) return null;
    num = cents / step;
  } else {
    return null;
  }
  return Number.isSafeInteger(num) ? { num, denom: fraction } : null;
}

function describe(txn: PushSourceTransaction): string {
  return txn.payee_name ?? txn.memo ?? "";
}

/**
 * The memo written on a split. The payee becomes the GnuCash description, so the transaction
 * memo (which `describe` would otherwise drop) goes on each split that has no memo of its own.
 */
function splitMemo(txn: PushSourceTransaction, split: { memo: string | null }): string {
  if (split.memo !== null && split.memo !== "") return split.memo;
  return txn.payee_name !== null && txn.memo !== null ? txn.memo : "";
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hash of the pushed content: date, description, number and the splits (accounts, cents, memos). */
async function contentHash(txn: PushSourceTransaction): Promise<string> {
  const splits = txn.splits
    .map((s) => [s.account_id, s.amount_cents, s.memo ?? ""] as const)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  return sha256Hex(JSON.stringify([txn.date, describe(txn), txn.check_number ?? "", splits]));
}

interface Context {
  accountsById: Map<number, LedgerAccount>;
  bookAccounts: Map<string, GnucashBookAccount>;
  /** `date|guid:value,...` signature of every book transaction. */
  bookSignatures: Set<string>;
  /** Currency mnemonic -> its fraction (the smallest among the book's accounts in it). */
  currencyFractions: Map<string, number>;
}

/**
 * A currency's fraction as the book's accounts show it. An account may carry a finer SCU, so the
 * smallest fraction among the accounts in that currency is the currency's own.
 */
function currencyFractionsOf(book: GnucashBook): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of book.accounts) {
    if (a.account_type === "ROOT" || !CURRENCY_NAMESPACES.has(a.commodity_namespace)) continue;
    if (!(a.commodity_fraction > 0)) continue;
    const known = out.get(a.commodity_mnemonic);
    if (known === undefined || a.commodity_fraction < known) {
      out.set(a.commodity_mnemonic, a.commodity_fraction);
    }
  }
  return out;
}

async function buildContext(repos: Repositories, book: GnucashBook): Promise<Context> {
  const accounts = await repos.ledger.listAccounts();
  return {
    accountsById: new Map(accounts.map((a) => [a.id, a])),
    bookAccounts: new Map(book.accounts.map((a) => [a.guid, a])),
    bookSignatures: new Set(
      book.transactions.map((t) =>
        signature(
          t.post_date,
          t.splits.map((s) => [s.account_guid, s.value_cents] as const),
        ),
      ),
    ),
    currencyFractions: currencyFractionsOf(book),
  };
}

function signature(date: string, parts: ReadonlyArray<readonly [string, number]>): string {
  return `${date}|${parts
    .map(([g, v]) => `${g}:${v}`)
    .sort()
    .join(",")}`;
}

interface Verdict {
  status: PushCandidateStatus;
  reason?: string;
}

/** Everything R1 says about one transaction apart from the push-link checks. */
function classify(txn: PushSourceTransaction, ctx: Context): Verdict {
  const skip = (reason: string): Verdict => ({ status: "skipped", reason });
  if (txn.imported) return skip("came from the GnuCash import");

  const accounts = txn.splits.map((s) => ctx.accountsById.get(s.account_id));
  if (
    txn.splits.some(
      (s, i) =>
        (s.quantity !== null && s.quantity !== undefined) ||
        (accounts[i]?.commodity_id !== undefined && accounts[i]?.commodity_id !== null),
    )
  ) {
    return skip("investment transaction (share quantities)");
  }
  if (txn.splits.length < 2) return skip("fewer than two splits");

  for (const account of accounts) {
    if (account === undefined || account.gnucash_guid === null) {
      return skip(`account ${account?.name ?? "unknown"} is not mapped to a GnuCash account`);
    }
  }
  const mapped: GnucashBookAccount[] = [];
  for (const account of accounts as LedgerAccount[]) {
    const bookAccount = ctx.bookAccounts.get(account.gnucash_guid as string);
    if (bookAccount === undefined || bookAccount.account_type === "ROOT") {
      return skip(`mapped GnuCash account for ${account.name} is missing in the book`);
    }
    if (bookAccount.placeholder) {
      return skip(`mapped GnuCash account ${bookAccount.full_path} is a placeholder`);
    }
    mapped.push(bookAccount);
  }

  if (txn.splits.reduce((sum, s) => sum + s.amount_cents, 0) !== 0) {
    return skip("unbalanced transaction");
  }
  if (mapped.some((a) => !CURRENCY_NAMESPACES.has(a.commodity_namespace))) {
    return skip("a mapped GnuCash account does not hold a currency");
  }
  if (new Set(mapped.map((a) => a.commodity_mnemonic)).size > 1) {
    return skip("mapped GnuCash accounts use different currencies");
  }
  const currencyFraction = ctx.currencyFractions.get(mapped[0].commodity_mnemonic);
  if (currencyFraction !== CURRENCY_FRACTION) {
    return skip(
      `currency ${mapped[0].commodity_mnemonic} uses a fraction of ${currencyFraction ?? "unknown"}, not ${CURRENCY_FRACTION}`,
    );
  }
  for (let i = 0; i < txn.splits.length; i++) {
    if (toRational(txn.splits[i].amount_cents, mapped[i].commodity_fraction) === null) {
      return skip(`amount cannot be written exactly at ${mapped[i].full_path}'s fraction`);
    }
  }

  const sig = signature(
    txn.date,
    txn.splits.map((s, i) => [mapped[i].guid, s.amount_cents] as const),
  );
  if (ctx.bookSignatures.has(sig)) {
    return { status: "possible_duplicate", reason: "may already be in GnuCash" };
  }
  return { status: "ready" };
}

/** Classify the transactions on or after `opts.pushFrom` for the review, by date. */
export async function planPush(
  repos: Repositories,
  book: GnucashBook,
  opts: { pushFrom: string; bookPathHash: string },
): Promise<PushCandidate[]> {
  const ctx = await buildContext(repos, book);
  const txns = await repos.gnucashPushes.listSince(opts.pushFrom);
  const ids = txns.map((t) => t.id);
  const links = new Map(
    (await repos.gnucashPushes.linksFor(ids, opts.bookPathHash)).map((l) => [l.transaction_id, l]),
  );
  // A moved or renamed book has a new path hash. A transaction pushed under another hash whose
  // txn_guid is in this book is already pushed here: adopt it so it is never offered again.
  const bookGuids = new Set(book.transactions.map((t) => t.txn_guid));
  const adopted: AdoptedLink[] = [];
  for (const other of await repos.gnucashPushes.linksInOtherBooks(ids, opts.bookPathHash)) {
    if (links.has(other.transaction_id) || !bookGuids.has(other.txn_guid)) continue;
    links.set(other.transaction_id, { ...other, book_path_hash: opts.bookPathHash });
    adopted.push({
      transaction_id: other.transaction_id,
      txn_guid: other.txn_guid,
      content_hash: other.content_hash,
      from_push_id: other.push_id,
    });
  }
  if (adopted.length > 0) await repos.gnucashPushes.adoptLinks(opts.bookPathHash, adopted);
  const out: PushCandidate[] = [];
  for (const txn of txns) {
    const link = links.get(txn.id);
    let verdict: Verdict;
    if (link !== undefined) {
      verdict =
        link.content_hash === (await contentHash(txn))
          ? { status: "skipped", reason: "already pushed" }
          : { status: "changed_since_push", reason: "changed since it was pushed" };
    } else {
      verdict = classify(txn, ctx);
    }
    out.push({
      transactionId: txn.id,
      date: txn.date,
      description: describe(txn),
      amountCents: txn.splits.reduce((sum, s) => sum + Math.max(s.amount_cents, 0), 0),
      accounts: txn.splits.map((s) => ctx.accountsById.get(s.account_id)?.name ?? "unknown"),
      status: verdict.status,
      ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    });
  }
  return out;
}

function newGuid(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, "");
}

/**
 * Build the writer payload for the chosen transactions. Only `ready` and `possible_duplicate`
 * transactions are accepted; anything else throws.
 */
export async function buildPayload(
  repos: Repositories,
  book: GnucashBook,
  transactionIds: number[],
  bookPathHash: string,
): Promise<PushPayload> {
  const ctx = await buildContext(repos, book);
  const txns = await repos.gnucashPushes.listByIds(transactionIds);
  const found = new Set(txns.map((t) => t.id));
  for (const id of transactionIds) {
    if (!found.has(id)) throw new Error(`Transaction ${id} not found`);
  }
  const pushed = new Set(
    (await repos.gnucashPushes.linksFor([...found], bookPathHash)).map((l) => l.transaction_id),
  );
  const enterDate = nowStamp();
  const transactions: PushTransaction[] = [];
  for (const txn of txns) {
    if (pushed.has(txn.id)) throw new Error(`Transaction ${txn.id} was already pushed`);
    const verdict = classify(txn, ctx);
    if (verdict.status === "skipped") {
      throw new Error(`Transaction ${txn.id} cannot be pushed: ${verdict.reason}`);
    }
    const splits: PushSplit[] = txn.splits.map((s) => {
      const account = ctx.accountsById.get(s.account_id) as LedgerAccount;
      const bookAccount = ctx.bookAccounts.get(
        account.gnucash_guid as string,
      ) as GnucashBookAccount;
      const r = toRational(s.amount_cents, bookAccount.commodity_fraction) as {
        num: number;
        denom: number;
      };
      return {
        accountGuid: bookAccount.guid,
        // The value is in the transaction currency (fraction 100, integer cents); only the
        // quantity uses the account commodity's SCU.
        valueNum: s.amount_cents,
        valueDenom: 100,
        quantityNum: r.num,
        quantityDenom: r.denom,
        memo: splitMemo(txn, s),
      };
    });
    const mnemonic = (
      ctx.bookAccounts.get(
        (ctx.accountsById.get(txn.splits[0].account_id) as LedgerAccount).gnucash_guid as string,
      ) as GnucashBookAccount
    ).commodity_mnemonic;
    transactions.push({
      localId: txn.id,
      txnGuid: newGuid(),
      currencyMnemonic: mnemonic,
      postDate: `${txn.date} ${POST_TIME}`,
      enterDate,
      description: describe(txn),
      num: txn.check_number ?? "",
      splits,
    });
  }
  return { transactions };
}

/** Stored when the transaction changed between build and record; never equals a SHA-256. */
const CHANGED_BEFORE_RECORD = "changed-before-record";

/** True when the transaction still has exactly the content that was pushed. */
function matchesPayload(
  txn: PushSourceTransaction,
  pushed: PushTransaction | undefined,
  guidByAccount: Map<number, string | null>,
): boolean {
  if (pushed === undefined) return false;
  if (
    pushed.postDate !== `${txn.date} ${POST_TIME}` ||
    pushed.description !== describe(txn) ||
    pushed.num !== (txn.check_number ?? "") ||
    pushed.splits.length !== txn.splits.length
  ) {
    return false;
  }
  const key = (guid: string | null | undefined, cents: number | null, memo: string): string =>
    JSON.stringify([guid ?? null, cents, memo]);
  const want = pushed.splits.map((p) => {
    // value is integer cents at the currency fraction 100; any other denominator never matches
    const cents = p.valueDenom === 100 ? p.valueNum : null;
    return key(p.accountGuid, cents, p.memo);
  });
  const have = txn.splits.map((s) =>
    key(guidByAccount.get(s.account_id), s.amount_cents, splitMemo(txn, s)),
  );
  want.sort();
  have.sort();
  return want.every((k, i) => k === have[i]);
}

/**
 * Record a successful push: the push row, one push link per written transaction (with its content
 * hash) and the `gnucash_import_links` rows, in one transaction. `source` and `external_ref` stay
 * unchanged, so a pushed spreadsheet payment keeps `source = 'xlsx'`.
 */
export async function recordPushResult(
  repos: Repositories,
  result: PushResult,
  payload: PushPayload,
  bookPathHash: string,
): Promise<void> {
  const byLocal = new Map(payload.transactions.map((t) => [t.localId, t.txnGuid]));
  for (const w of result.written) {
    if (byLocal.get(w.localId) !== w.txnGuid) {
      throw new Error(`Written transaction ${w.localId} does not match the payload`);
    }
  }
  const txns = await repos.gnucashPushes.listByIds(result.written.map((w) => w.localId));
  const byId = new Map(txns.map((t) => [t.id, t]));
  const guidByAccount = new Map(
    (await repos.ledger.listAccounts()).map((a) => [a.id, a.gnucash_guid]),
  );
  const payloadByLocal = new Map(payload.transactions.map((t) => [t.localId, t]));
  const links = [];
  for (const w of result.written) {
    const txn = byId.get(w.localId);
    if (txn === undefined) throw new Error(`Transaction ${w.localId} not found`);
    links.push({
      transaction_id: w.localId,
      txn_guid: w.txnGuid,
      content_hash: matchesPayload(txn, payloadByLocal.get(w.localId), guidByAccount)
        ? await contentHash(txn)
        : CHANGED_BEFORE_RECORD,
    });
  }
  await repos.gnucashPushes.recordPush(
    {
      book_path_hash: bookPathHash,
      backup_path: result.backupPath,
      transaction_count: result.written.length,
    },
    links,
  );
}
