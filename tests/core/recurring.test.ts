import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  createRecurringSchedule,
  deleteRecurringSchedule,
  duplicateInvoice,
  generateDueRecurringDrafts,
  getInvoiceDetail,
  getRecurringScheduleForInvoice,
  issueInvoice,
  listRecurringSchedules,
  nextRunDate,
  updateRecurringSchedule,
  voidInvoice,
  type Business,
  type Customer,
  type InvoiceDetail,
  type NewInvoiceLine,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;

beforeEach(async () => {
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
});
afterEach(() => t.close());

const hourly = (date: string, hours = 2000, price = 5000): NewInvoiceLine => ({
  kind: "hourly",
  service_date: date,
  description: "Consulting",
  quantity_milli: hours,
  unit_price_cents: price,
});

async function source(
  opts: { start?: string; end?: string; lines?: NewInvoiceLine[]; customerId?: number } = {},
): Promise<InvoiceDetail> {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: opts.customerId ?? cust.id,
    period_start: opts.start ?? null,
    period_end: opts.end ?? null,
    lines: opts.lines ?? [hourly("2026-01-02"), hourly("2026-01-05", 3000)],
  });
  return issueInvoice(repos, draft.id, { issueDate: "2026-01-08" });
}

async function draftsOf(scheduleId: number): Promise<InvoiceDetail[]> {
  const rows = await t.db.select<{ id: number }>(
    "SELECT id FROM invoices WHERE recurring_schedule_id = ? ORDER BY issue_date",
    [scheduleId],
  );
  const out: InvoiceDetail[] = [];
  for (const row of rows) out.push((await getInvoiceDetail(repos, row.id)) as InvoiceDetail);
  return out;
}

const shape = (d: InvoiceDetail) => ({
  period: [d.period_start, d.period_end],
  total: d.total_cents,
  lines: d.lines.map((l) => [l.service_date, l.description, l.quantity_milli, l.unit_price_cents]),
});

describe("nextRunDate", () => {
  it("adds 7 and 14 days", () => {
    expect(nextRunDate("2026-01-05", "weekly")).toBe("2026-01-12");
    expect(nextRunDate("2026-12-28", "weekly")).toBe("2027-01-04");
    expect(nextRunDate("2026-01-05", "biweekly")).toBe("2026-01-19");
  });

  it("without an anchor day, monthly clamps to the target month and uses the current day", () => {
    expect(nextRunDate("2026-01-31", "monthly")).toBe("2026-02-28");
    expect(nextRunDate("2026-02-28", "monthly")).toBe("2026-03-28"); // no anchor: drifts
    expect(nextRunDate("2028-01-31", "monthly")).toBe("2028-02-29"); // leap year
    expect(nextRunDate("2026-12-15", "monthly")).toBe("2027-01-15");
  });

  it("with an anchor day, monthly keeps the day without drifting", () => {
    const run = (start: string, anchor: number, n: number) => {
      const out = [start];
      for (let i = 0; i < n; i++) out.push(nextRunDate(out[i], "monthly", anchor));
      return out;
    };
    expect(run("2026-01-31", 31, 4)).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
      "2026-05-31",
    ]);
    // Feb 29 anchor: Feb 29 in a leap year, Feb 28 otherwise, and back to the 29th after
    expect(run("2028-01-29", 29, 2)).toEqual(["2028-01-29", "2028-02-29", "2028-03-29"]);
    expect(run("2027-01-29", 29, 2)).toEqual(["2027-01-29", "2027-02-28", "2027-03-29"]);
    expect(nextRunDate("2026-12-31", "monthly", 31)).toBe("2027-01-31");
    expect(() => nextRunDate("2026-01-31", "monthly", 32)).toThrow(ValidationError);
  });

  it("weekly and biweekly ignore the anchor day", () => {
    expect(nextRunDate("2026-01-05", "weekly", 31)).toBe("2026-01-12");
    expect(nextRunDate("2026-01-05", "biweekly", 31)).toBe("2026-01-19");
  });

  it("rejects impossible dates", () => {
    expect(() => nextRunDate("2026-02-30", "weekly")).toThrow(ValidationError);
    expect(() => nextRunDate("nope", "monthly")).toThrow(ValidationError);
  });
});

describe("schedule management", () => {
  it("creates an active schedule from the source", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    expect(s).toMatchObject({
      business_id: biz.id,
      customer_id: cust.id,
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
      active: true,
      last_generated_invoice_id: null,
    });
  });

  it("validates frequency, date, source kind/status and one active schedule per source", async () => {
    const src = await source();
    const base = {
      source_invoice_id: src.id,
      frequency: "weekly" as const,
      next_run_date: "2026-02-01",
    };
    await expect(
      createRecurringSchedule(repos, { ...base, frequency: "daily" as never }),
    ).rejects.toThrow(ValidationError);
    await expect(
      createRecurringSchedule(repos, { ...base, next_run_date: "2026-02-30" }),
    ).rejects.toThrow(ValidationError);
    await expect(
      createRecurringSchedule(repos, { ...base, source_invoice_id: 999 }),
    ).rejects.toThrow(ValidationError);

    const other = await source();
    await voidInvoice(repos, other.id, "mistake");
    await expect(
      createRecurringSchedule(repos, { ...base, source_invoice_id: other.id }),
    ).rejects.toThrow(/void/);

    await createRecurringSchedule(repos, base);
    await expect(createRecurringSchedule(repos, base)).rejects.toThrow(/active recurring schedule/);
  });

  it("rejects a credit note source", async () => {
    const src = await source();
    const credit = await createCreditNote(repos, src.id, {
      amount_cents: 100,
      description: "Refund",
    });
    await expect(
      createRecurringSchedule(repos, {
        source_invoice_id: credit.id,
        frequency: "weekly",
        next_run_date: "2026-02-01",
      }),
    ).rejects.toThrow(ValidationError);
  });

  it("pauses, resumes (rejected when another active schedule exists), edits and lists", async () => {
    const src = await source();
    const a = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    const paused = await updateRecurringSchedule(repos, a.id, {
      active: false,
      frequency: "monthly",
      next_run_date: "2026-03-01",
    });
    expect(paused).toMatchObject({
      active: false,
      frequency: "monthly",
      next_run_date: "2026-03-01",
    });
    const b = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    await expect(updateRecurringSchedule(repos, a.id, { active: true })).rejects.toThrow(
      /active recurring schedule/,
    );
    await updateRecurringSchedule(repos, b.id, { active: false });
    expect((await updateRecurringSchedule(repos, a.id, { active: true })).active).toBe(true);
    await expect(updateRecurringSchedule(repos, a.id, { frequency: "x" as never })).rejects.toThrow(
      ValidationError,
    );
    await expect(updateRecurringSchedule(repos, 999, { active: false })).rejects.toThrow(
      ValidationError,
    );

    const list = await listRecurringSchedules(repos, biz.id);
    expect(list.map((s) => s.id)).toEqual([b.id, a.id]);
    expect(list[0]).toMatchObject({
      customer_name: "Globex",
      source_invoice_number: src.number,
    });
  });

  it("getRecurringScheduleForInvoice returns the schedule for its source, null otherwise", async () => {
    const src = await source();
    const other = await source();
    expect(await getRecurringScheduleForInvoice(repos, src.id)).toBeNull();
    const old = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    await updateRecurringSchedule(repos, old.id, { active: false });
    const fresh = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    expect((await getRecurringScheduleForInvoice(repos, src.id))?.id).toBe(fresh.id);
    await updateRecurringSchedule(repos, fresh.id, { active: false });
    // none active: the newest by id
    expect((await getRecurringScheduleForInvoice(repos, src.id))?.id).toBe(fresh.id);
    expect(await getRecurringScheduleForInvoice(repos, other.id)).toBeNull();
  });

  it("deleting a schedule keeps its drafts (schedule id nulled); deleting the source cascades it", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    const run = await generateDueRecurringDrafts(repos, "2026-02-01");
    const id = run.created[0].invoice_id;
    await deleteRecurringSchedule(repos, s.id);
    const kept = await getInvoiceDetail(repos, id);
    expect(kept?.status).toBe("draft");
    expect(kept?.recurring_schedule_id).toBeNull();
    await expect(deleteRecurringSchedule(repos, s.id)).rejects.toThrow(ValidationError);

    const src2 = await source();
    await createRecurringSchedule(repos, {
      source_invoice_id: src2.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    // a source with schedules can only disappear through the FK cascade; delete it directly
    await t.db.execute("DELETE FROM invoice_lines WHERE invoice_id = ?", [src2.id]);
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [src2.id]);
    const rows = await t.db.select(
      "SELECT id FROM recurring_schedules WHERE source_invoice_id = ?",
      [src2.id],
    );
    expect(rows).toEqual([]);
  });
});

describe("generateDueRecurringDrafts", () => {
  it("creates a catch-up draft per elapsed weekly run, advancing next_run_date (AC1)", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    const result = await generateDueRecurringDrafts(repos, "2026-01-26");
    expect(result.skipped).toEqual([]);
    expect(result.created).toHaveLength(4);
    const drafts = await draftsOf(s.id);
    expect(drafts.map((d) => d.issue_date)).toEqual([
      "2026-01-05",
      "2026-01-12",
      "2026-01-19",
      "2026-01-26",
    ]);
    for (const d of drafts) {
      expect(d.status).toBe("draft");
      expect(d.number).toBeNull();
      expect(d.due_date).toBeNull();
      expect(d.recurring_schedule_id).toBe(s.id);
    }
    const after = (await listRecurringSchedules(repos, biz.id))[0];
    expect(after.next_run_date).toBe("2026-02-02");
    expect(after.last_generated_invoice_id).toBe(result.created[3].invoice_id);
    // the source is untouched
    expect((await getInvoiceDetail(repos, src.id))?.status).toBe("sent");
  });

  it("is idempotent and honours the today boundary (AC2)", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    expect((await generateDueRecurringDrafts(repos, "2026-01-04")).created).toHaveLength(0);
    expect((await generateDueRecurringDrafts(repos, "2026-01-05")).created).toHaveLength(1);
    expect((await generateDueRecurringDrafts(repos, "2026-01-05")).created).toHaveLength(0);
    expect(await draftsOf(s.id)).toHaveLength(1);
  });

  it("run-date check alone blocks duplicates even if next_run_date is rewound", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    await generateDueRecurringDrafts(repos, "2026-01-05");
    await updateRecurringSchedule(repos, s.id, { next_run_date: "2026-01-05" });
    const again = await generateDueRecurringDrafts(repos, "2026-01-05");
    expect(again.created).toHaveLength(0);
    expect(await draftsOf(s.id)).toHaveLength(1);
    expect((await listRecurringSchedules(repos, biz.id))[0].next_run_date).toBe("2026-01-12");
  });

  it("shifts period and lines by N periods, equal to chained manual duplicates (AC3)", async () => {
    const src = await source({
      start: "2026-01-01",
      end: "2026-01-07",
      lines: [hourly("2026-01-02"), hourly("2026-01-05", 3000)],
    });
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    const result = await generateDueRecurringDrafts(repos, "2026-02-15");
    expect(result.created.map((c) => c.period_start)).toEqual([
      "2026-01-08",
      "2026-01-15",
      "2026-01-22",
    ]);
    const generated = await draftsOf(s.id);
    let manual = await duplicateInvoice(repos, src.id);
    for (const g of generated) {
      expect(shape(g)).toEqual(shape(manual));
      manual = await duplicateInvoice(repos, manual.id);
    }
    expect(generated[2].period_end).toBe("2026-01-28");
    expect(generated[2].lines.some((l) => l.service_date === "2026-01-30")).toBe(false);
    expect(generated[2].lines.map((l) => l.service_date)).toContain("2026-01-23");
  });

  it("biweekly chains 14-day periods", async () => {
    const src = await source({
      start: "2026-01-01",
      end: "2026-01-14",
      lines: [hourly("2026-01-02")],
    });
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "biweekly",
      next_run_date: "2026-02-01",
    });
    await generateDueRecurringDrafts(repos, "2026-02-15");
    const drafts = await draftsOf(s.id);
    expect(drafts.map((d) => d.period_start)).toEqual(["2026-01-15", "2026-01-29"]);
    expect((await listRecurringSchedules(repos, biz.id))[0].next_run_date).toBe("2026-03-01");
  });

  it("caps catch-up at 36 drafts per call (AC5)", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    const today = "2026-10-05"; // run 40 is 2026-10-05 (39 weeks after 01-05)
    expect((await generateDueRecurringDrafts(repos, today)).created).toHaveLength(36);
    const row = (await listRecurringSchedules(repos, biz.id))[0];
    expect(row.next_run_date).toBe(nextRunDateN("2026-01-05", 36));
    expect((await generateDueRecurringDrafts(repos, today)).created).toHaveLength(4);
    expect(await draftsOf(s.id)).toHaveLength(40);
    expect((await generateDueRecurringDrafts(repos, today)).created).toHaveLength(0);
  });

  it("monthly: calendar-month periods and line dates, month-end sticky (AC14)", async () => {
    const src = await source({
      start: "2026-01-01",
      end: "2026-01-31",
      lines: [hourly("2026-01-15"), hourly("2026-01-31")],
    });
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "monthly",
      next_run_date: "2026-02-01",
    });
    const result = await generateDueRecurringDrafts(repos, "2026-04-01");
    expect(result.created.map((c) => c.period_start)).toEqual([
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
    ]);
    const drafts = await draftsOf(s.id);
    expect(drafts.map((d) => [d.period_start, d.period_end])).toEqual([
      ["2026-02-01", "2026-02-28"],
      ["2026-03-01", "2026-03-31"],
      ["2026-04-01", "2026-04-30"],
    ]);
    expect(drafts.map((d) => d.lines.map((l) => l.service_date))).toEqual([
      ["2026-02-15", "2026-02-28"],
      ["2026-03-15", "2026-03-31"],
      ["2026-04-15", "2026-04-30"],
    ]);
    for (const d of drafts) {
      expect(d.total_cents).toBe(src.total_cents);
      expect(d.lines.map((l) => [l.quantity_milli, l.unit_price_cents])).toEqual(
        src.lines.map((l) => [l.quantity_milli, l.unit_price_cents]),
      );
    }
    // the default duplicate still shifts by day length (31 days)
    const manual = await duplicateInvoice(repos, src.id);
    expect([manual.period_start, manual.period_end]).toEqual(["2026-02-01", "2026-03-03"]);
  });

  it("monthly: leap-year February", async () => {
    const src = await source({
      start: "2028-01-01",
      end: "2028-01-31",
      lines: [hourly("2028-01-31")],
    });
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "monthly",
      next_run_date: "2028-02-01",
    });
    await generateDueRecurringDrafts(repos, "2028-03-01");
    const drafts = await draftsOf(s.id);
    expect(drafts.map((d) => [d.period_start, d.period_end])).toEqual([
      ["2028-02-01", "2028-02-29"],
      ["2028-03-01", "2028-03-31"],
    ]);
    expect(drafts[0].lines[0].service_date).toBe("2028-02-29");
  });

  it("monthly: a base without a period keeps its line dates", async () => {
    const src = await source({ lines: [hourly("2026-01-31")] });
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "monthly",
      next_run_date: "2026-02-01",
    });
    const result = await generateDueRecurringDrafts(repos, "2026-02-01");
    expect(result.created[0].period_start).toBeNull();
    const [d] = await draftsOf(s.id);
    expect(d.lines[0].service_date).toBe("2026-01-31");
    expect(d.issue_date).toBe("2026-02-01");
  });

  it("skips inactive schedules without advancing them", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    await updateRecurringSchedule(repos, s.id, { active: false });
    const result = await generateDueRecurringDrafts(repos, "2026-03-01");
    expect(result).toEqual({ created: [], skipped: [] });
    expect((await listRecurringSchedules(repos, biz.id))[0].next_run_date).toBe("2026-01-05");
  });

  it("a void source pauses its schedule, which then generates nothing", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    await voidInvoice(repos, src.id, "oops");
    const paused = (await listRecurringSchedules(repos, biz.id))[0];
    expect(paused.active).toBe(false);
    expect(paused.paused_reason).toBe("source_voided");
    const result = await generateDueRecurringDrafts(repos, "2026-01-05");
    expect(result).toEqual({ created: [], skipped: [] });
    expect(await draftsOf(s.id)).toHaveLength(0);
  });

  it("generates monthly drafts on the anchor day across a short month", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "monthly",
      next_run_date: "2026-01-31",
    });
    expect(s.anchor_day).toBe(31);
    const result = await generateDueRecurringDrafts(repos, "2026-03-31");
    expect(result.created).toHaveLength(3);
    const dates = (await draftsOf(s.id)).map((d) => d.issue_date).sort();
    expect(dates).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    expect((await listRecurringSchedules(repos, biz.id))[0].next_run_date).toBe("2026-04-30");
  });

  it("reports a failing schedule in skipped while a healthy one still generates", async () => {
    const src = await source();
    const src2 = await source();
    const bad = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    const good = await createRecurringSchedule(repos, {
      source_invoice_id: src2.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    // corrupt the first schedule's run date: the draft is created, then the advance step throws,
    // so only the per-schedule transaction can undo that draft
    await t.db.execute(
      "UPDATE recurring_schedules SET next_run_date = '2026-01-04x' WHERE id = ?",
      [bad.id],
    );
    const countInvoices = async () =>
      (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoices"))[0].n;
    const before = await countInvoices();
    const result = await generateDueRecurringDrafts(repos, "2026-01-05");
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].schedule_id).toBe(bad.id);
    expect(result.skipped[0].reason).toMatch(/issue date/);
    expect(result.created.map((c) => c.schedule_id)).toEqual([good.id]);
    // rolled back: only the healthy schedule's draft was added, the bad schedule is untouched
    expect(await countInvoices()).toBe(before + 1);
    expect(await draftsOf(bad.id)).toHaveLength(0);
    const badRow = await t.db.select<{
      next_run_date: string;
      last_generated_invoice_id: number | null;
    }>("SELECT next_run_date, last_generated_invoice_id FROM recurring_schedules WHERE id = ?", [
      bad.id,
    ]);
    expect(badRow[0]).toEqual({ next_run_date: "2026-01-04x", last_generated_invoice_id: null });
  });

  it("re-reads the schedule inside the transaction (a stale list snapshot cannot revive a paused schedule)", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    const snapshot = await repos.recurringSchedules.listActive();
    expect(snapshot.map((x) => x.id)).toEqual([s.id]);
    await updateRecurringSchedule(repos, s.id, { active: false });
    const stale = {
      ...repos,
      recurringSchedules: { ...repos.recurringSchedules, listActive: async () => snapshot },
    } as Repositories;
    const result = await generateDueRecurringDrafts(stale, "2026-01-12");
    expect(result).toEqual({ created: [], skipped: [] });
    expect(await draftsOf(s.id)).toHaveLength(0);
    const row = (await listRecurringSchedules(repos, biz.id))[0];
    expect(row).toMatchObject({
      active: false,
      next_run_date: "2026-01-05",
      last_generated_invoice_id: null,
    });
  });

  it("overlapping calls with the same today never duplicate a run date", async () => {
    const src = await source();
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-01-05",
    });
    const [a, b] = await Promise.all([
      generateDueRecurringDrafts(repos, "2026-01-12"),
      generateDueRecurringDrafts(repos, "2026-01-12"),
    ]);
    expect(a.created.length + b.created.length).toBe(2);
    expect(await draftsOf(s.id)).toHaveLength(2);
  });

  it("limits generation to opts.businessId", async () => {
    const biz2 = await createBusiness(repos, { name: "Other Co" });
    const cust2 = await createCustomer(repos, { business_id: biz2.id, name: "Initech" });
    const d = await createDraft(repos, {
      business_id: biz2.id,
      customer_id: cust2.id,
      lines: [hourly("2026-01-02")],
    });
    const src2 = await issueInvoice(repos, d.id, { issueDate: "2026-01-08" });
    const src1 = await source();
    for (const id of [src1.id, src2.id]) {
      await createRecurringSchedule(repos, {
        source_invoice_id: id,
        frequency: "weekly",
        next_run_date: "2026-01-05",
      });
    }
    expect(
      (await generateDueRecurringDrafts(repos, "2026-01-05", { businessId: biz2.id })).created,
    ).toHaveLength(1);
    expect((await generateDueRecurringDrafts(repos, "2026-01-05")).created).toHaveLength(1);
    expect((await generateDueRecurringDrafts(repos, "2026-01-05")).created).toHaveLength(0);
  });

  it("chains from last_generated_invoice_id and restarts from the source if it was deleted", async () => {
    const src = await source({
      start: "2026-01-01",
      end: "2026-01-07",
      lines: [hourly("2026-01-02")],
    });
    const s = await createRecurringSchedule(repos, {
      source_invoice_id: src.id,
      frequency: "weekly",
      next_run_date: "2026-02-01",
    });
    const first = await generateDueRecurringDrafts(repos, "2026-02-01");
    await t.db.execute("DELETE FROM invoice_lines WHERE invoice_id = ?", [
      first.created[0].invoice_id,
    ]);
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [first.created[0].invoice_id]);
    const second = await generateDueRecurringDrafts(repos, "2026-02-08");
    expect(second.created).toHaveLength(1);
    expect(second.created[0].period_start).toBe("2026-01-08"); // restarted from the source
    expect(await draftsOf(s.id)).toHaveLength(1);
  });
});

function nextRunDateN(date: string, n: number): string {
  let d = date;
  for (let i = 0; i < n; i++) d = nextRunDate(d, "weekly");
  return d;
}
