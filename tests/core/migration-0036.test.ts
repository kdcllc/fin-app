/**
 * Migration 0036: `yahoo` and `cnbc` become commodity quote sources and price sources;
 * Alpha Vantage stops being a quote source. All values are invented.
 */
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t.close());

async function commodity(id: number, symbol: string, quoteSource: string): Promise<void> {
  await t.db.execute(
    "INSERT INTO commodities (id, kind, symbol, name, quote_source) VALUES (?, 'stock', ?, ?, ?)",
    [id, symbol, `${symbol} Corp`, quoteSource],
  );
}

describe("migration 0036 keyless price sources", () => {
  it("stores yahoo and cnbc as quote source and price source", async () => {
    t = openTestDb();
    await commodity(1, "ABCD", "yahoo");
    await commodity(2, "EFGH", "cnbc");
    for (const [id, source] of [
      [1, "yahoo"],
      [2, "cnbc"],
    ] as const) {
      await t.db.execute(
        "INSERT INTO prices (commodity_id, date, price, source) VALUES (?, '2026-12-01', 1500000, ?)",
        [id, source],
      );
    }
    const rows = await t.db.select<{ source: string }>("SELECT source FROM prices ORDER BY id");
    expect(rows.map((r) => r.source)).toEqual(["yahoo", "cnbc"]);
  });

  it("rejects alphavantage as a quote source but still allows it as a price source", async () => {
    t = openTestDb();
    await expect(commodity(1, "ABCD", "alphavantage")).rejects.toBeDefined();
    await commodity(1, "ABCD", "none");
    await t.db.execute(
      "INSERT INTO prices (commodity_id, date, price, source) VALUES (1, '2026-12-01', 1500000, 'alphavantage')",
    );
  });

  it("maps old alphavantage commodities to yahoo and keeps rows and ids", async () => {
    t = openTestDb({ upToVersion: 35 });
    await commodity(5, "ABCD", "alphavantage");
    await t.db.execute(
      "INSERT INTO prices (id, commodity_id, date, price, source) VALUES (11, 5, '2026-12-01', 1500000, 'alphavantage')",
    );
    t.applyRemainingMigrations();
    const c = await t.db.select<{ id: number; quote_source: string }>(
      "SELECT id, quote_source FROM commodities",
    );
    expect(c).toEqual([{ id: 5, quote_source: "yahoo" }]);
    const p = await t.db.select<{ id: number; source: string }>("SELECT id, source FROM prices");
    expect(p).toEqual([{ id: 11, source: "alphavantage" }]);
  });
});
