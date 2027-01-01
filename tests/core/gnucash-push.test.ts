/** Push planner, payload builder and result recorder (goal gnucash-push, task 03). Invented data only. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPayload,
  planFullGnucashImport,
  planPush,
  pushFromDefault,
  recordPushResult,
  type GnucashBook,
  type PushPayload,
  type PushResult,
} from "../../src/core";
import { planGnucashImport } from "../../src/core/gnucash-import";
import { openTestDb, type TestDb } from "../support/test-db";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/gnucash/full-book-output.json", import.meta.url), "utf8"),
) as GnucashBook;

const G = (suffix: string) => `a00000000000000000000000000000${suffix}`;
const CHECKING = G("02");
const SAVINGS = G("04");
const ELECTRIC = G("0d");
const GROCERIES = G("0e");
const MONEY_MARKET = G("15");
const EURO = G("14");
const BROKERAGE = G("05");
const ASSETS_PLACEHOLDER = G("01");
/** Invented book path hash every test pushes under unless it says otherwise. */
const BH = "book-hash-a";

let t: TestDb;
const ids: Record<string, number> = {};

async function mkAccount(
  key: string,
  type: "ASSET" | "EXPENSE" | "INCOME",
  guid: string | null,
): Promise<void> {
  const root = (await t.repos.ledger.getSystemAccount(
    type === "ASSET" ? "root_asset" : type === "EXPENSE" ? "root_expense" : "root_income",
  ))!;
  ids[key] = (
    await t.repos.ledger.insertAccount({
      name: key,
      type,
      parent_id: root.id,
      gnucash_guid: guid,
    })
  ).id;
}

beforeEach(async () => {
  t = openTestDb();
  await mkAccount("Checking", "ASSET", CHECKING);
  await mkAccount("Savings", "ASSET", SAVINGS);
  await mkAccount("Electric", "EXPENSE", ELECTRIC);
  await mkAccount("Groceries", "EXPENSE", GROCERIES);
  await mkAccount("MoneyMarket", "ASSET", MONEY_MARKET);
  await mkAccount("Euro", "ASSET", EURO);
  await mkAccount("Brokerage", "ASSET", BROKERAGE);
  await mkAccount("Placeholder", "ASSET", ASSETS_PLACEHOLDER);
  await mkAccount("Unmapped", "EXPENSE", null);
  await mkAccount("Ghost", "EXPENSE", "f".repeat(32));
});
afterEach(() => t.close());

async function addTxn(
  date: string,
  splits: [string, number][],
  extra: {
    memo?: string;
    source?: "manual" | "xlsx" | "gnucash";
    check?: string;
    payeeId?: number;
  } = {},
): Promise<number> {
  const xlsx =
    extra.source === "xlsx"
      ? {
          source_sheet: "S",
          source_row: 1,
          source_col: 1,
          occurrence_index: 1,
          import_account_id: ids.Checking,
          import_amount_cents: 100,
        }
      : {};
  const tx = await t.repos.ledger.insertTransaction({
    date,
    memo: extra.memo ?? `Invented ${date}`,
    source: extra.source ?? "manual",
    check_number: extra.check ?? null,
    ...(extra.payeeId === undefined ? {} : { payee_id: extra.payeeId }),
    ...xlsx,
    splits: splits.map(([k, cents]) => ({ account_id: ids[k], amount_cents: cents })),
  });
  return tx.id;
}

const from = "2026-06-01";
const byId = async (pushFrom = from) =>
  new Map(
    (await planPush(t.repos, fixture, { pushFrom, bookPathHash: BH })).map((c) => [
      c.transactionId,
      c,
    ]),
  );

describe("planPush statuses", () => {
  it("classifies every status and reason", async () => {
    const ready = await addTxn("2026-06-02", [
      ["Electric", 4858],
      ["Checking", -4858],
    ]);
    const dup = await addTxn("2026-06-03", [
      ["Electric", 4858],
      ["Checking", -4858],
    ]);
    // a duplicate of fixture e..02 needs the same date
    const dupOfBook = await addTxn("2026-01-08", [
      ["Electric", 4858],
      ["Checking", -4858],
    ]);
    const imported = await addTxn(
      "2026-06-04",
      [
        ["Electric", 100],
        ["Checking", -100],
      ],
      {
        source: "gnucash",
      },
    );
    const unmapped = await addTxn("2026-06-05", [
      ["Unmapped", 100],
      ["Checking", -100],
    ]);
    const missing = await addTxn("2026-06-06", [
      ["Ghost", 100],
      ["Checking", -100],
    ]);
    const placeholder = await addTxn("2026-06-07", [
      ["Placeholder", 100],
      ["Checking", -100],
    ]);
    const unbalanced = await addTxn("2026-06-08", [
      ["Electric", 100],
      ["Checking", -99],
    ]);
    const nonCurrency = await addTxn("2026-06-09", [
      ["Brokerage", 100],
      ["Checking", -100],
    ]);
    const mixedCurrency = await addTxn("2026-06-10", [
      ["Euro", 100],
      ["Checking", -100],
    ]);
    const invest = await addTxn("2026-06-11", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    await t.db.execute(
      "UPDATE splits SET quantity = 5 WHERE transaction_id = ? AND account_id = ?",
      [invest, ids.Checking],
    );
    const inexact = await addTxn("2026-06-12", [
      ["MoneyMarket", 5],
      ["Checking", -5],
    ]);
    void inexact;

    const m = await byId("2026-01-01");
    expect(m.get(ready)).toMatchObject({ status: "ready" });
    expect(m.get(dup)).toMatchObject({ status: "ready" });
    expect(m.get(dupOfBook)).toMatchObject({
      status: "possible_duplicate",
      reason: "may already be in GnuCash",
    });
    expect(m.get(imported)).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/GnuCash import/),
    });
    expect(m.get(unmapped)?.reason).toMatch(/not mapped/);
    expect(m.get(missing)?.reason).toMatch(/missing in the book/);
    expect(m.get(placeholder)?.reason).toMatch(/placeholder/);
    expect(m.get(unbalanced)?.reason).toBe("unbalanced transaction");
    expect(m.get(nonCurrency)?.reason).toMatch(/does not hold a currency/);
    expect(m.get(mixedCurrency)?.reason).toMatch(/different currencies/);
    expect(m.get(invest)?.reason).toMatch(/investment/);
    // 5 cents at fraction 1000 is exact (num 50): ready, not skipped
    expect(m.get(inexact)?.status).toBe("ready");
    // ordered by date
    const dates = [...m.values()].map((c) => c.date);
    expect(dates).toEqual([...dates].sort());
  });

  it("skips a transaction that has a gnucash_import_links row without a push link", async () => {
    const id = await addTxn("2026-06-02", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      ["c".repeat(32), id],
    );
    expect((await byId()).get(id)).toMatchObject({ status: "skipped" });
    expect((await byId()).get(id)?.reason).toMatch(/GnuCash import/);
  });

  it("only lists transactions on or after pushFrom", async () => {
    await addTxn("2026-05-31", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    const after = await addTxn("2026-06-01", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    expect([...(await byId()).keys()]).toEqual([after]);
  });
});

describe("buildPayload", () => {
  it("builds exact rationals, neutral post date and fresh GUIDs; refuses non-ready ids", async () => {
    const a = await addTxn(
      "2026-06-02",
      [
        ["MoneyMarket", 1067391],
        ["Checking", -1067391],
      ],
      {
        check: "1001",
      },
    );
    const b = await addTxn("2026-06-03", [
      ["Electric", 1],
      ["Checking", -1],
    ]);
    const bad = await addTxn("2026-06-04", [
      ["Unmapped", 100],
      ["Checking", -100],
    ]);
    const payload = await buildPayload(t.repos, fixture, [a, b], BH);
    expect(payload.transactions).toHaveLength(2);
    const [pa, pb] = payload.transactions;
    expect(pa.postDate).toBe("2026-06-02 10:59:00");
    expect(pa.num).toBe("1001");
    expect(pa.currencyMnemonic).toBe("USD");
    expect(pa.txnGuid).toMatch(/^[0-9a-f]{32}$/);
    expect(pa.txnGuid).not.toBe(pb.txnGuid);
    expect(pa.enterDate).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    const mm = pa.splits.find((s) => s.accountGuid === MONEY_MARKET)!;
    expect(mm).toMatchObject({
      valueNum: 1067391,
      valueDenom: 100,
      quantityNum: 10673910,
      quantityDenom: 1000,
    });
    const ck = pa.splits.find((s) => s.accountGuid === CHECKING)!;
    expect(ck).toMatchObject({ valueNum: -1067391, valueDenom: 100 });
    expect(pb.splits.map((s) => s.valueNum).sort()).toEqual([-1, 1]);
    await expect(buildPayload(t.repos, fixture, [bad], BH)).rejects.toThrow(/cannot be pushed/);
    await expect(buildPayload(t.repos, fixture, [99999], BH)).rejects.toThrow(/not found/);
  });

  it("sign convention round trip: the full import's mapping gives the same fin-app amounts", async () => {
    const id = await addTxn("2026-06-02", [
      ["Electric", 4858],
      ["Checking", -4858],
    ]);
    const payload = await buildPayload(t.repos, fixture, [id], BH);
    const pt = payload.transactions[0];
    // Re-express the payload as a GnuCash book transaction (value = num/denom -> cents).
    const book: GnucashBook = {
      ...fixture,
      transactions: [
        {
          txn_guid: pt.txnGuid,
          post_date: pt.postDate.slice(0, 10),
          num: pt.num,
          description: pt.description,
          currency_mnemonic: pt.currencyMnemonic,
          splits: pt.splits.map((s, i) => ({
            split_guid: `s${i}`,
            account_guid: s.accountGuid,
            memo: s.memo,
            action: "",
            value_cents: (s.valueNum * 100) / s.valueDenom,
            reconcile_state: "n",
          })),
        },
      ],
    };
    // A fresh book that never saw the push imports it with the same amounts.
    const fresh = openTestDb();
    try {
      for (const [key, type, guid] of [
        ["Checking", "ASSET", CHECKING],
        ["Electric", "EXPENSE", ELECTRIC],
      ] as const) {
        const root = (await fresh.repos.ledger.getSystemAccount(
          type === "ASSET" ? "root_asset" : "root_expense",
        ))!;
        await fresh.repos.ledger.insertAccount({
          name: key,
          type,
          parent_id: root.id,
          gnucash_guid: guid,
        });
      }
      const plan = await planFullGnucashImport(fresh.repos, book);
      expect(plan.new).toHaveLength(1);
      const amounts = plan.new[0].splits.map((s) => s.amount_cents).sort((a, b) => a - b);
      expect(amounts).toEqual([-4858, 4858]);
      const exp = plan.new[0].splits.find((s) => s.amount_cents > 0)!;
      expect(exp.amount_cents).toBe(4858);
    } finally {
      fresh.close();
    }
    for (const s of pt.splits) expect(s.valueNum).toBe(s.quantityNum);
    expect(pt.splits.reduce((n, s) => n + s.valueNum, 0)).toBe(0);
  });

  it("round trip through a fraction-1000 account keeps exact cents (value at 100, quantity at 1000)", async () => {
    const id = await addTxn("2026-06-02", [
      ["MoneyMarket", 1067391],
      ["Checking", -1067391],
    ]);
    const payload = await buildPayload(t.repos, fixture, [id], BH);
    const mm = payload.transactions[0].splits.find((s) => s.accountGuid === MONEY_MARKET)!;
    expect(mm).toMatchObject({
      valueNum: 1067391,
      valueDenom: 100,
      quantityNum: 10673910,
      quantityDenom: 1000,
    });
    expect((mm.valueNum * 100) / mm.valueDenom).toBe(1067391);
    expect((mm.quantityNum * 100) / mm.quantityDenom).toBe(1067391);
  });
});

function resultFor(payload: PushPayload): PushResult {
  return {
    backupPath: "/tmp/book.gnucash.bak",
    verified: true,
    written: payload.transactions.map((p) => ({ localId: p.localId, txnGuid: p.txnGuid })),
  };
}

describe("recordPushResult", () => {
  it("skips pushed transactions next time, flags edits and keeps source = xlsx", async () => {
    const x = await addTxn(
      "2026-06-02",
      [
        ["Electric", 4858],
        ["Checking", -4858],
      ],
      { source: "xlsx" },
    );
    const y = await addTxn("2026-06-03", [
      ["Groceries", 2000],
      ["Checking", -2000],
    ]);
    const payload = await buildPayload(t.repos, fixture, [x, y], BH);
    await recordPushResult(t.repos, resultFor(payload), payload, BH);

    const m = await byId();
    expect(m.get(x)).toMatchObject({ status: "skipped", reason: "already pushed" });
    expect(m.get(y)).toMatchObject({ status: "skipped", reason: "already pushed" });

    // provenance (a): source stays xlsx and the workbook row is still found by its identity
    const rows = await t.db.select<{ source: string; external_ref: string | null }>(
      "SELECT source, external_ref FROM transactions WHERE id = ?",
      [x],
    );
    expect(rows[0]).toEqual({ source: "xlsx", external_ref: null });
    // the xlsx identity snapshot is untouched, so re-importing its workbook row is still a duplicate
    const snap = await t.db.select<{
      import_account_id: number;
      import_amount_cents: number;
      source_sheet: string;
    }>(
      "SELECT import_account_id, import_amount_cents, source_sheet FROM transactions WHERE id = ?",
      [x],
    );
    expect(snap[0]).toEqual({
      import_account_id: ids.Checking,
      import_amount_cents: 100,
      source_sheet: "S",
    });

    // an edit after the push
    await t.repos.ledger.replaceTransaction(y, {
      date: "2026-06-03",
      memo: "Edited",
      splits: [
        { account_id: ids.Groceries, amount_cents: 2500 },
        { account_id: ids.Checking, amount_cents: -2500 },
      ],
    });
    const m2 = await byId();
    expect(m2.get(y)?.status).toBe("changed_since_push");
    expect(m2.get(x)?.status).toBe("skipped");
    await expect(buildPayload(t.repos, fixture, [y], BH)).rejects.toThrow(/already pushed/);
  });

  it("an edit between build and record is flagged changed_since_push", async () => {
    const x = await addTxn("2026-06-02", [
      ["Electric", 4858],
      ["Checking", -4858],
    ]);
    const payload = await buildPayload(t.repos, fixture, [x], BH);
    await t.repos.ledger.replaceTransaction(x, {
      date: "2026-06-02",
      memo: "Invented 2026-06-02",
      splits: [
        { account_id: ids.Electric, amount_cents: 4900 },
        { account_id: ids.Checking, amount_cents: -4900 },
      ],
    });
    await recordPushResult(t.repos, resultFor(payload), payload, BH);
    expect((await byId()).get(x)?.status).toBe("changed_since_push");
  });

  it("rejects a result that does not match the payload", async () => {
    const x = await addTxn("2026-06-02", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    const payload = await buildPayload(t.repos, fixture, [x], BH);
    const bad = resultFor(payload);
    bad.written[0].txnGuid = "d".repeat(32);
    await expect(recordPushResult(t.repos, bad, payload, BH)).rejects.toThrow(/does not match/);
    expect(await t.repos.gnucashPushes.pushedIds()).toEqual([]);
  });

  it("(b) date-range import plans a pushed GUID unchanged, never new or a merge", async () => {
    const x = await addTxn(
      "2026-06-02",
      [
        ["Electric", 4858],
        ["Checking", -4858],
      ],
      { source: "xlsx" },
    );
    const payload = await buildPayload(t.repos, fixture, [x], BH);
    await recordPushResult(t.repos, resultFor(payload), payload, BH);
    const pt = payload.transactions[0];
    const plan = await planGnucashImport(
      t.repos,
      {
        errors: [],
        transactions: [
          {
            txn_guid: pt.txnGuid,
            post_date: "2026-06-02",
            description: "Electric",
            splits: [
              { split_guid: "p1", account_guid: CHECKING, memo: "", value_cents: -4858 },
              { split_guid: "p2", account_guid: ELECTRIC, memo: "", value_cents: 4858 },
            ],
          },
        ],
      },
      { accountGuids: [CHECKING] },
    );
    expect(plan.unmappable).toHaveLength(0);
    expect(plan.unchanged).toEqual([{ txnGuid: pt.txnGuid, paymentId: x }]);
    expect(plan.new).toHaveLength(0);
    expect(plan.mergeCandidates).toHaveLength(0);
  });

  it("(c) a full import plan reports the pushed GUID as already imported via link", async () => {
    const x = await addTxn("2026-06-02", [
      ["Electric", 4858],
      ["Checking", -4858],
    ]);
    const payload = await buildPayload(t.repos, fixture, [x], BH);
    await recordPushResult(t.repos, resultFor(payload), payload, BH);
    const pt = payload.transactions[0];
    const book: GnucashBook = {
      ...fixture,
      transactions: [
        {
          txn_guid: pt.txnGuid,
          post_date: "2026-06-02",
          num: "",
          description: "x",
          currency_mnemonic: "USD",
          splits: [
            {
              split_guid: "q1",
              account_guid: ELECTRIC,
              memo: "",
              action: "",
              value_cents: 4858,
              reconcile_state: "n",
            },
            {
              split_guid: "q2",
              account_guid: CHECKING,
              memo: "",
              action: "",
              value_cents: -4858,
              reconcile_state: "n",
            },
          ],
        },
      ],
    };
    const plan = await planFullGnucashImport(t.repos, book);
    expect(plan.already_imported).toEqual([
      { txn_guid: pt.txnGuid, transaction_id: x, via: "link" },
    ]);
    expect(plan.new).toHaveLength(0);
  });
});

describe("pushFromDefault", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  it("is 30 days ago when nothing came from the import", async () => {
    vi.setSystemTime(new Date(2026, 6, 15, 12, 0, 0));
    expect(await pushFromDefault(t.repos, BH)).toBe("2026-06-15");
  });

  it("is the day after the newest imported transaction, ignoring pushed ones", async () => {
    await addTxn(
      "2026-03-30",
      [
        ["Electric", 100],
        ["Checking", -100],
      ],
      { source: "gnucash" },
    );
    await addTxn(
      "2026-03-10",
      [
        ["Electric", 100],
        ["Checking", -100],
      ],
      { source: "gnucash" },
    );
    const pushed = await addTxn("2026-09-01", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    const payload = await buildPayload(t.repos, fixture, [pushed], "book-hash-other");
    await recordPushResult(t.repos, resultFor(payload), payload, "book-hash-other");
    // pushed to another book: this book has no pushes, so the import rule still applies
    expect(await pushFromDefault(t.repos, BH)).toBe("2026-03-31");
  });

  it("is the day after the newest transaction pushed to this book", async () => {
    await addTxn(
      "2026-03-30",
      [
        ["Electric", 100],
        ["Checking", -100],
      ],
      { source: "gnucash" },
    );
    const first = await addTxn("2026-09-01", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    const second = await addTxn("2026-08-15", [
      ["Electric", 200],
      ["Checking", -200],
    ]);
    const payload = await buildPayload(t.repos, fixture, [first, second], BH);
    await recordPushResult(t.repos, resultFor(payload), payload, BH);
    expect(await pushFromDefault(t.repos, BH)).toBe("2026-09-02");
    // a book with no pushes of its own falls back to the import rule
    expect(await pushFromDefault(t.repos, "book-hash-b")).toBe("2026-03-31");
  });

  it("counts a link-only import (full import) too", async () => {
    const id = await addTxn("2026-04-30", [
      ["Electric", 100],
      ["Checking", -100],
    ]);
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      ["e".repeat(32), id],
    );
    expect(await pushFromDefault(t.repos, BH)).toBe("2026-05-01");
  });
});

describe("push links per book (G4) and a moved book", () => {
  const BH_B = "book-hash-b";

  async function pushOne(date = "2026-06-02") {
    const id = await addTxn(date, [
      ["Electric", 4858],
      ["Checking", -4858],
    ]);
    const payload = await buildPayload(t.repos, fixture, [id], BH);
    await recordPushResult(
      t.repos,
      { ...resultFor(payload), backupPath: "/tmp/orig.bak" },
      payload,
      BH,
    );
    return { id, payload };
  }

  it("shows a second book nothing pushed and keeps the first book's links", async () => {
    const { id } = await pushOne();
    const first = (await planPush(t.repos, fixture, { pushFrom: from, bookPathHash: BH })).find(
      (c) => c.transactionId === id,
    );
    expect(first).toMatchObject({ status: "skipped", reason: "already pushed" });
    // a different book that does not hold the transaction: offered again, ready
    const other: GnucashBook = { ...fixture, transactions: [] };
    const second = (await planPush(t.repos, other, { pushFrom: from, bookPathHash: BH_B })).find(
      (c) => c.transactionId === id,
    );
    expect(second).toMatchObject({ status: "ready" });
    expect(await t.repos.gnucashPushes.linksFor([id], BH)).toHaveLength(1);
    expect(await t.repos.gnucashPushes.linksFor([id], BH_B)).toHaveLength(0);
    // buildPayload for the second book accepts it; for the first it refuses
    await expect(buildPayload(t.repos, other, [id], BH_B)).resolves.toBeTruthy();
    await expect(buildPayload(t.repos, other, [id], BH)).rejects.toThrow(/already pushed/);
  });

  it("a moved or renamed book adopts the links: already pushed, no duplicate, old link kept", async () => {
    const { id, payload } = await pushOne();
    const pt = payload.transactions[0];
    // the same book under a new path: it holds the pushed transaction by its guid
    const moved: GnucashBook = {
      ...fixture,
      transactions: [
        ...fixture.transactions,
        {
          txn_guid: pt.txnGuid,
          post_date: pt.postDate.slice(0, 10),
          num: pt.num,
          description: pt.description,
          currency_mnemonic: "USD",
          splits: [],
        },
      ],
    };
    const plan = await planPush(t.repos, moved, { pushFrom: from, bookPathHash: BH_B });
    expect(plan.find((c) => c.transactionId === id)).toMatchObject({
      status: "skipped",
      reason: "already pushed",
    });
    expect(plan.filter((c) => c.status === "ready" || c.status === "possible_duplicate")).toEqual(
      plan.filter(
        (c) =>
          c.transactionId !== id && (c.status === "ready" || c.status === "possible_duplicate"),
      ),
    );
    // the new hash got a link with the same guid; the old hash keeps its own
    const adopted = await t.repos.gnucashPushes.linksFor([id], BH_B);
    expect(adopted).toHaveLength(1);
    expect(adopted[0].txn_guid).toBe(pt.txnGuid);
    expect(await t.repos.gnucashPushes.linksFor([id], BH)).toHaveLength(1);
    // a push row exists for the new hash with the copied backup path and count
    const pushes = (await t.repos.gnucashPushes.listPushes()).filter(
      (p) => p.book_path_hash === BH_B,
    );
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ backup_path: "/tmp/orig.bak", transaction_count: 1 });
    expect(adopted[0].push_id).toBe(pushes[0].id);
    // building a payload for the moved book refuses a second write; checking again adds nothing
    await expect(buildPayload(t.repos, moved, [id], BH_B)).rejects.toThrow(/already pushed/);
    await planPush(t.repos, moved, { pushFrom: from, bookPathHash: BH_B });
    expect(await t.repos.gnucashPushes.linksFor([id], BH_B)).toHaveLength(1);
    // G11: the adopted push is the newest pushed date for the new book
    expect(await pushFromDefault(t.repos, BH_B)).toBe("2026-06-03");
  });
});

describe("memo with a payee (G3)", () => {
  it("writes the transaction memo on the splits when a payee becomes the description", async () => {
    const payee = await t.repos.payees.insert({ name: "Invented Power Co" });
    const id = await addTxn(
      "2026-06-02",
      [
        ["Electric", 4858],
        ["Checking", -4858],
      ],
      { memo: "June electric bill", payeeId: payee.id },
    );
    const payload = await buildPayload(t.repos, fixture, [id], BH);
    const txn = payload.transactions[0];
    expect(txn.description).toBe("Invented Power Co");
    expect(txn.splits.map((s) => s.memo)).toEqual(["June electric bill", "June electric bill"]);
    // recording the result keeps the real content hash (the write matched the payload)
    await recordPushResult(t.repos, resultFor(payload), payload, BH);
    const [link] = await t.repos.gnucashPushes.linksFor([id], BH);
    expect(link.content_hash).not.toBe("changed-before-record");
  });
});

describe("currency fraction (G5)", () => {
  it("skips, with a reason, a currency whose fraction is not 100", async () => {
    const yen: GnucashBook = {
      ...fixture,
      accounts: fixture.accounts.map((a) =>
        a.guid === CHECKING || a.guid === ELECTRIC
          ? { ...a, commodity_mnemonic: "JPY", commodity_fraction: 1 }
          : a,
      ),
    };
    const id = await addTxn("2026-06-02", [
      ["Electric", 5000],
      ["Checking", -5000],
    ]);
    const plan = await planPush(t.repos, yen, { pushFrom: from, bookPathHash: BH });
    const row = plan.find((c) => c.transactionId === id);
    expect(row?.status).toBe("skipped");
    expect(row?.reason).toMatch(/currency JPY.*fraction of 1, not 100/);
    await expect(buildPayload(t.repos, yen, [id], BH)).rejects.toThrow(/cannot be pushed/);
  });
});
