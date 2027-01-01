/**
 * Cross-language push end-to-end, TS half (goal gnucash-push, task 05). Builds a payload with the
 * real planner from an invented fin-app book mapped to the fixture GnuCash accounts and compares it
 * with the committed `tests/fixtures/gnucash/push-payload.json`, which the Rust test
 * `gnucash_push_e2e` writes into a temp copy of the fixture book. Invented data only.
 *
 * Regenerate with `UPDATE_PUSH_PAYLOAD=1 npx vitest run tests/core/gnucash-push-e2e.test.ts`.
 * Without it the test fails when the committed JSON is stale.
 * `buildPayload` makes random GUIDs and uses the clock for `enterDate`, so the test replaces
 * them with fixed values after building.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildPayload, type GnucashBook, type PushPayload } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/gnucash/full-book-output.json", import.meta.url), "utf8"),
) as GnucashBook;
const PAYLOAD_URL = new URL("../fixtures/gnucash/push-payload.json", import.meta.url);

const G = (suffix: string) => `a00000000000000000000000000000${suffix}`;
const FIXED_ENTER_DATE = "2026-03-10 12:00:00";

let t: TestDb;
const ids: Record<string, number> = {};

async function mkAccount(key: string, type: "ASSET" | "EXPENSE", guid: string) {
  const root = (await t.repos.ledger.getSystemAccount(
    type === "ASSET" ? "root_asset" : "root_expense",
  ))!;
  ids[key] = (
    await t.repos.ledger.insertAccount({ name: key, type, parent_id: root.id, gnucash_guid: guid })
  ).id;
}

beforeEach(async () => {
  t = openTestDb();
  await mkAccount("Checking", "ASSET", G("02"));
  await mkAccount("Groceries", "EXPENSE", G("0e"));
  await mkAccount("Electric", "EXPENSE", G("0d"));
  await mkAccount("MoneyMarket", "ASSET", G("15"));
});
afterEach(() => t.close());

async function addTxn(
  date: string,
  memo: string,
  check: string | null,
  splits: [string, number][],
): Promise<number> {
  return (
    await t.repos.ledger.insertTransaction({
      date,
      memo,
      source: "manual",
      check_number: check,
      splits: splits.map(([k, cents]) => ({ account_id: ids[k], amount_cents: cents })),
    })
  ).id;
}

async function buildFixedPayload(): Promise<PushPayload> {
  const a = await addTxn("2026-03-10", "Invented groceries", "1001", [
    ["Groceries", 4858],
    ["Checking", -4858],
  ]);
  const b = await addTxn("2026-03-11", "Invented split bill", null, [
    ["Groceries", 99],
    ["Electric", 1],
    ["Checking", -100],
  ]);
  // The Money Market account has a 1000 SCU: its quantity is cents * 10.
  const c = await addTxn("2026-03-12", "Invented transfer to money market", null, [
    ["MoneyMarket", 250000],
    ["Checking", -250000],
  ]);
  const payload = await buildPayload(t.repos, fixture, [a, b, c], "e2e-book-hash");
  return {
    transactions: payload.transactions.map((x, i) => ({
      ...x,
      txnGuid: `c0000000000000000000000000000e0${i + 1}`,
      enterDate: FIXED_ENTER_DATE,
    })),
  };
}

describe("push payload JSON for the Rust end-to-end test", () => {
  it("is built by the real planner and the committed JSON is not stale", async () => {
    const payload = await buildFixedPayload();
    const mm = payload.transactions[2].splits.find((s) => s.accountGuid === G("15"))!;
    expect([mm.valueNum, mm.valueDenom, mm.quantityNum, mm.quantityDenom]).toEqual([
      250000, 100, 2500000, 1000,
    ]);
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    if (process.env.UPDATE_PUSH_PAYLOAD === "1") writeFileSync(PAYLOAD_URL, json);
    expect(readFileSync(PAYLOAD_URL, "utf8")).toBe(json);
  });
});
