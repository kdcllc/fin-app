import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  createBusiness,
  createCustomer,
  getCustomer,
  updateBusiness,
  updateCustomer,
  type Business,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme" });
});
afterEach(() => t.close());

describe("business extras validation", () => {
  it("rejects an invalid estimate number pattern", async () => {
    await expect(
      updateBusiness(repos, biz.id, { estimate_number_pattern: "Q-{NOPE}" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createBusiness(repos, { name: "B", estimate_number_pattern: "Q-{NOPE}" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("bounds estimate_valid_days to 0-365", async () => {
    for (const v of [366, -1, 1.5]) {
      await expect(
        updateBusiness(repos, biz.id, { estimate_valid_days: v }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(
      (await updateBusiness(repos, biz.id, { estimate_valid_days: 365 })).estimate_valid_days,
    ).toBe(365);
    expect(
      (await updateBusiness(repos, biz.id, { estimate_valid_days: 0 })).estimate_valid_days,
    ).toBe(0);
  });

  it("validates late fee fields", async () => {
    await expect(
      updateBusiness(repos, biz.id, { late_fee_kind: "weekly" as never }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      updateBusiness(repos, biz.id, { late_fee_kind: "percent", late_fee_value: 10001 }),
    ).rejects.toBeInstanceOf(ValidationError);
    const flat = await updateBusiness(repos, biz.id, {
      late_fee_kind: "flat",
      late_fee_value: 10001,
    });
    expect(flat.late_fee_value).toBe(10001);
    await expect(
      updateBusiness(repos, biz.id, { late_fee_after_days: 1.5 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      updateBusiness(repos, biz.id, { late_fee_after_days: 366 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(updateBusiness(repos, biz.id, { late_fee_value: -1 })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("uses the stored kind when only the value is patched, and the stored value when only the kind is", async () => {
    await updateBusiness(repos, biz.id, { late_fee_kind: "percent", late_fee_value: 500 });
    await expect(updateBusiness(repos, biz.id, { late_fee_value: 10001 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await updateBusiness(repos, biz.id, { late_fee_kind: "flat", late_fee_value: 20000 });
    await expect(
      updateBusiness(repos, biz.id, { late_fee_kind: "percent" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("stores whitespace templates as null and rejects non-strings", async () => {
    const saved = await updateBusiness(repos, biz.id, {
      invoice_email_subject: "   ",
      invoice_email_body: "",
      reminder_email_subject: "Hi",
    });
    expect(saved.invoice_email_subject).toBeNull();
    expect(saved.invoice_email_body).toBeNull();
    expect(saved.reminder_email_subject).toBe("Hi");
    await expect(
      updateBusiness(repos, biz.id, { estimate_email_body: 5 as never }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("round-trips every new field", async () => {
    const patch = {
      estimate_number_pattern: "EST-{YYYY}-{SEQ:3}",
      estimate_valid_days: 14,
      invoice_email_subject: "IS",
      invoice_email_body: "IB",
      reminder_email_subject: "RS",
      reminder_email_body: "RB",
      estimate_email_subject: "ES",
      estimate_email_body: "EB",
      late_fee_kind: "percent" as const,
      late_fee_value: 150,
      late_fee_after_days: 15,
    };
    const created = await createBusiness(repos, { name: "Full", ...patch });
    expect(created).toMatchObject(patch);
    const updated = await updateBusiness(repos, biz.id, patch);
    expect(updated).toMatchObject(patch);
    expect(updated.estimate_next_seq).toBe(1);
    expect(updated.estimate_seq_year).toBeNull();
  });

  it("keeps goal-1 defaults", () => {
    expect(biz.payment_terms_days).toBe(30);
    expect(biz.number_pattern).toBe("{YYYY}{SEQ:4}");
    expect(biz.estimate_number_pattern).toBe("Q-{YYYY}{SEQ:4}");
    expect(biz.late_fee_kind).toBe("none");
    expect(biz.late_fee_after_days).toBe(30);
  });
});

describe("customer late-fee override validation", () => {
  it("requires kind, value and days when override is true", async () => {
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "A", late_fee_override: true }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createCustomer(repos, {
        business_id: biz.id,
        name: "A",
        late_fee_override: true,
        late_fee_kind: null,
        late_fee_value: 5,
        late_fee_after_days: 5,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    const ok = await createCustomer(repos, {
      business_id: biz.id,
      name: "B",
      late_fee_override: true,
      late_fee_kind: "flat",
      late_fee_value: 2500,
      late_fee_after_days: 10,
    });
    expect(ok).toMatchObject({
      late_fee_override: true,
      late_fee_kind: "flat",
      late_fee_value: 2500,
      late_fee_after_days: 10,
    });
  });

  it("checks the stored row on update and persists the boolean as 0/1", async () => {
    const c = await createCustomer(repos, { business_id: biz.id, name: "C" });
    expect(c.late_fee_override).toBe(false);
    await expect(updateCustomer(repos, c.id, { late_fee_override: true })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      updateCustomer(repos, c.id, {
        late_fee_override: true,
        late_fee_kind: "percent",
        late_fee_value: 10001,
        late_fee_after_days: 5,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await updateCustomer(repos, c.id, {
      late_fee_override: true,
      late_fee_kind: "percent",
      late_fee_value: 500,
      late_fee_after_days: 5,
    });
    const raw = await t.db.select<{ late_fee_override: number }>(
      "SELECT late_fee_override FROM customers WHERE id = ?",
      [c.id],
    );
    expect(raw[0].late_fee_override).toBe(1);
    // Clearing the kind while the override is on is rejected via the stored row.
    await expect(updateCustomer(repos, c.id, { late_fee_kind: null })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await updateCustomer(repos, c.id, { late_fee_override: false });
    expect((await getCustomer(repos, c.id))?.late_fee_override).toBe(false);
  });

  it("rejects a non-boolean override and bad values", async () => {
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "D", late_fee_override: 1 as never }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "D", late_fee_kind: "weekly" as never }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createCustomer(repos, { business_id: biz.id, name: "D", late_fee_after_days: 1.5 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
