/**
 * GnuCash investment accounts as staged files (read-only: the book is a `GnucashBook` the Rust
 * reader already returned; nothing here opens a file).
 *
 * One `ParsedInvestmentFile` per brokerage parent, the parent account of the book's STOCK and
 * MUTUAL accounts. Each such account is one security. A transaction that touches one becomes
 * one staged line (see `classify`); anything that fits no kind is listed as unparsed with the
 * GnuCash guid and description, never dropped. Prices of those securities ride along in
 * `prices`; price rows of commodities with no investment account (for example currency pairs)
 * are not investment data and are not staged.
 */
import { brokerageParents, brokerageCashTransactions, cashParentOf } from "../gnucash-full-import";
import type {
  GnucashBook,
  GnucashBookAccount,
  GnucashBookSplit,
  GnucashBookTransaction,
  GnucashPrice,
} from "../gnucash-types";
import {
  IMPORT_PRICE_SCALE,
  IMPORT_QUANTITY_SCALE,
  fitidLineKey,
  makeStagedLine,
  type ParsedInvestmentFile,
  type StagedInvestmentLine,
  type StagedPrice,
  type StagedSecurity,
  type UnparsedItem,
} from "./import-types";

const INVESTMENT_TYPES: ReadonlySet<string> = new Set(["STOCK", "MUTUAL"]);

function isInvestment(account: GnucashBookAccount | undefined): account is GnucashBookAccount {
  return account !== undefined && INVESTMENT_TYPES.has(account.account_type);
}

function securityOf(account: GnucashBookAccount): StagedSecurity {
  const cusip = account.commodity_cusip ?? null;
  const fullname = (account.commodity_fullname ?? "").trim();
  return {
    cusip: cusip !== null && cusip.trim() !== "" ? cusip.trim() : null,
    symbol: account.commodity_mnemonic.trim() === "" ? null : account.commodity_mnemonic.trim(),
    name: fullname !== "" ? fullname : account.commodity_mnemonic,
    kind: account.account_type === "MUTUAL" ? "mutual_fund" : "stock",
  };
}

/** `num/denom` shares as an integer string scaled by IMPORT_QUANTITY_SCALE; null when inexact. */
function scaledQuantity(num: number, denom: number): string | null {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(denom) || denom <= 0) return null;
  const scaled = BigInt(num) * BigInt(IMPORT_QUANTITY_SCALE);
  if (scaled % BigInt(denom) !== 0n) return null;
  return (scaled / BigInt(denom)).toString();
}

/** `num/denom` as an integer scaled by IMPORT_PRICE_SCALE, rounded half up; null when not positive. */
function scaledPrice(num: number, denom: number): number | null {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(denom) || num <= 0 || denom <= 0) {
    return null;
  }
  const numerator = BigInt(num) * BigInt(IMPORT_PRICE_SCALE);
  const rounded = (numerator * 2n + BigInt(denom)) / (BigInt(denom) * 2n);
  const value = Number(rounded);
  return Number.isSafeInteger(value) ? value : null;
}

type Classified = { line: StagedInvestmentLine } | { reason: string };

interface TxnContext {
  txn: GnucashBookTransaction;
  accounts: Map<string, GnucashBookAccount>;
  /** The brokerage parent's guid: cash splits below it need no counter account. */
  parentGuid: string | null;
}

function sum(splits: GnucashBookSplit[]): number {
  return splits.reduce((total, split) => total + split.value_cents, 0);
}

function classify(ctx: TxnContext): Classified {
  const { txn, accounts } = ctx;
  const stock: GnucashBookSplit[] = [];
  const income: GnucashBookSplit[] = [];
  const expense: GnucashBookSplit[] = [];
  const cash: GnucashBookSplit[] = [];
  for (const split of txn.splits) {
    const account = accounts.get(split.account_guid);
    if (account === undefined) return { reason: `split on unknown account ${split.account_guid}` };
    if (INVESTMENT_TYPES.has(account.account_type)) stock.push(split);
    else if (account.account_type === "INCOME") income.push(split);
    else if (account.account_type === "EXPENSE") expense.push(split);
    else cash.push(split);
  }

  const isMarker = (split: GnucashBookSplit): boolean =>
    split.value_cents === 0 && (split.quantity_num ?? 0) === 0;
  const real = stock.filter((split) => !isMarker(split));
  const markers = stock.filter(isMarker);
  const nonZeroCash = cash.filter((split) => split.value_cents !== 0);
  const cashAccounts = new Set(nonZeroCash.map((split) => split.account_guid));
  if (cashAccounts.size > 1) return { reason: "cash in more than one account" };
  const cashAccount =
    nonZeroCash.length > 0 ? (accounts.get(nonZeroCash[0].account_guid) ?? null) : null;
  const counter =
    cashAccount !== null &&
    cashAccount.guid !== ctx.parentGuid &&
    cashAccount.parent_guid !== ctx.parentGuid
      ? cashAccount.full_path
      : null;
  const fees = sum(expense);
  const cashTotal = sum(nonZeroCash);

  if (real.length > 1) return { reason: "more than one security in one transaction" };

  const base = {
    date: txn.post_date,
    source_location: `gnucash:txn:${txn.txn_guid}`,
    counter_account_hint: counter,
  };

  // A dividend: no shares move; the marker split names the security, the income split the source.
  if (real.length === 0) {
    const markerAccounts = new Set(markers.map((split) => split.account_guid));
    if (markerAccounts.size !== 1 || income.length === 0 || nonZeroCash.length === 0) {
      return { reason: "no split pattern fits (dividend needs one security, income and cash)" };
    }
    if (cashTotal <= 0 || cashTotal + sum(income) + fees !== 0) {
      return { reason: "dividend amounts do not balance" };
    }
    const account = accounts.get(markers[0].account_guid);
    if (!isInvestment(account)) return { reason: "no investment account on the dividend" };
    return {
      line: makeStagedLine({
        ...base,
        kind: "dividend",
        security: securityOf(account),
        quantity: "0",
        amount_cents: cashTotal,
        memo: markers[0].memo || txn.description || null,
        line_key: fitidLineKey(`gnc:${markers[0].split_guid}`),
      }),
    };
  }

  const split = real[0];
  const account = accounts.get(split.account_guid);
  if (!isInvestment(account)) return { reason: "no investment account on the trade" };
  const quantity = scaledQuantity(split.quantity_num ?? 0, split.quantity_denom ?? 0);
  if (quantity === null) {
    return { reason: `quantity ${split.quantity_num}/${split.quantity_denom} is not exact` };
  }
  const security = securityOf(account);
  const memo = split.memo || txn.description || null;
  const line_key = fitidLineKey(`gnc:${split.split_guid}`);
  const value = split.value_cents;
  const shares = BigInt(quantity);

  if (value === 0 && shares !== 0n) {
    // Quantity changes with zero value are a split; everything else on it must be zero too.
    if (sum(txn.splits.filter((s) => s !== split)) !== 0 || nonZeroCash.length > 0) {
      return { reason: "stock split with non-zero cash or other value" };
    }
    return {
      line: makeStagedLine({
        ...base,
        kind: "split",
        security,
        quantity,
        amount_cents: 0,
        memo,
        line_key,
      }),
    };
  }
  if (value > 0 && shares > 0n) {
    if (nonZeroCash.length > 0) {
      if (income.length > 0 || cashTotal + value + fees !== 0) {
        return { reason: "buy amounts do not balance" };
      }
      return {
        line: makeStagedLine({
          ...base,
          kind: "buy",
          security,
          quantity,
          amount_cents: cashTotal,
          fees_cents: fees,
          memo,
          line_key,
        }),
      };
    }
    if (income.length > 0 && fees === 0 && value + sum(income) === 0) {
      // Shares bought with the dividend itself: no cash moves.
      return {
        line: makeStagedLine({
          ...base,
          kind: "reinvested_dividend",
          security,
          quantity,
          amount_cents: value,
          memo,
          line_key,
        }),
      };
    }
    return { reason: "no split pattern fits (buy without cash or dividend income)" };
  }
  if (value < 0 && shares < 0n) {
    if (nonZeroCash.length === 0 || cashTotal + value + sum(income) + fees !== 0) {
      return { reason: "sell amounts do not balance" };
    }
    return {
      line: makeStagedLine({
        ...base,
        kind: "sell",
        security,
        quantity,
        amount_cents: cashTotal,
        fees_cents: fees,
        memo,
        line_key,
      }),
    };
  }
  return { reason: "no split pattern fits (quantity and value disagree)" };
}

function unparsedFor(txn: GnucashBookTransaction, reason: string): UnparsedItem {
  return {
    location: `gnucash:txn:${txn.txn_guid}`,
    content: `${txn.txn_guid} ${txn.description} - ${reason}`,
  };
}

/** A cash-only brokerage transaction as one cash, interest or fee line. */
function classifyCash(
  txn: GnucashBookTransaction,
  accounts: Map<string, GnucashBookAccount>,
  parentGuid: string,
  parents: ReadonlySet<string>,
): Classified {
  const own: GnucashBookSplit[] = [];
  const other: GnucashBookSplit[] = [];
  for (const split of txn.splits) {
    const account = accounts.get(split.account_guid);
    if (account === undefined) return { reason: `split on unknown account ${split.account_guid}` };
    if (cashParentOf(account, parents) === parentGuid) own.push(split);
    else if (split.value_cents !== 0) other.push(split);
  }
  const moving = own.filter((split) => split.value_cents !== 0);
  if (moving.length === 0) return { reason: "no cash moves in the brokerage" };
  const total = sum(moving);
  if (total + sum(other) !== 0) return { reason: "cash amounts do not balance" };
  const counters = new Set(other.map((split) => split.account_guid));
  if (counters.size === 0) return { reason: "cash moves only inside the brokerage" };
  if (counters.size > 1) return { reason: "cash against more than one account" };
  const counter = accounts.get(other[0].account_guid);
  if (counter === undefined) return { reason: "cash against an unknown account" };
  const kind: StagedInvestmentLine["kind"] =
    counter.account_type === "INCOME" && total > 0
      ? "interest"
      : counter.account_type === "EXPENSE" && total < 0
        ? "fee"
        : total > 0
          ? "cash_in"
          : "cash_out";
  return {
    line: makeStagedLine({
      kind,
      date: txn.post_date,
      amount_cents: total,
      memo: moving[0].memo || txn.description || null,
      source_location: `gnucash:txn:${txn.txn_guid}`,
      counter_account_hint: kind === "cash_in" || kind === "cash_out" ? counter.full_path : null,
      line_key: fitidLineKey(`gnc:${moving[0].split_guid}`),
    }),
  };
}

/** One staged file per stock or mutual-fund account tree of the book. */
export function gnucashInvestmentFiles(
  book: GnucashBook,
  bookCurrency: string,
): ParsedInvestmentFile[] {
  const accounts = new Map(book.accounts.map((account) => [account.guid, account]));

  // Investment accounts grouped by their brokerage parent.
  const byParent = new Map<string, GnucashBookAccount[]>();
  for (const account of book.accounts) {
    if (!isInvestment(account)) continue;
    const key = account.parent_guid ?? "";
    const group = byParent.get(key) ?? [];
    group.push(account);
    byParent.set(key, group);
  }
  const hintOf = (parentKey: string): string => {
    const parent = accounts.get(parentKey);
    return parent !== undefined && parent.full_path !== "" ? parent.full_path : "(book root)";
  };
  const parentKeys = [...byParent.keys()].sort((a, b) => {
    const [ha, hb] = [hintOf(a), hintOf(b)];
    return ha < hb ? -1 : ha > hb ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
  const parentOfAccount = new Map<string, string>();
  for (const [key, group] of byParent) for (const a of group) parentOfAccount.set(a.guid, key);

  const files = new Map<string, ParsedInvestmentFile>(
    parentKeys.map((key) => [
      key,
      {
        source: "gnucash",
        account_hint: hintOf(key),
        lines: [],
        unparsed: [],
        prices: [],
      } satisfies ParsedInvestmentFile,
    ]),
  );

  const parents = brokerageParents(book);
  const cashOnly = brokerageCashTransactions(book);
  for (const txn of book.transactions) {
    const touched = [
      ...new Set(
        txn.splits
          .map((split) => parentOfAccount.get(split.account_guid))
          .filter((key): key is string => key !== undefined),
      ),
    ].sort((a, b) => parentKeys.indexOf(a) - parentKeys.indexOf(b));
    const cashParentKey = cashOnly.get(txn.txn_guid);
    const cashFile = cashParentKey === undefined ? undefined : files.get(cashParentKey);
    if (touched.length === 0 && cashParentKey !== undefined && cashFile !== undefined) {
      // Cash-only brokerage transaction: one cash line in the brokerage's file.
      if (txn.currency_mnemonic !== bookCurrency) {
        cashFile.unparsed.push(
          unparsedFor(
            txn,
            `currency ${txn.currency_mnemonic} is not the book currency ${bookCurrency}`,
          ),
        );
        continue;
      }
      const cash = classifyCash(txn, accounts, cashParentKey, parents);
      if ("line" in cash) cashFile.lines.push(cash.line);
      else cashFile.unparsed.push(unparsedFor(txn, cash.reason));
      continue;
    }
    if (touched.length === 0) continue;
    const file = files.get(touched[0]);
    if (file === undefined) continue;
    if (touched.length > 1) {
      file.unparsed.push(unparsedFor(txn, "touches securities of more than one brokerage account"));
      continue;
    }
    if (txn.currency_mnemonic !== bookCurrency) {
      file.unparsed.push(
        unparsedFor(
          txn,
          `currency ${txn.currency_mnemonic} is not the book currency ${bookCurrency}`,
        ),
      );
      continue;
    }
    const result = classify({ txn, accounts, parentGuid: touched[0] === "" ? null : touched[0] });
    if ("line" in result) file.lines.push(result.line);
    else file.unparsed.push(unparsedFor(txn, result.reason));
  }

  // Prices go to the file that holds the security (the first one when several do).
  const owner = new Map<string, { file: ParsedInvestmentFile; security: StagedSecurity }>();
  for (const key of parentKeys) {
    const file = files.get(key);
    if (file === undefined) continue;
    for (const account of byParent.get(key) ?? []) {
      if (!owner.has(account.commodity_mnemonic)) {
        owner.set(account.commodity_mnemonic, { file, security: securityOf(account) });
      }
    }
  }
  for (const price of book.prices ?? []) {
    const target = owner.get(price.commodity);
    if (target === undefined) continue;
    const staged = stagePrice(price, target.security, bookCurrency);
    if ("price" in staged) target.file.prices?.push(staged.price);
    else target.file.unparsed.push(staged.item);
  }

  return parentKeys.flatMap((key) => {
    const file = files.get(key);
    if (file === undefined) return [];
    file.lines.sort((a, b) =>
      a.date !== b.date
        ? a.date < b.date
          ? -1
          : 1
        : a.line_key < b.line_key
          ? -1
          : a.line_key > b.line_key
            ? 1
            : 0,
    );
    return [file];
  });
}

function stagePrice(
  price: GnucashPrice,
  security: StagedSecurity,
  bookCurrency: string,
): { price: StagedPrice } | { item: UnparsedItem } {
  const location = `gnucash:price:${price.commodity}:${price.date}`;
  const content = `${price.commodity}/${price.currency} ${price.date} ${price.value_num}/${price.value_denom} (${price.source})`;
  if (price.currency !== bookCurrency) {
    return {
      item: { location, content: `${content} - currency is not the book currency ${bookCurrency}` },
    };
  }
  const scaled = scaledPrice(price.value_num, price.value_denom);
  if (scaled === null) return { item: { location, content: `${content} - not a positive price` } };
  return { price: { security, date: price.date, price: scaled, source: "gnucash" } };
}
