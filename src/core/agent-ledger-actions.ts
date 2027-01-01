/**
 * Confirmable chat actions that write to the ledger: create an account and add a payment,
 * deposit or transfer. The prepare tools resolve and validate and save nothing; the card runs
 * `executeLedgerAction` after the user confirms. Money is integer cents parsed from digits.
 * Keep the tool specs short: they share the model's context window with the history.
 */
import {
  clean,
  dayGap,
  addDays,
  display,
  parseDate,
  pickByName,
  candidateList,
  resolveActionPayee,
  resolveCategory,
  resolveFundingAccount,
  toCents,
} from "./agent-action-helpers";
import type { AgentTool, ToolResult } from "./agent-tool-types";
import {
  AgentToolError,
  bad,
  bool,
  defineTool,
  get,
  makeProvenance,
  normalizeText,
  obj,
  success,
  text,
  type Args,
  type Schema,
} from "./agent-tools";
import type { Account, AccountSubtype } from "./entities";
import { EntityInUseError, ForeignKeyViolationError, ValidationError } from "./errors";
import type { Repositories } from "./index";
import { createIncome, createTransfer, setOpeningBalance } from "./ledger";
import { ALLOWED_SUBTYPES } from "./ledger-action-types";
import type {
  AddTransactionAction,
  CreateAccountAction,
  LedgerAction,
  LedgerActionOutcome,
  LedgerActionSummary,
} from "./ledger-action-types";
import { createManualPayment } from "./payment-entry";

/** Prefix of this module's action tools (`ledger_prepare_create_account`). */
export const LEDGER_TOOL_PREFIX = "ledger_prepare_";

/** String parameter whose name says it all: no description keeps the tool spec short. */
const plain = (extra: Partial<Schema> = {}): Schema => ({
  type: "string",
  maxLength: 2000,
  ...extra,
});

export const LEDGER_PROMPT = [
  "To create an account call ledger_prepare_create_account; for a payment, deposit or transfer call ledger_prepare_add_transaction.",
  'They only prepare; never say it was done; say "review and confirm the card".',
  "If one asks, ask the user; never guess.",
].join("\n");

const DUPLICATE_DAYS = 3;
const SUBTYPES: Record<string, AccountSubtype> = {
  bank: "bank",
  checking: "bank",
  cash: "cash",
  savings: "savings",
  "credit card": "credit_card",
  credit_card: "credit_card",
  credit: "credit_card",
  loan: "loan",
};
const KIND_LABEL: Record<string, string> = {
  ASSET: "Asset",
  LIABILITY: "Liability",
  INCOME: "Income",
  EXPENSE: "Expense",
  EQUITY: "Equity",
};
const SUBTYPE_LABEL: Record<AccountSubtype, string> = {
  bank: "checking / bank",
  cash: "cash",
  savings: "savings",
  credit_card: "credit card",
  loan: "loan",
};

const pathKey = (s: string): string =>
  s
    .toLowerCase()
    .replace(/\s*:\s*/g, ":")
    .trim();

// ---------------------------------------------------------------------------
// ledger_prepare_create_account

const createAccount = defineTool(
  `${LEDGER_TOOL_PREFIX}create_account`,
  "Prepares a new account. Saves nothing.",
  obj(
    {
      name: plain({ minLength: 1 }),
      parent: plain(),
      subtype: text("checking, savings, cash, credit card, loan."),
      opening_balance: { type: "number" },
      date: plain({ format: "date" }),
    },
    ["name", "parent"],
  ),
  async (args: Args, ctx): Promise<ToolResult> => {
    const name = clean(get<string>(args, "name") ?? "");
    if (name === "") bad("name is required");
    if (name.includes(":")) {
      throw new AgentToolError(
        "needs_input",
        `a ":" separates account levels, so it cannot be part of the name "${name}"; ask the user for a name without ":" and which existing account it belongs under (parent)`,
      );
    }
    const parentText = (get<string>(args, "parent") ?? "").trim();
    if (parentText === "") bad("parent is required");
    const subtypeText = get<string>(args, "subtype");
    let subtype: AccountSubtype | null = null;
    if (subtypeText !== undefined && subtypeText.trim() !== "") {
      subtype = SUBTYPES[normalizeText(subtypeText)] ?? null;
      if (subtype === null) bad("subtype must be checking, savings, cash, credit card or loan");
    }
    const openingArg = get<number>(args, "opening_balance");
    const openingCents = openingArg === undefined ? null : toCents(openingArg, "opening_balance");
    const dateArg = get<string>(args, "date");
    const date = dateArg === undefined ? ctx.today : parseDate(dateArg, "date");

    const nodes = await ctx.repos.agentQueries.accountTree();
    const key = pathKey(parentText);
    const steps: ((n: (typeof nodes)[number]) => boolean)[] = [
      (n) => pathKey(n.path) === key,
      (n) => normalizeText(n.name) === normalizeText(parentText),
      (n) => pathKey(n.path).endsWith(`:${key}`),
      (n) => /^[1-9]\d*$/.test(parentText) && n.id === Number(parentText),
    ];
    let parent: (typeof nodes)[number] | null = null;
    for (const step of steps) {
      const hits = nodes.filter(step);
      if (hits.length === 1) {
        parent = hits[0];
        break;
      }
      if (hits.length > 1) {
        throw new AgentToolError(
          "ambiguous",
          `more than one account matches "${clean(parentText)}"; ask the user which of: ${candidateList(
            hits.map((h) => ({ label: h.path, text: h.path })),
            parentText,
            "call list_accounts to see them all",
          )}`,
        );
      }
    }
    if (parent === null) {
      throw new AgentToolError(
        "not_found",
        `no parent account matches "${clean(parentText)}"; ask the user which of: ${candidateList(
          nodes.map((n) => ({ label: n.path, text: n.path })),
          parentText,
          "call list_accounts to see them all",
        )}`,
      );
    }
    if (parent.archived) {
      throw new AgentToolError("closed_account", `the parent "${clean(parent.path)}" is closed`);
    }
    const type = parent.type;
    if (subtype !== null && type !== "ASSET" && type !== "LIABILITY") {
      const listFor = (k: "ASSET" | "LIABILITY"): string =>
        (ALLOWED_SUBTYPES[k] ?? []).map((s) => SUBTYPE_LABEL[s]).join(", ");
      throw new AgentToolError(
        "needs_input",
        `a subtype applies to asset and liability accounts only, not a ${KIND_LABEL[type]} account; ask the user to drop the subtype or pick a parent of the right kind (asset: ${listFor("ASSET")}; liability: ${listFor("LIABILITY")})`,
      );
    }
    const allowedSubtypes = ALLOWED_SUBTYPES[type] ?? [];
    if (subtype !== null && !allowedSubtypes.includes(subtype)) {
      throw new AgentToolError(
        "needs_input",
        `${SUBTYPE_LABEL[subtype]} does not fit a ${KIND_LABEL[type]} account; ask the user to choose one of: ${allowedSubtypes
          .map((s) => SUBTYPE_LABEL[s])
          .join(", ")}`,
      );
    }
    if (openingCents !== null && type === "EQUITY") {
      throw new AgentToolError(
        "opening_balance_not_allowed",
        "an equity account cannot take an opening balance",
      );
    }
    const siblings = nodes.filter((n) => n.parentId === parent.id);
    if (siblings.some((n) => normalizeText(n.name) === normalizeText(name))) {
      throw new AgentToolError(
        "already_exists",
        `"${name}" already exists under "${clean(parent.path)}"`,
      );
    }
    const warnings: string[] = [];
    const elsewhere = nodes.filter(
      (n) => n.parentId !== parent.id && normalizeText(n.name) === normalizeText(name),
    );
    if (elsewhere.length > 0) {
      warnings.push(
        `An account named “${name}” also exists under ${elsewhere.map((n) => clean(n.path)).join(", ")}.`,
      );
    }
    const fullPath = `${clean(parent.path)}:${name}`;
    const rows = [
      { label: "Account", value: fullPath },
      {
        label: "Kind",
        value: `${KIND_LABEL[type]}${subtype === null ? "" : ` (${SUBTYPE_LABEL[subtype]})`}`,
      },
    ];
    if (openingCents !== null) {
      rows.push(
        { label: "Opening balance", value: display(openingCents) },
        { label: "As of", value: date },
      );
    }
    const action: CreateAccountAction = {
      kind: "create_account",
      name,
      parentId: parent.id,
      parentPath: clean(parent.path),
      type,
      subtype,
      openingCents,
      date,
    };
    const summary: LedgerActionSummary = {
      title: `Create account ${fullPath}`,
      lines: rows,
      warnings,
    };
    return success(
      { action, summary } as unknown as Record<string, unknown>,
      makeProvenance([], [], { prepared: action.kind }),
    );
  },
);

// ---------------------------------------------------------------------------
// ledger_prepare_add_transaction

/** A funding account by text; a closed one gets its own error code. */
async function ownAccount(
  repos: Repositories,
  ctx: Parameters<typeof resolveFundingAccount>[0],
  accountText: string | undefined,
  what: string,
): Promise<Account> {
  let account: Account;
  try {
    account = await resolveFundingAccount(ctx, accountText, null);
  } catch (e) {
    if (e instanceof AgentToolError && accountText !== undefined) {
      const key = normalizeText(accountText);
      const closed = (await repos.accounts.list({ includeArchived: true })).find(
        (a) => a.archived && normalizeText(a.name) === key,
      );
      if (closed !== undefined) {
        throw new AgentToolError("closed_account", `${what} "${clean(closed.name)}" is closed`);
      }
    }
    throw e;
  }
  return vetAccount(repos, account, what);
}

/** Closed and holding checks every funding account passes, named or fallback. */
async function vetAccount(repos: Repositories, account: Account, what: string): Promise<Account> {
  if (account.archived) {
    throw new AgentToolError("closed_account", `${what} "${clean(account.name)}" is closed`);
  }
  const ledgerRow = await repos.ledger.getAccount(account.id);
  if (ledgerRow?.commodity_id != null) {
    throw new AgentToolError(
      "bad_args",
      `${what} "${clean(account.name)}" is a holding account; use an ordinary account`,
    );
  }
  return account;
}

/** The open income account the payee's past deposits used most, or null without history. */
async function usualIncomeAccount(
  ctx: Parameters<typeof resolveFundingAccount>[0],
  payeeId: number,
  open: readonly { id: number; name: string }[],
): Promise<{ id: number; name: string } | null> {
  const { rows } = await ctx.repos.agentQueries.listSplits(
    { payeeIds: [payeeId], accountTypes: ["INCOME"] },
    500,
    0,
  );
  const uses = new Map<number, number>();
  for (const r of rows) uses.set(r.accountId, (uses.get(r.accountId) ?? 0) + 1);
  let best: { id: number; name: string } | null = null;
  let bestCount = 0;
  for (const n of open) {
    const c = uses.get(n.id) ?? 0;
    if (c > bestCount) {
      best = n;
      bestCount = c;
    }
  }
  return best;
}

const addTransaction = defineTool(
  `${LEDGER_TOOL_PREFIX}add_transaction`,
  "Prepares a payment, deposit or transfer. Saves nothing.",
  obj(
    {
      kind: plain({ enum: ["payment", "deposit", "transfer"] }),
      date: plain({ format: "date" }),
      amount: { type: "number" },
      payee: plain(),
      account: text("Transfer: source."),
      to_account: plain(),
      category: plain(),
      memo: plain(),
      new_payee: bool("User said create payee.", false),
    },
    ["kind", "amount"],
  ),
  async (args: Args, ctx): Promise<ToolResult> => {
    const repos = ctx.repos;
    const txKind = get<AddTransactionAction["txKind"]>(args, "kind");
    if (txKind !== "payment" && txKind !== "deposit" && txKind !== "transfer") {
      bad("kind must be payment, deposit or transfer");
    }
    const cents = toCents(get<number>(args, "amount"), "amount");
    const dateArg = get<string>(args, "date");
    const date = dateArg === undefined ? ctx.today : parseDate(dateArg, "date");
    const memoArg = get<string>(args, "memo")?.trim();
    const memo = memoArg === undefined || memoArg === "" ? null : clean(memoArg);
    const accountText = get<string>(args, "account");
    const warnings: string[] = [];
    const rows: { label: string; value: string }[] = [];

    let payee: Awaited<ReturnType<typeof resolveActionPayee>> = null;
    let payeeAction: AddTransactionAction["payee"] = null;
    let categoryId: number | null = null;
    let categoryName: string | null = null;
    let usualIncome = false;
    let toAccountId: number | null = null;
    let account: Account;

    if (txKind === "transfer") {
      if (get<string>(args, "category") !== undefined) bad("a transfer takes no category");
      const toText = get<string>(args, "to_account");
      if (accountText === undefined || toText === undefined) {
        bad("a transfer needs account (from) and to_account");
      }
      account = await ownAccount(repos, ctx, accountText, "the from account");
      const to = await ownAccount(repos, ctx, toText, "the to account");
      if (to.id === account.id) bad("a transfer needs two different accounts");
      toAccountId = to.id;
      rows.push(
        { label: "From", value: clean(account.name) },
        { label: "To", value: clean(to.name) },
      );
    } else {
      const payeeText = (get<string>(args, "payee") ?? "").trim();
      if (payeeText === "") bad("payee is required");
      payee = await resolveActionPayee(ctx, payeeText, get<boolean>(args, "new_payee") === true);
      payeeAction = payee === null ? { newName: clean(payeeText) } : { id: payee.id };
      if (payee === null) warnings.push(`New payee “${clean(payeeText)}” will be created.`);
      if (accountText !== undefined) {
        account = await ownAccount(repos, ctx, accountText, "the account");
      } else {
        // Fall back to the payee's usual account, or the only account; it gets the same checks.
        const defaultId = payee?.default_account_id ?? null;
        const usual =
          (defaultId === null ? null : await repos.accounts.get(defaultId)) ??
          (await resolveFundingAccount(ctx, undefined, payee));
        try {
          account = await vetAccount(repos, usual, "the usual account");
        } catch (e) {
          if (!(e instanceof AgentToolError)) throw e;
          throw new AgentToolError(
            "needs_input",
            `${e.message}; ask the user which account paid it, and do not use that one`,
          );
        }
      }
      const categoryArg = get<string>(args, "category");
      if (txKind === "payment") {
        if (categoryArg !== undefined) {
          const cat = await resolveCategory(ctx, categoryArg);
          categoryId = cat.id;
          categoryName = cat.name;
        } else if (payee?.default_category_id != null) {
          categoryId = payee.default_category_id;
          categoryName = (await repos.categories.get(categoryId))?.name ?? null;
        }
      } else {
        const income = (await repos.agentQueries.accountTree()).filter(
          (n) => n.type === "INCOME" && !n.placeholder && !n.archived,
        );
        if (income.length === 0) {
          throw new AgentToolError("not_found", "the book has no income account for a deposit");
        }
        if (categoryArg === undefined && payee !== null) {
          const usual = await usualIncomeAccount(ctx, payee.id, income);
          if (usual !== null) {
            categoryId = usual.id;
            categoryName = usual.name;
            usualIncome = true;
          }
        }
        if (categoryArg === undefined && categoryId === null) {
          throw new AgentToolError(
            "needs_input",
            `which income account is this deposit for? ask the user which of: ${candidateList(
              income.map((n) => ({ label: n.path, text: n.path })),
              "",
              "call list_accounts to see them all",
            )}`,
          );
        }
        if (categoryArg !== undefined) {
          const picked = pickByName(
            income.map((n) => ({ ...n, name: n.name })),
            categoryArg.split(":").pop() ?? categoryArg,
            "income account",
          );
          categoryId = picked.id;
          categoryName = picked.name;
        }
      }
      rows.push({
        label: "Payee",
        value:
          payee === null ? `${clean(get<string>(args, "payee") ?? "")} (new)` : clean(payee.name),
      });
      rows.push({
        label: txKind === "payment" ? "Paid from" : "Deposited to",
        value: clean(account.name),
      });
      rows.push({
        label: txKind === "payment" ? "Category" : "Income account",
        value:
          categoryName === null
            ? "Uncategorized"
            : `${clean(categoryName)}${usualIncome ? ", usual for this payee" : ""}`,
      });
    }
    rows.push({ label: "Amount", value: display(cents) }, { label: "Date", value: date });
    if (memo !== null) rows.push({ label: "Memo", value: memo });

    // Possible duplicate: same amount near the date, with the same payee or account pair.
    const near = await repos.ledger.listSplitsForAccount(account.id, {
      from: addDays(date, -DUPLICATE_DAYS),
      to: addDays(date, DUPLICATE_DAYS),
    });
    for (const s of near) {
      if (Math.abs(s.amount_cents) !== cents || dayGap(s.date, date) > DUPLICATE_DAYS) continue;
      let same: boolean;
      if (txKind === "transfer") {
        const other = await repos.ledger.getTransaction(s.transaction_id);
        same = other?.splits.some((x) => x.account_id === toAccountId) ?? false;
      } else {
        same = payee !== null && s.payee_id === payee.id;
      }
      if (same) {
        warnings.push(
          `A similar ${display(cents)} transaction is already in the book on ${s.date}.`,
        );
        break;
      }
    }

    const action: AddTransactionAction = {
      kind: "add_transaction",
      txKind,
      date,
      amountCents: cents,
      payee: payeeAction,
      accountId: account.id,
      toAccountId,
      categoryId,
      memo,
    };
    const noun = txKind === "payment" ? "payment" : txKind === "deposit" ? "deposit" : "transfer";
    const summary: LedgerActionSummary = {
      title: `Add ${display(cents)} ${noun}`,
      lines: rows,
      warnings,
    };
    return success(
      { action, summary } as unknown as Record<string, unknown>,
      makeProvenance([], [], { prepared: action.kind }),
    );
  },
);

/** The ledger action tools: two prepare tools, both save nothing. */
export function createLedgerToolCatalog(): AgentTool[] {
  return [createAccount, addTransaction];
}

// ---------------------------------------------------------------------------
// Executor (runs only after the user confirms the card)

const validation = (e: unknown): string | null =>
  e instanceof ValidationError ||
  e instanceof EntityInUseError ||
  e instanceof ForeignKeyViolationError
    ? e.message
    : null;

async function performCreateAccount(
  repos: Repositories,
  a: CreateAccountAction,
): Promise<LedgerActionOutcome> {
  const parent = await repos.ledger.getAccount(a.parentId);
  if (parent === null || parent.archived) {
    return { ok: false, message: "The parent account is no longer open; ask again." };
  }
  const all = await repos.ledger.listAccounts();
  if (
    all.some((x) => x.parent_id === parent.id && normalizeText(x.name) === normalizeText(a.name))
  ) {
    return { ok: false, message: `"${a.name}" already exists under that parent.` };
  }
  const created = await repos.ledger.insertAccount({
    name: a.name,
    type: a.type,
    subtype: a.subtype,
    parent_id: parent.id,
  });
  if (a.openingCents !== null) {
    try {
      await setOpeningBalance(repos.ledger, created.id, a.date, a.openingCents);
    } catch (e) {
      // Not one database transaction: remove the account so nothing half-done stays.
      await repos.ledger.deleteAccount(created.id).catch(() => undefined);
      throw e;
    }
  }
  const opening =
    a.openingCents === null ? "" : ` with an opening balance of ${display(a.openingCents)}`;
  return {
    ok: true,
    message: `Created account ${a.parentPath}:${a.name}${opening}.`,
    accountId: created.id,
  };
}

async function performAddTransaction(
  repos: Repositories,
  a: AddTransactionAction,
): Promise<LedgerActionOutcome> {
  return repos.withTransaction(async (tx) => {
    const open = async (id: number): Promise<void> => {
      const acct = await tx.ledger.getAccount(id);
      if (acct === null || acct.archived) {
        throw new ValidationError("An account is no longer open; ask again.");
      }
    };
    await open(a.accountId);
    if (a.toAccountId !== null) await open(a.toAccountId);
    let payeeId: number | null = null;
    if (a.payee !== null) {
      if ("id" in a.payee) {
        const payee = await tx.payees.get(a.payee.id);
        if (payee === null || payee.archived) {
          throw new ValidationError("The payee is no longer available; ask again.");
        }
        payeeId = payee.id;
      } else {
        const wanted = a.payee.newName.trim().toLowerCase();
        const existing = (await tx.payees.list()).find(
          (p) => p.name.trim().toLowerCase() === wanted,
        );
        payeeId = (existing ?? (await tx.payees.insert({ name: a.payee.newName.trim() }))).id;
      }
    }
    let transactionId: number;
    if (a.txKind === "transfer") {
      transactionId = (
        await createTransfer(tx.ledger, {
          date: a.date,
          amount_cents: a.amountCents,
          fromAccountId: a.accountId,
          toAccountId: a.toAccountId as number,
          memo: a.memo,
        })
      ).id;
    } else if (a.txKind === "deposit") {
      if (a.categoryId === null) throw new ValidationError("A deposit needs an income account.");
      transactionId = (
        await createIncome(tx.ledger, {
          date: a.date,
          amount_cents: a.amountCents,
          depositAccountId: a.accountId,
          incomeAccountId: a.categoryId,
          payee_id: payeeId,
          memo: a.memo,
        })
      ).id;
    } else {
      if (payeeId === null) throw new ValidationError("A payment needs a payee.");
      transactionId = (
        await createManualPayment(tx, {
          payee_id: payeeId,
          account_id: a.accountId,
          category_id: a.categoryId,
          date: a.date,
          amount_cents: a.amountCents,
          memo: a.memo,
        })
      ).id;
    }
    const noun =
      a.txKind === "payment" ? "payment" : a.txKind === "deposit" ? "deposit" : "transfer";
    return {
      ok: true as const,
      message: `Added a ${display(a.amountCents)} ${noun} on ${a.date}.`,
      accountId: a.accountId,
      transactionId,
    };
  });
}

const claimed = new WeakMap<Repositories, Map<string, Promise<LedgerActionOutcome>>>();

/**
 * Runs the confirmed action; validation problems come back as `{ ok: false }`. With a
 * `claimKey` (the stored proposal's id) the same proposal runs once: a second call returns the
 * first call's outcome and writes nothing. A failed first run is forgotten so a retry can run.
 */
export function executeLedgerAction(
  repos: Repositories,
  action: LedgerAction,
  claimKey?: string,
): Promise<LedgerActionOutcome> {
  if (claimKey === undefined) return runLedgerAction(repos, action);
  let byKey = claimed.get(repos);
  if (byKey === undefined) {
    byKey = new Map();
    claimed.set(repos, byKey);
  }
  const first = byKey.get(claimKey);
  if (first !== undefined) return first;
  const run = guardedRun(repos, action, claimKey).then((outcome) => {
    if (!outcome.ok) byKey.delete(claimKey);
    return outcome;
  });
  byKey.set(claimKey, run);
  return run;
}

/**
 * A keyed call (`call-<id>`) also checks the stored row, so a reload (a fresh in-memory claim)
 * cannot run a proposal that is already finalized or was never confirmed.
 */
async function guardedRun(
  repos: Repositories,
  action: LedgerAction,
  claimKey: string,
): Promise<LedgerActionOutcome> {
  const id = /^call-(\d+)$/.exec(claimKey);
  if (id !== null) {
    const row = await repos.chat.getToolCallAction(Number(id[1]));
    if (row === null || row.actionResultJson !== null || row.actionStatus !== "confirmed") {
      return {
        ok: false,
        message: "This action was already handled or is not confirmed, so nothing was written.",
      };
    }
  }
  return runLedgerAction(repos, action);
}

async function runLedgerAction(
  repos: Repositories,
  action: LedgerAction,
): Promise<LedgerActionOutcome> {
  try {
    return action.kind === "create_account"
      ? await performCreateAccount(repos, action)
      : await performAddTransaction(repos, action);
  } catch (err) {
    const known = validation(err);
    if (known !== null) return { ok: false, message: known };
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `unexpected error: ${detail}` };
  }
}

// ---------------------------------------------------------------------------
// Write intent: the ledger write tools are offered only when the turn may need them

const WRITE_VERBS =
  /\b(add(ed|ing)?|creat(e|ed|ing)|record(ed|ing)?|pa(y|id|ying)|deposit(ed|ing)?|buy|bought|buying|purchas(e|ed|ing)|transfer(red|ring)?|mak(e|ing)|made|log(ged|ging)?|enter(ed|ing)?|mov(e|ed|ing)|book(ed|ing)?|charg(e|ed|ing)|receiv(e|ed|ing)|open(ed|ing)? (an? |the |my )?(new )?(\w+ ){0,2}account|set(ting)? up|new (\w+ ){0,2}account|start(ed|ing)? (an? |the |my )?(new )?(\w+ ){0,2}account|(need|want|wish)(s|ed)? (to (have|get|open|start|set up|create|make) )?(an? |the |my )?(new )?(\w+ ){0,2}account)\b/i;
const WRITE_NOUNS = /\b(payments?|deposits?|transfers?|purchases?)\b/i;
const READ_START = /^\s*(what|how|show|list|which|when|why|compare)\b/i;
/** A question about the past or a total ("Did I pay…", "Total payments…?"): a read, whatever nouns it has. */
const PAST_OR_TOTAL_QUESTION = /^\s*(did|have|has|was|were|total|sum|count)\b/i;
/** A past-tense opener that also asks to record ("Was charged $45 at X, add it"): not a read. */
const RECORD_REQUEST = /\b(add|log|record|enter|save|book)\b/i;
const MONEY_AMOUNT = /\$\s?\d|\b\d+\.\d{2}\b|\b\d[\d,]*(\.\d+)?\s+dollars?\b/i;

/** The slice of an earlier chat message the intent check reads. */
export interface IntentMessage {
  role: string;
  content?: string;
  toolCalls?: readonly { name: string }[];
}

/**
 * Whether the user's question looks like a request to write to the ledger (add, create, record,
 * pay, deposit, buy, transfer, open an account, set up; any tense) or answers a ledger tool's
 * question or card from the turn before. Unsure means yes: a missed request costs more than
 * the tool specs' share of the context window.
 */
export function isLedgerWriteRequest(question: string, earlier: readonly IntentMessage[]): boolean {
  if (
    PAST_OR_TOTAL_QUESTION.test(question) &&
    !(RECORD_REQUEST.test(question) && !/\?\s*$/.test(question))
  ) {
    return false;
  }
  if (WRITE_VERBS.test(question)) return true;
  // A plain read question never offers the tools; the nouns and amounts below only count otherwise.
  if (!READ_START.test(question)) {
    if (WRITE_NOUNS.test(question)) return true;
    // Unsure means yes: a message with a money amount offers the tools.
    if (MONEY_AMOUNT.test(question)) return true;
  }
  let lastAt = -1;
  for (let i = earlier.length - 1; i >= 0; i--) {
    if (earlier[i].role === "assistant") {
      lastAt = i;
      break;
    }
  }
  if (lastAt < 0) return false;
  const last = earlier[lastAt];
  if (last.toolCalls?.some((c) => c.name.startsWith(LEDGER_TOOL_PREFIX))) return true;
  // A plain-text clarifying question keeps the write intent of the request it asked about.
  if (last.content?.trim().endsWith("?")) {
    for (let j = lastAt - 1; j >= 0; j--) {
      if (earlier[j].role !== "user") continue;
      return isLedgerWriteRequest(earlier[j].content ?? "", earlier.slice(0, j));
    }
  }
  return false;
}
