/**
 * Business schema v3: only the files that went out with a sent/reminded invoice or estimate keep
 * the v2 backfill mark. v1 books are upgraded in memory; every value is invented.
 */
import { afterEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t?.close());

async function setup(): Promise<{ biz: number; cust: number }> {
  t = openTestDb({ newBook: true, modules: ["business"], moduleVersions: { business: 1 } });
  const biz = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Sample Studio')"))
    .lastInsertId;
  const cust = (
    await t.db.execute("INSERT INTO customers (business_id, name) VALUES (?, 'Sample Client')", [
      biz,
    ])
  ).lastInsertId;
  return { biz, cust };
}

async function inv(s: { biz: number; cust: number }, status: string, sentAt: string | null) {
  return (
    await t.db.execute(
      "INSERT INTO invoices (business_id, customer_id, status, sent_at) VALUES (?, ?, ?, ?)",
      [s.biz, s.cust, status, sentAt],
    )
  ).lastInsertId;
}

async function est(s: { biz: number; cust: number }, status: string, sentAt: string | null) {
  return (
    await t.db.execute(
      "INSERT INTO estimates (business_id, customer_id, status, sent_at) VALUES (?, ?, ?, ?)",
      [s.biz, s.cust, status, sentAt],
    )
  ).lastInsertId;
}

async function doc(table: "invoice" | "estimate", parent: number, kind: string, created: string) {
  return (
    await t.db.execute(
      `INSERT INTO ${table}_documents (${table}_id, kind, archived_path, sha256, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [parent, kind, `/books/sample/${kind}-${created}`, `sha-${kind}-${created}`, created],
    )
  ).lastInsertId;
}

async function marked(table: "invoice" | "estimate", id: number): Promise<boolean> {
  const rows = await t.db.select<{ emailed_at: string | null }>(
    `SELECT emailed_at FROM ${table}_documents WHERE id = ?`,
    [id],
  );
  return rows[0].emailed_at !== null;
}

async function upgrade(): Promise<void> {
  await t.repos.moduleSchema.apply("business");
  expect(await t.repos.moduleSchema.version("business")).toBe(4);
}

describe("business schema v3 narrows the legacy emailed marks", () => {
  it("keeps the version before sent_at and frees the one made after", async () => {
    const s = await setup();
    const i = await inv(s, "sent", "2026-02-03T10:00:00.123Z");
    const v1 = await doc("invoice", i, "pdf", "2026-02-03 08:00:00");
    const v2 = await doc("invoice", i, "pdf", "2026-02-03 12:00:00");
    await upgrade();
    expect(await marked("invoice", v1)).toBe(true);
    expect(await marked("invoice", v2)).toBe(false);
  });

  it("marks only the newer of two versions made before sent_at, per kind", async () => {
    const s = await setup();
    const i = await inv(s, "sent", "2026-02-03T10:00:00Z");
    const oldPdf = await doc("invoice", i, "pdf", "2026-02-01 08:00:00");
    const newPdf = await doc("invoice", i, "pdf", "2026-02-02 08:00:00");
    const oldX = await doc("invoice", i, "xlsx", "2026-02-01 09:00:00");
    const newX = await doc("invoice", i, "xlsx", "2026-02-02 09:00:00");
    await upgrade();
    expect(await marked("invoice", oldPdf)).toBe(false);
    expect(await marked("invoice", newPdf)).toBe(true);
    expect(await marked("invoice", oldX)).toBe(false);
    expect(await marked("invoice", newX)).toBe(true);
  });

  it("also keeps the newest version at a reminder, with a date-only reminder lasting to end of day", async () => {
    const s = await setup();
    const i = await inv(s, "sent", "2026-02-03T10:00:00Z");
    const atSend = await doc("invoice", i, "pdf", "2026-02-03 08:00:00");
    const atReminder = await doc("invoice", i, "pdf", "2026-02-10 08:00:00");
    const afterAll = await doc("invoice", i, "pdf", "2026-02-12 00:00:00");
    await t.db.execute(
      "INSERT INTO invoice_reminders (invoice_id, reminded_at) VALUES (?, '2026-02-10')",
      [i],
    );
    await upgrade();
    expect(await marked("invoice", atSend)).toBe(true);
    expect(await marked("invoice", atReminder)).toBe(true);
    expect(await marked("invoice", afterAll)).toBe(false);
  });

  it("marks the newest estimate files at send and frees later ones", async () => {
    const s = await setup();
    const e = await est(s, "sent", "2026-03-04T11:00:00Z");
    const first = await doc("estimate", e, "pdf", "2026-03-04 07:00:00");
    const second = await doc("estimate", e, "pdf", "2026-03-04 09:00:00");
    const later = await doc("estimate", e, "pdf", "2026-03-05 09:00:00");
    await upgrade();
    expect(await marked("estimate", first)).toBe(false);
    expect(await marked("estimate", second)).toBe(true);
    expect(await marked("estimate", later)).toBe(false);
  });

  it("treats a date-only estimate sent_at as lasting to the end of that day", async () => {
    const s = await setup();
    const e = await est(s, "sent", "2026-03-04");
    const sameDay = await doc("estimate", e, "pdf", "2026-03-04 09:00:00");
    const later = await doc("estimate", e, "pdf", "2026-03-06 09:00:00");
    await upgrade();
    expect(await marked("estimate", sameDay)).toBe(true);
    expect(await marked("estimate", later)).toBe(false);
  });

  it("treats a date-only invoice sent_at as lasting to the end of that day", async () => {
    const s = await setup();
    const i = await inv(s, "sent", "2026-04-07");
    const sameDay = await doc("invoice", i, "pdf", "2026-04-07 08:00:00");
    const later = await doc("invoice", i, "pdf", "2026-04-09 08:00:00");
    await upgrade();
    expect(await marked("invoice", sameDay)).toBe(true);
    expect(await marked("invoice", later)).toBe(false);
  });

  it("keeps only the higher id when two versions share created_at", async () => {
    const s = await setup();
    const i = await inv(s, "sent", "2026-02-03T10:00:00Z");
    const lowId = await doc("invoice", i, "pdf", "2026-02-02 08:00:00");
    const highId = (
      await t.db.execute(
        `INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256, created_at)
         VALUES (?, 'pdf', '/books/sample/tie.pdf', 'sha-tie', '2026-02-02 08:00:00')`,
        [i],
      )
    ).lastInsertId;
    await upgrade();
    expect(await marked("invoice", lowId)).toBe(false);
    expect(await marked("invoice", highId)).toBe(true);
  });

  it("keeps the file at a reminder on an invoice whose sent_at is NULL", async () => {
    const s = await setup();
    const i = await inv(s, "sent", null);
    const p = await doc("invoice", i, "pdf", "2026-05-01 08:00:00");
    await t.db.execute(
      "INSERT INTO invoice_reminders (invoice_id, reminded_at) VALUES (?, '2026-05-02T09:00:00Z')",
      [i],
    );
    await upgrade();
    expect(await marked("invoice", p)).toBe(true);
  });

  it("leaves nothing marked on a void invoice that never had a send moment", async () => {
    const s = await setup();
    const i = await inv(s, "void", null);
    const p = await doc("invoice", i, "pdf", "2026-01-02 03:04:05");
    const x = await doc("invoice", i, "xlsx", "2026-01-02 03:04:06");
    await upgrade();
    expect(await marked("invoice", p)).toBe(false);
    expect(await marked("invoice", x)).toBe(false);
  });

  it("leaves attachments marked", async () => {
    const s = await setup();
    const i = await inv(s, "sent", "2026-02-03T10:00:00Z");
    const a = await doc("invoice", i, "attachment", "2026-02-05 08:00:00");
    await upgrade();
    expect(await marked("invoice", a)).toBe(true);
  });

  it("keeps a mark written by a real send after v2", async () => {
    t = openTestDb({ newBook: true, modules: ["business"], moduleVersions: { business: 2 } });
    const biz = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Sample Studio')"))
      .lastInsertId;
    const cust = (
      await t.db.execute("INSERT INTO customers (business_id, name) VALUES (?, 'Sample Client')", [
        biz,
      ])
    ).lastInsertId;
    const s2 = { biz, cust };
    const i = await inv(s2, "sent", "2026-02-03T10:00:00Z");
    const d = (
      await t.db.execute(
        `INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256, created_at, emailed_at)
         VALUES (?, 'pdf', '/books/sample/late.pdf', 'sha-late', '2026-02-09 08:00:00', '2026-02-09T09:30:00.000Z')`,
        [i],
      )
    ).lastInsertId;
    expect(await t.repos.moduleSchema.version("business")).toBe(2);
    await upgrade();
    expect(await marked("invoice", d)).toBe(true);
  });
});
