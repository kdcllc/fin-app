/**
 * Statement import orchestration: parse dispatch, review plan (dedupe, fuzzy match,
 * suggestions), commit, history, undo and account/profile suggestions.
 * No SQL here; everything goes through `repos.statements` / `repos.ledger`. Money is integer cents.
 */
import { CHECK_NUMBER_MAX_LENGTH, checkNumberFromDescription } from "./check-number";
import type { LedgerAccount, Payee } from "./entities";
import type { Repositories } from "./index";
import {
  loadPayeeMatchContext,
  matchMany,
  statementPayeeName,
  type PayeeMatch,
} from "./payee-match";
import { statementNameKey } from "./payee-key";
import { parseCsvTable } from "./statement-csv";
import { isOfx, parseOfx } from "./statement-ofx";
import { decodeStatementBytes, sha256Hex } from "./statement-text";
import {
  DEFAULT_MATCH_WINDOW_DAYS,
  StatementImportError,
  StatementParseError,
  type AccountStatement,
  type CsvMapping,
  type CsvTable,
  type LineDecision,
  type ParsedStatementFile,
  type PdfImportMeta,
  type PlanMatch,
  type PlanSuggestion,
  type StatementFormat,
  type StatementImportDecisions,
  type StatementImportPlan,
  type StatementImportResult,
  type StatementImportSummary,
  type StatementLine,
  type StatementPlanLine,
  type UnparsedLine,
} from "./statement-types";

const INELIGIBLE_ACCOUNT =
  "Statements can be imported only into an open bank, cash, savings, card or loan account.";

function isEligibleTarget(account: LedgerAccount | null): account is LedgerAccount {
  return (
    account !== null &&
    (account.type === "ASSET" || account.type === "LIABILITY") &&
    !account.placeholder &&
    !account.archived
  );
}

async function requireEligibleTarget(
  repos: Repositories,
  accountId: number,
): Promise<LedgerAccount> {
  const account = await repos.ledger.getAccount(accountId);
  if (!isEligibleTarget(account)) throw new StatementImportError(INELIGIBLE_ACCOUNT);
  return account;
}

/** A bank or savings account keeps a check number in its own column; other accounts never get one read from a description. */
function isCheckAccount(account: LedgerAccount | null): boolean {
  return (
    account !== null &&
    account.type === "ASSET" &&
    (account.subtype === "bank" || account.subtype === "savings")
  );
}

/** Collapse internal whitespace and trim; empty becomes null. */
function cleanPayee(payee: string | null): string | null {
  if (payee === null) return null;
  const cleaned = payee.replace(/\s+/g, " ").trim();
  return cleaned === "" ? null : cleaned;
}

/**
 * Find the live payee a final name means. Order: the matched payee under its own name, an exact
 * name, the matched payee apart from spacing, then the name ignoring case, then ignoring case and
 * irregular spacing. The lowest id wins within a step.
 */
function livePayeeFinder(
  payees: Payee[],
): (given: string, cleaned: string, match: PayeeMatch) => number | null {
  const exact = new Map<string, number>();
  const lower = new Map<string, number>();
  const spaced = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, id: number) => {
    if (!map.has(key)) map.set(key, id);
  };
  for (const p of [...payees].sort((a, b) => a.id - b.id)) {
    add(exact, p.name, p.id);
    add(lower, p.name.toLowerCase(), p.id);
    add(spaced, (cleanPayee(p.name) ?? "").toLowerCase(), p.id);
  }
  const live = new Set(payees.map((p) => p.id));
  return (given, cleaned, match) => {
    // The matched payee may have been archived or deleted since the plan was made.
    const matched = match.payee_id !== null && live.has(match.payee_id) ? match.payee_id : null;
    if (matched !== null && given === match.name) return matched;
    const id = exact.get(given) ?? exact.get(cleaned);
    if (id !== undefined) return id;
    if (matched !== null && cleaned === cleanPayee(match.name)) return matched;
    const key = cleaned.toLowerCase();
    return lower.get(key) ?? spaced.get(key) ?? null;
  };
}

/** The signed amount inside a PDF line key (`pdf:<date>:<cents>:<hash>:<n>`). */
function pdfKeyCents(key: string): number | null {
  const m = /^pdf:[^:]*:(-?\d+):/.exec(key);
  return m === null ? null : Number(m[1]);
}

function lineLabel(line: { date: string; payee: string | null }): string {
  return `${line.date} ${line.payee ?? ""}`;
}

function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

function shiftDate(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * 86_400_000).toISOString().slice(0, 10);
}

/** Decode and hash a statement file; OFX is parsed, CSV is returned as a table awaiting a mapping. */
export async function parseStatementFile(
  fileName: string,
  bytes: Uint8Array,
): Promise<
  | { kind: "ofx"; parsed: ParsedStatementFile; content_hash: string }
  | { kind: "csv"; table: CsvTable; content_hash: string }
> {
  const dot = fileName.lastIndexOf(".");
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : "";
  if (ext === "pdf")
    throw new StatementParseError("PDF statements are imported through the PDF path.");
  const content_hash = await sha256Hex(bytes);
  const text = decodeStatementBytes(bytes);
  if (ext === "ofx" || ext === "qfx") {
    if (!isOfx(text)) {
      throw new StatementParseError(`${fileName} does not contain OFX data.`);
    }
    return { kind: "ofx", parsed: parseOfx(text), content_hash };
  }
  if (ext === "csv") {
    return { kind: "csv", table: parseCsvTable(text), content_hash };
  }
  if (isOfx(text)) {
    return { kind: "ofx", parsed: parseOfx(text), content_hash };
  }
  throw new StatementParseError(
    `Unsupported file: ${fileName} is not an OFX, QFX or CSV statement.`,
  );
}

/**
 * The one suggestion rule: payee default category, then last used counterpart, then Uncategorized.
 * Payee defaults and history for `payeeIds` are loaded once.
 */
async function createSuggester(
  repos: Repositories,
  statementAccountId: number,
  payees: { id: number; default_category_id: number | null }[],
  payeeIds: number[],
): Promise<(payeeId: number | null) => Promise<PlanSuggestion>> {
  const byId = new Map(payees.map((p) => [p.id, p]));
  const accountCache = new Map<number, LedgerAccount | null>();
  async function usableCounterpart(id: number | null): Promise<boolean> {
    if (id === null || id === statementAccountId) return false;
    if (!accountCache.has(id)) accountCache.set(id, await repos.ledger.getAccount(id));
    const account = accountCache.get(id) ?? null;
    return account !== null && !account.placeholder && !account.archived;
  }
  const history = new Map<number, number>();
  if (payeeIds.length > 0) {
    for (const h of await repos.statements.lastCounterparts(payeeIds, statementAccountId)) {
      if (!history.has(h.payee_id)) history.set(h.payee_id, h.account_id);
    }
  }
  const uncategorized = await repos.ledger.getSystemAccount("uncategorized");
  return async (payeeId) => {
    const payee = payeeId === null ? null : (byId.get(payeeId) ?? null);
    if (payee !== null && (await usableCounterpart(payee.default_category_id))) {
      return { account_id: payee.default_category_id as number, source: "payee_default" };
    }
    if (payee !== null) {
      const last = history.get(payee.id);
      if (last !== undefined) return { account_id: last, source: "payee_history" };
    }
    if (uncategorized === null)
      throw new StatementImportError("The Uncategorized account is missing.");
    return { account_id: uncategorized.id, source: "uncategorized" };
  };
}

/** The category suggestion for one payee on one statement account (the plan's rule, for a changed payee). */
export async function suggestCounterpart(
  repos: Repositories,
  payeeId: number | null,
  statementAccountId: number,
): Promise<PlanSuggestion> {
  const payees = payeeId === null ? [] : await repos.payees.list();
  const suggest = await createSuggester(
    repos,
    statementAccountId,
    payees,
    payeeId === null ? [] : [payeeId],
  );
  return suggest(payeeId);
}

/** Build the review plan for one statement against one account. */
export async function planStatementImport(
  repos: Repositories,
  input: {
    account_id: number;
    format: StatementFormat;
    source_file: string;
    content_hash: string;
    statement: AccountStatement;
    /** Absent = null. */
    csv_profile?: { header_signature: string; mapping: CsvMapping } | null;
    /** PDF only: extraction method, opening balance and gate result. */
    pdf?: PdfImportMeta;
  },
  options?: {
    /** Absent = DEFAULT_MATCH_WINDOW_DAYS. */
    dateWindowDays?: number;
  },
): Promise<StatementImportPlan> {
  const { statement } = input;
  const window = options?.dateWindowDays ?? DEFAULT_MATCH_WINDOW_DAYS;
  if (!Number.isInteger(window) || window < 0 || window > 31) {
    throw new StatementImportError("The match window must be a whole number of days from 0 to 31.");
  }
  const target = await requireEligibleTarget(repos, input.account_id);
  if (statement.currency !== null && statement.currency !== "USD") {
    throw new StatementImportError(
      `Statement currency ${statement.currency} is not supported; only USD statements can be imported.`,
    );
  }
  if (statement.lines.length === 0 && statement.unparsed.length > 0) {
    throw new StatementImportError(
      `No line of this statement could be read (${statement.unparsed.length} unreadable).`,
    );
  }
  if (
    statement.lines.length === 0 &&
    statement.unparsed.length === 0 &&
    statement.ledger_balance === null
  ) {
    throw new StatementImportError("The statement has no transactions and no balance.");
  }

  // Duplicate keys and zero amounts leave the reviewable lines and surface as unparsed.
  const unparsed: UnparsedLine[] = [...statement.unparsed];
  const kept: StatementLine[] = [];
  const seen = new Set<string>();
  for (const line of statement.lines) {
    const location = `line ${lineLabel(line)}`;
    if (seen.has(line.line_key)) {
      unparsed.push({ raw: line.raw, reason: "duplicate transaction id in this file", location });
      continue;
    }
    seen.add(line.line_key);
    if (line.amount_cents === 0) {
      unparsed.push({ raw: line.raw, reason: "zero amount", location });
      continue;
    }
    kept.push(line);
  }
  // A bank or savings account: an empty check number is read from the description of a money-out
  // line, in every format. A number from the file always wins; the description stays as it is.
  if (isCheckAccount(target)) {
    for (let i = 0; i < kept.length; i += 1) {
      const line = kept[i];
      if (line.amount_cents >= 0 || (line.check_number ?? "").trim() !== "") continue;
      const found = checkNumberFromDescription(line.payee, { bareDigits: input.format === "pdf" });
      if (found !== null) kept[i] = { ...line, check_number: found };
    }
  }

  const records = new Map<string, "created" | "linked" | "ignored">();
  if (kept.length > 0) {
    for (const r of await repos.statements.listLineRecords(input.account_id, [
      ...new Set(
        kept.flatMap((l) =>
          l.previous_line_key === undefined ? [l.line_key] : [l.line_key, l.previous_line_key],
        ),
      ),
    ])) {
      records.set(r.line_key, r.action);
    }
  }

  // Fuzzy matching: lines in (date, file order), each candidate used at most once.
  const status = new Map<string, "new" | "match" | "already_imported" | "ignored_before">();
  const matches = new Map<string, PlanMatch>();
  const toMatch: StatementLine[] = [];
  // Each record stands for one line. A line takes the record under its own key; a line without one
  // takes the record under its previous key, when the line holding it can move to its own previous.
  const holders = new Map<string, StatementLine>();
  for (const line of kept) if (records.has(line.line_key)) holders.set(line.line_key, line);
  const takePrevious = (line: StatementLine, tried: Set<string>): boolean => {
    const key = line.previous_line_key;
    if (key === undefined || !records.has(key) || tried.has(key)) return false;
    tried.add(key);
    const holder = holders.get(key);
    if (holder !== undefined && !takePrevious(holder, tried)) return false;
    holders.set(key, line);
    return true;
  };
  for (const line of kept) if (!records.has(line.line_key)) takePrevious(line, new Set());
  const recordOf = new Map([...holders].map(([key, line]) => [line.line_key, records.get(key)]));
  let oppositeCount = 0;
  for (const line of kept) {
    const rec = recordOf.get(line.line_key);
    if (!records.has(line.line_key) && line.previous_line_key !== undefined) {
      const before = pdfKeyCents(line.previous_line_key);
      if (
        (rec === "created" || rec === "linked") &&
        before !== null &&
        before < 0 !== line.amount_cents < 0
      ) {
        oppositeCount += 1;
      }
    }
    if (rec === "created" || rec === "linked") status.set(line.line_key, "already_imported");
    else if (rec === "ignored") status.set(line.line_key, "ignored_before");
    else toMatch.push(line);
  }
  if (toMatch.length > 0) {
    const dates = toMatch.map((l) => l.date).sort();
    const candidates = await repos.statements.listMatchCandidates(
      input.account_id,
      shiftDate(dates[0], -window),
      shiftDate(dates[dates.length - 1], window),
    );
    const used = new Set<number>();
    const ordered = toMatch
      .map((line, index) => ({ line, index }))
      .sort((a, b) =>
        a.line.date < b.line.date ? -1 : a.line.date > b.line.date ? 1 : a.index - b.index,
      );
    for (const { line } of ordered) {
      let best: (typeof candidates)[number] | null = null;
      let bestDiff = Infinity;
      for (const c of candidates) {
        if (used.has(c.transaction_id) || c.amount_cents !== line.amount_cents) continue;
        const diff = Math.abs(dayNumber(c.date) - dayNumber(line.date));
        if (diff > window) continue;
        if (
          diff < bestDiff ||
          (diff === bestDiff && best !== null && c.transaction_id < best.transaction_id)
        ) {
          best = c;
          bestDiff = diff;
        }
      }
      if (best === null) {
        status.set(line.line_key, "new");
      } else {
        used.add(best.transaction_id);
        status.set(line.line_key, "match");
        matches.set(line.line_key, {
          transaction_id: best.transaction_id,
          date: best.date,
          payee_name: best.payee_name,
          memo: best.memo,
          reconcile_state: best.reconcile_state,
        });
      }
    }
  }

  // Payee matches (payees and aliases loaded once) and counterpart suggestions.
  const cleanedPayees = kept.map((l) => cleanPayee(l.payee));
  const { payees, aliasByKey } = await loadPayeeMatchContext(repos, cleanedPayees);
  const matchesByLine = matchMany(cleanedPayees, payees, aliasByKey);
  const matchedIds = [
    ...new Set(matchesByLine.map((m) => m.payee_id).filter((id): id is number => id !== null)),
  ];
  const suggester = await createSuggester(repos, input.account_id, payees, matchedIds);

  const lines: StatementPlanLine[] = [];
  for (let i = 0; i < kept.length; i += 1) {
    const line = kept[i];
    const payee_match = matchesByLine[i];
    lines.push({
      ...line,
      payee: cleanedPayees[i],
      status: status.get(line.line_key) ?? "new",
      match: matches.get(line.line_key) ?? null,
      payee_id: payee_match.payee_id,
      payee_match,
      suggestion: await suggester(payee_match.payee_id),
    });
  }

  const profile = input.csv_profile ?? null;
  return {
    account_id: input.account_id,
    format: input.format,
    source_file: input.source_file,
    content_hash: input.content_hash,
    statement_key: statement.key?.statement_key ?? null,
    csv_profile:
      profile === null
        ? null
        : {
            header_signature: profile.mapping.has_header ? profile.header_signature : "",
            mapping: profile.mapping,
          },
    period_start: statement.period_start,
    period_end: statement.period_end,
    ledger_balance: statement.ledger_balance,
    lines,
    unparsed,
    ...(oppositeCount > 0 ? { opposite_direction_count: oppositeCount } : {}),
    ...(input.pdf !== undefined ? { pdf: input.pdf } : {}),
  };
}

/** Commit a plan with the user's decisions in one atomic batch. */
export async function commitStatementImport(
  repos: Repositories,
  plan: StatementImportPlan,
  decisions: StatementImportDecisions,
  options?: { fail_after_statement_count?: number },
): Promise<StatementImportResult> {
  // PDF gate, the same rule as pdfReviewReadiness / pdfImportAllowed: all checks pass, or the
  // balance equation passes, or the user confirmed the lines.
  // Accepted risk: balances read but period dates missing gives `warnings` readiness and imports without a tick, storing a NULL opening balance.
  if (plan.format === "pdf") {
    const pdf = plan.pdf;
    // The balance equation is worked out again from the plan's own lines and balances: a caller's
    // "checks.ok" never outranks arithmetic that visibly fails (ledger sign on both sides).
    const contradicted =
      pdf !== undefined &&
      pdf.opening_balance_cents !== null &&
      plan.ledger_balance !== null &&
      pdf.opening_balance_cents + plan.lines.reduce((sum, l) => sum + l.amount_cents, 0) !==
        plan.ledger_balance.amount_cents;
    const allowed =
      pdf !== undefined &&
      (pdf.confirmed_by_user === true ||
        (!contradicted &&
          (pdf.checks.ok || pdf.checks.checks.some((c) => c.id === "balance_equation" && c.ok))));
    if (!allowed) {
      throw new StatementImportError(
        'This PDF statement did not pass its balance checks. Tick "I checked these lines against my statement" to import it.',
      );
    }
  }
  await requireEligibleTarget(repos, plan.account_id);

  type Created = {
    line: StatementPlanLine;
    counterpart: number;
    payeeName: string | null;
    userSetPayee: boolean;
    /** The final name as given, before whitespace is collapsed. */
    givenName: string | null;
  };
  const created: Created[] = [];
  const linked: { line_key: string; transaction_id: number }[] = [];
  const ignored: { line_key: string }[] = [];
  let skipped = 0;
  const accountCache = new Map<number, LedgerAccount | null>();

  for (const line of plan.lines) {
    const explicit = Object.prototype.hasOwnProperty.call(decisions.lines, line.line_key)
      ? decisions.lines[line.line_key]
      : undefined;
    if (line.status === "already_imported" || line.status === "ignored_before") {
      if (explicit !== undefined) {
        throw new StatementImportError(
          `Line ${line.line_key} was already imported and cannot be changed.`,
        );
      }
      skipped += 1;
      continue;
    }
    const decision: LineDecision =
      explicit ??
      (line.status === "match"
        ? ({ action: "link" } as const)
        : ({
            action: "import",
            counterpart_account_id: line.suggestion.account_id,
            payee_name:
              line.payee_match.name ??
              (line.payee === null ? null : statementPayeeName(line.payee)),
          } as const));
    if (decision.action === "ignore") {
      ignored.push({ line_key: line.line_key });
    } else if (decision.action === "link") {
      if (line.status !== "match" || line.match === null) {
        throw new StatementImportError(
          `Line ${lineLabel(line)} has no matching transaction to link.`,
        );
      }
      linked.push({ line_key: line.line_key, transaction_id: line.match.transaction_id });
    } else {
      const id = decision.counterpart_account_id;
      if (!accountCache.has(id)) accountCache.set(id, await repos.ledger.getAccount(id));
      const account = accountCache.get(id) ?? null;
      if (account === null || account.placeholder || account.archived || id === plan.account_id) {
        throw new StatementImportError(
          `Line ${lineLabel(line)}: choose an open category or account other than the statement account.`,
        );
      }
      created.push({
        line,
        counterpart: id,
        payeeName: cleanPayee(decision.payee_name),
        userSetPayee: decision.payee_set_by_user === true,
        givenName: decision.payee_name,
      });
    }
  }

  // Resolve payees: reuse a live one, create the rest once per case-insensitive name.
  const findPayee = created.some((c) => c.payeeName !== null)
    ? livePayeeFinder(await repos.payees.list())
    : () => null;
  type PayeeRef = { payee_id: number } | { name: string };
  const toCreate = new Map<string, string>(); // lower-case -> first-seen spelling
  const payeeRefs = new Map<Created, PayeeRef>();
  for (const c of created) {
    if (c.givenName === null || c.payeeName === null) continue;
    const id = findPayee(c.givenName, c.payeeName, c.line.payee_match);
    if (id !== null) {
      payeeRefs.set(c, { payee_id: id });
      continue;
    }
    const key = c.payeeName.toLowerCase();
    const name = toCreate.get(key) ?? c.payeeName;
    toCreate.set(key, name);
    payeeRefs.set(c, { name });
  }
  const refOf = (c: Created): PayeeRef | null => payeeRefs.get(c) ?? null;
  const refKey = (r: PayeeRef) => ("payee_id" in r ? `id:${r.payee_id}` : `name:${r.name}`);

  // Remember statement names only where the user set the payee; conflicting lines write nothing.
  const aliasPayees = new Map<string, Map<string, PayeeRef>>();
  for (const c of created) {
    const ref = refOf(c);
    if (!c.userSetPayee || ref === null) continue;
    const key = statementNameKey(c.line.payee);
    if (key === null) continue;
    const refs = aliasPayees.get(key) ?? new Map<string, PayeeRef>();
    refs.set(refKey(ref), ref);
    aliasPayees.set(key, refs);
  }
  const aliases: NonNullable<Parameters<typeof repos.statements.commitImport>[0]["aliases"]> = [];
  for (const [alias_key, refs] of aliasPayees) {
    if (refs.size !== 1) continue;
    const [payee] = refs.values();
    aliases.push({ alias_key, payee });
  }

  const statementAccount = await repos.ledger.getAccount(plan.account_id);
  const statementIsBank = isCheckAccount(statementAccount);

  const result = await repos.statements.commitImport({
    account_id: plan.account_id,
    format: plan.format,
    source_file: plan.source_file,
    content_hash: plan.content_hash,
    period_start: plan.period_start,
    period_end: plan.period_end,
    ledger_balance: plan.ledger_balance,
    statement_key: plan.statement_key,
    csv_profile: plan.csv_profile,
    ...(plan.format === "pdf" && plan.pdf
      ? {
          // Both halves or neither: migration 0016 requires the pair to be NULL together.
          ...(plan.pdf.opening_balance_cents !== null && plan.pdf.opening_balance_date !== null
            ? {
                opening_balance: {
                  amount_cents: plan.pdf.opening_balance_cents,
                  date: plan.pdf.opening_balance_date,
                },
              }
            : {}),
          extraction_method: plan.pdf.method,
          checks_json: JSON.stringify({
            ...plan.pdf.checks,
            confirmed_by_user: plan.pdf.confirmed_by_user === true,
          }),
        }
      : {}),
    payees_to_create: [...toCreate.values()],
    aliases,
    created: created.map((c) => {
      const payee = refOf(c);
      const { check_number: check, memo } = c.line;
      // A bank or savings account keeps the number in its own column; anything else (or a number
      // that does not fit) keeps it in the memo so it is never dropped.
      const stored = check === null ? null : check.trim() === "" ? null : check.trim();
      const inColumn =
        stored !== null && statementIsBank && stored.length <= CHECK_NUMBER_MAX_LENGTH;
      return {
        line_key: c.line.line_key,
        date: c.line.date,
        amount_cents: c.line.amount_cents,
        payee,
        memo:
          inColumn || check === null
            ? memo
            : memo === null
              ? `Check ${check}`
              : `Check ${check} — ${memo}`,
        check_number: inColumn ? stored : null,
        counterpart_account_id: c.counterpart,
      };
    }),
    linked,
    ignored,
    skipped_count: skipped,
    unparsed_count: plan.unparsed.length,
    ...(options?.fail_after_statement_count !== undefined
      ? { fail_after_statement_count: options.fail_after_statement_count }
      : {}),
  });
  return result;
}

/** List past imports, newest first, optionally for one account. */
export async function listStatementImports(
  repos: Repositories,
  accountId?: number,
): Promise<StatementImportSummary[]> {
  return repos.statements.listImports(accountId);
}

/** Undo an import: delete the transactions it created and restore the links it made. */
export async function undoStatementImport(
  repos: Repositories,
  importId: number,
): Promise<{ deleted_transactions: number; restored_links: number }> {
  return repos.statements.undoImport(importId);
}

const DELETE_UNDONE_ONLY_MESSAGE = "Only an undone import can be deleted.";

/**
 * What deleting an undone import needs, read fresh from the database: its archived file and
 * whether any other import uses the same file (same path, or same content hash: one file can be
 * stored under two path strings on a shared book used from two machines).
 */
export async function prepareUndoneImportDelete(
  repos: Repositories,
  importId: number,
): Promise<{ archivedPath: string | null; sharedWithOthers: boolean }> {
  const archive = await repos.statements.getUndoneImportArchive(importId);
  if (archive === null) throw new StatementImportError(DELETE_UNDONE_ONLY_MESSAGE);
  const sharedWithOthers = await repos.statements.archiveSharedWithOthers(
    importId,
    archive.archivedPath,
    archive.archivedSha256,
  );
  return { archivedPath: archive.archivedPath, sharedWithOthers };
}

/** Delete the history row of an undone import; refuses an import that is not undone. */
export async function deleteUndoneStatementImport(
  repos: Repositories,
  importId: number,
): Promise<void> {
  if (!(await repos.statements.deleteUndoneImport(importId))) {
    throw new StatementImportError(DELETE_UNDONE_ONLY_MESSAGE);
  }
}

async function eligibleAccountId(repos: Repositories, id: number): Promise<number | null> {
  return isEligibleTarget(await repos.ledger.getAccount(id)) ? id : null;
}

/** Suggest the account a statement belongs to from its OFX account key. */
export async function suggestAccountForStatement(
  repos: Repositories,
  statement: AccountStatement,
): Promise<number | null> {
  if (statement.key === null) return null;
  const id = await repos.statements.findStatementAccount(statement.key.statement_key);
  return id === null ? null : eligibleAccountId(repos, id);
}

/** Suggest a saved CSV profile whose header matches the table. */
export async function suggestCsvProfile(
  repos: Repositories,
  table: CsvTable,
): Promise<{ account_id: number; mapping: CsvMapping } | null> {
  const profile =
    (await repos.statements.findCsvProfile(table.header_signature)) ??
    (await repos.statements.findCsvProfile(""));
  if (profile === null) return null;
  return (await eligibleAccountId(repos, profile.account_id)) === null ? null : profile;
}
