/**
 * Statement import orchestration: parse dispatch, review plan (dedupe, fuzzy match,
 * suggestions), commit, history, undo and account/profile suggestions.
 * No SQL here; everything goes through `repos.statements` / `repos.ledger`. Money is integer cents.
 */
import type { LedgerAccount } from "./entities";
import type { Repositories } from "./index";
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

async function requireEligibleTarget(repos: Repositories, accountId: number): Promise<void> {
  const account = await repos.ledger.getAccount(accountId);
  if (!isEligibleTarget(account)) throw new StatementImportError(INELIGIBLE_ACCOUNT);
}

/** Collapse internal whitespace and trim; empty becomes null. */
function cleanPayee(payee: string | null): string | null {
  if (payee === null) return null;
  const cleaned = payee.replace(/\s+/g, " ").trim();
  return cleaned === "" ? null : cleaned;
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
  await requireEligibleTarget(repos, input.account_id);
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

  const records = new Map<string, "created" | "linked" | "ignored">();
  if (kept.length > 0) {
    for (const r of await repos.statements.listLineRecords(
      input.account_id,
      kept.map((l) => l.line_key),
    )) {
      records.set(r.line_key, r.action);
    }
  }

  // Fuzzy matching: lines in (date, file order), each candidate used at most once.
  const status = new Map<string, "new" | "match" | "already_imported" | "ignored_before">();
  const matches = new Map<string, PlanMatch>();
  const toMatch: StatementLine[] = [];
  for (const line of kept) {
    const rec = records.get(line.line_key);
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

  // Payees and counterpart suggestions.
  const cleanedNames = [
    ...new Set(kept.map((l) => cleanPayee(l.payee)).filter((n): n is string => n !== null)),
  ];
  const payeeByName = new Map<string, { id: number; default_category_id: number | null }>();
  if (cleanedNames.length > 0) {
    for (const p of await repos.statements.findPayeesByName(cleanedNames)) {
      const key = p.name.toLowerCase();
      if (!payeeByName.has(key)) payeeByName.set(key, p);
    }
  }
  const accountCache = new Map<number, LedgerAccount | null>();
  async function usableCounterpart(id: number | null): Promise<boolean> {
    if (id === null || id === input.account_id) return false;
    if (!accountCache.has(id)) accountCache.set(id, await repos.ledger.getAccount(id));
    const account = accountCache.get(id) ?? null;
    return account !== null && !account.placeholder && !account.archived;
  }
  const payeeIds = [...new Set([...payeeByName.values()].map((p) => p.id))];
  const history = new Map<number, number>();
  if (payeeIds.length > 0) {
    for (const h of await repos.statements.lastCounterparts(payeeIds, input.account_id)) {
      if (!history.has(h.payee_id)) history.set(h.payee_id, h.account_id);
    }
  }
  const uncategorized = await repos.ledger.getSystemAccount("uncategorized");

  const lines: StatementPlanLine[] = [];
  for (const line of kept) {
    const cleaned = cleanPayee(line.payee);
    const payee = cleaned === null ? null : (payeeByName.get(cleaned.toLowerCase()) ?? null);
    let suggestion: PlanSuggestion | null = null;
    if (payee !== null && (await usableCounterpart(payee.default_category_id))) {
      suggestion = { account_id: payee.default_category_id as number, source: "payee_default" };
    } else if (payee !== null) {
      const last = history.get(payee.id);
      if (last !== undefined) suggestion = { account_id: last, source: "payee_history" };
    }
    if (suggestion === null) {
      if (uncategorized === null) {
        throw new StatementImportError("The Uncategorized account is missing.");
      }
      suggestion = { account_id: uncategorized.id, source: "uncategorized" };
    }
    lines.push({
      ...line,
      payee: cleaned,
      status: status.get(line.line_key) ?? "new",
      match: matches.get(line.line_key) ?? null,
      payee_id: payee?.id ?? null,
      suggestion,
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
    const allowed =
      pdf !== undefined &&
      (pdf.checks.ok ||
        pdf.checks.checks.some((c) => c.id === "balance_equation" && c.ok) ||
        pdf.confirmed_by_user === true);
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
    const decision =
      explicit ??
      (line.status === "match"
        ? ({ action: "link" } as const)
        : ({
            action: "import",
            counterpart_account_id: line.suggestion.account_id,
            payee_name: line.payee,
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
      created.push({ line, counterpart: id, payeeName: cleanPayee(decision.payee_name) });
    }
  }

  // Resolve payees: reuse existing, create the rest once per case-insensitive name.
  const names = [
    ...new Set(created.map((c) => c.payeeName).filter((n): n is string => n !== null)),
  ];
  const existing = new Map<string, number>();
  if (names.length > 0) {
    for (const p of await repos.statements.findPayeesByName(names)) {
      const key = p.name.toLowerCase();
      if (!existing.has(key)) existing.set(key, p.id);
    }
  }
  const toCreate = new Map<string, string>(); // lower-case -> first-seen spelling
  for (const c of created) {
    if (c.payeeName === null) continue;
    const key = c.payeeName.toLowerCase();
    if (!existing.has(key) && !toCreate.has(key)) toCreate.set(key, c.payeeName);
  }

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
    created: created.map((c) => {
      const key = c.payeeName?.toLowerCase() ?? null;
      const payeeId = key === null ? undefined : existing.get(key);
      const payee =
        c.payeeName === null
          ? null
          : payeeId !== undefined
            ? { payee_id: payeeId }
            : { name: toCreate.get(key as string) as string };
      const { check_number: check, memo } = c.line;
      return {
        line_key: c.line.line_key,
        date: c.line.date,
        amount_cents: c.line.amount_cents,
        payee,
        memo: check === null ? memo : memo === null ? `Check ${check}` : `Check ${check} — ${memo}`,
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
