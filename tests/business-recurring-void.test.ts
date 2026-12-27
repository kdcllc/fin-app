/**
 * Voiding a recurring schedule's source invoice pauses it with a recorded reason; resuming needs a
 * new source; the business schema v4 upgrade backfills anchors and pauses. Invented values only.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  createBusiness,
  createCustomer,
  createDraft,
  createRecurringSchedule,
  deleteRecurringSchedule,
  generateDueRecurringDrafts,
  issueInvoice,
  listRecurringSchedules,
  recurringPauseNotice,
  updateRecurringSchedule,
  voidInvoice,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
afterEach(() => t?.close());

async function world(
  db: TestDb,
): Promise<{ repos: Repositories; biz: number; cust: number; other: number }> {
  const repos = db.repos;
  const biz = await createBusiness(repos, { name: "Sample Studio" });
  const cust = await createCustomer(repos, { business_id: biz.id, name: "Sample Client" });
  const other = await createCustomer(repos, { business_id: biz.id, name: "Other Client" });
  return { repos, biz: biz.id, cust: cust.id, other: other.id };
}

async function issued(repos: Repositories, biz: number, cust: number) {
  const draft = await createDraft(repos, {
    business_id: biz,
    customer_id: cust,
    lines: [
      { kind: "item", description: "Retainer", quantity_milli: 1000, unit_price_cents: 5000 },
    ],
  });
  return issueInvoice(repos, draft.id, { issueDate: "2026-01-08" });
}

describe("void source pauses the schedule", () => {
  it("pauses with a reason, makes no drafts, and resumes with a new source", async () => {
    t = openTestDb({ newBook: true, modules: ["business"] });
    const w = await world(t);
    const src = await issued(w.repos, w.biz, w.cust);
    const schedule = await createRecurringSchedule(w.repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-15",
    });
    await voidInvoice(w.repos, src.id, "billed in error");

    const [paused] = await listRecurringSchedules(w.repos, w.biz);
    expect(paused.active).toBe(false);
    expect(paused.paused_reason).toBe("source_voided");
    expect(recurringPauseNotice(paused, paused.source_invoice_number)).toBe(
      `Paused: source invoice ${src.number} was voided`,
    );
    expect(await generateDueRecurringDrafts(w.repos, "2026-02-15")).toEqual({
      created: [],
      skipped: [],
    });

    // Resuming on the void source is refused; a different customer's invoice too.
    await expect(
      updateRecurringSchedule(w.repos, schedule.id, { active: true }),
    ).rejects.toBeInstanceOf(ValidationError);
    const foreign = await issued(w.repos, w.biz, w.other);
    await expect(
      updateRecurringSchedule(w.repos, schedule.id, {
        active: true,
        source_invoice_id: foreign.id,
      }),
    ).rejects.toThrow(/same customer/);
    await expect(
      updateRecurringSchedule(w.repos, schedule.id, { source_invoice_id: foreign.id }),
    ).rejects.toThrow(/resuming/);

    const replacement = await issued(w.repos, w.biz, w.cust);
    const resumed = await updateRecurringSchedule(w.repos, schedule.id, {
      active: true,
      source_invoice_id: replacement.id,
      next_run_date: "2026-02-12",
    });
    expect(resumed.active).toBe(true);
    expect(resumed.paused_reason).toBeNull();
    expect(resumed.source_invoice_id).toBe(replacement.id);
    expect(resumed.last_generated_invoice_id).toBeNull();
    expect(recurringPauseNotice(resumed, replacement.number)).toBeNull();
    const run = await generateDueRecurringDrafts(w.repos, "2026-02-12");
    expect(run.created).toHaveLength(1);
  });

  it("an owner's pause records no reason, and a paused schedule can be deleted", async () => {
    t = openTestDb({ newBook: true, modules: ["business"] });
    const w = await world(t);
    const src = await issued(w.repos, w.biz, w.cust);
    const schedule = await createRecurringSchedule(w.repos, {
      source_invoice_id: src.id,
      frequency: "monthly",
      next_run_date: "2026-01-31",
    });
    const paused = await updateRecurringSchedule(w.repos, schedule.id, { active: false });
    expect(paused.paused_reason).toBeNull();
    expect(recurringPauseNotice(paused, src.number)).toBeNull();
    await deleteRecurringSchedule(w.repos, schedule.id);
    expect(await listRecurringSchedules(w.repos, w.biz)).toEqual([]);
  });
});

describe("business schema v4 upgrade", () => {
  it("backfills the anchor day and pauses active schedules of a void source", async () => {
    t = openTestDb({ newBook: true, modules: ["business"], moduleVersions: { business: 3 } });
    expect(await t.repos.moduleSchema.version("business")).toBe(3);
    const biz = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Sample Studio')"))
      .lastInsertId;
    const cust = (
      await t.db.execute("INSERT INTO customers (business_id, name) VALUES (?, 'Sample Client')", [
        biz,
      ])
    ).lastInsertId;
    const inv = async (status: string) =>
      (
        await t.db.execute(
          "INSERT INTO invoices (business_id, customer_id, status, number) VALUES (?, ?, ?, ?)",
          [biz, cust, status, `T-${status}`],
        )
      ).lastInsertId;
    const sent = await inv("sent");
    const voided = await inv("void");
    const sched = async (source: number, frequency: string, next: string) =>
      (
        await t.db.execute(
          `INSERT INTO recurring_schedules (business_id, customer_id, source_invoice_id, frequency, next_run_date)
           VALUES (?, ?, ?, ?, ?)`,
          [biz, cust, source, frequency, next],
        )
      ).lastInsertId;
    const monthly = await sched(sent, "monthly", "2026-03-28");
    const weekly = await sched(sent, "weekly", "2026-03-04");
    const dead = await sched(voided, "monthly", "2026-03-15");

    await t.repos.moduleSchema.apply("business");
    expect(await t.repos.moduleSchema.version("business")).toBe(4);

    const rows = await t.db.select<{
      id: number;
      anchor_day: number | null;
      active: number;
      paused_reason: string | null;
    }>("SELECT id, anchor_day, active, paused_reason FROM recurring_schedules ORDER BY id");
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(monthly)).toMatchObject({ anchor_day: 28, active: 1, paused_reason: null });
    expect(byId.get(weekly)).toMatchObject({ anchor_day: null, active: 1 });
    expect(byId.get(dead)).toMatchObject({ active: 0, paused_reason: "source_voided" });
  });
});
