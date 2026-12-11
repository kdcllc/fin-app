import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  archiveBusiness,
  archiveCustomer,
  countActiveBusinesses,
  createBusiness,
  createCustomer,
  effectiveTermsDays,
  getBusiness,
  getDefaultBusiness,
  listBusinesses,
  listCustomFields,
  listCustomers,
  listDepositAccounts,
  raiseNextSeq,
  saveCustomFields,
  setDefaultBusiness,
  setDepositAccounts,
  updateBusiness,
  updateCustomer,
  validateLogoBase64,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function pngB64(extraBytes = 4): string {
  return Buffer.from([...PNG_HEAD, ...new Array(extraBytes).fill(1)]).toString("base64");
}

let t: TestDb;
let repos: Repositories;

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});
afterEach(() => t.close());

async function rootId(role: string): Promise<number> {
  const rows = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    role,
  ]);
  return rows[0].id;
}

async function addAccount(
  name: string,
  type: string,
  placeholder = 0,
  root = "root_asset",
): Promise<number> {
  const parent = await rootId(root);
  const r = await t.db.execute(
    "INSERT INTO accounts (name, type, parent_id, placeholder) VALUES (?, ?, ?, ?)",
    [name, type, parent, placeholder],
  );
  return r.lastInsertId;
}

describe("validateLogoBase64", () => {
  it("accepts a PNG and rejects non-PNG, bad base64 and oversize", () => {
    expect(validateLogoBase64(pngB64())).toBeNull();
    expect(validateLogoBase64(Buffer.from("GIF89a-not-png").toString("base64"))).not.toBeNull();
    expect(validateLogoBase64("not base64!!")).not.toBeNull();
    expect(validateLogoBase64("")).not.toBeNull();
    expect(validateLogoBase64(pngB64(1_048_576))).not.toBeNull();
    expect(validateLogoBase64(pngB64(1_048_576 - 8))).toBeNull();
  });
});

describe("business CRUD", () => {
  it("first business becomes default, later ones do not", async () => {
    const a = await createBusiness(repos, { name: "  Alpha  " });
    const b = await createBusiness(repos, { name: "Beta" });
    expect(a.name).toBe("Alpha");
    expect(a.is_default).toBe(true);
    expect(b.is_default).toBe(false);
    expect(a.payment_terms_days).toBe(30);
    expect(a.seq_reset_yearly).toBe(true);
    expect((await getDefaultBusiness(repos))?.id).toBe(a.id);
    expect(await countActiveBusinesses(repos)).toBe(2);
  });

  it.each([
    [{ name: "  " }, "name"],
    [{ name: "x", payment_terms_days: 366 }, "payment_terms_days"],
    [{ name: "x", payment_terms_days: 1.5 }, "payment_terms_days"],
    [{ name: "x", payment_terms_days: -1 }, "payment_terms_days"],
    [{ name: "x", default_tax_rate_bp: 10001 }, "default_tax_rate_bp"],
    [{ name: "x", default_tax_rate_bp: 1.5 }, "default_tax_rate_bp"],
    [{ name: "x", number_pattern: "{YYYY}" }, "number_pattern"],
    [{ name: "x", credit_number_pattern: "{BAD}{SEQ}" }, "credit_number_pattern"],
    [{ name: "x", logo_png_base64: "AAAA" }, "logo_png_base64"],
  ])("rejects invalid input %j naming the field", async (input, field) => {
    const err = await createBusiness(repos, input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain(field);
    expect(await listBusinesses(repos, { includeArchived: true })).toHaveLength(0);
  });

  it("stores a valid logo and patterns; update validates and persists", async () => {
    const b = await createBusiness(repos, {
      name: "A",
      logo_png_base64: pngB64(),
      number_pattern: "INV{SEQ}",
      seq_reset_yearly: false,
    });
    expect(b.logo_png_base64).toBe(pngB64());
    expect(b.seq_reset_yearly).toBe(false);
    const u = await updateBusiness(repos, b.id, { name: " Z ", payment_terms_days: 45 });
    expect(u.name).toBe("Z");
    expect(u.payment_terms_days).toBe(45);
    expect(u.number_pattern).toBe("INV{SEQ}");
    await expect(updateBusiness(repos, b.id, { payment_terms_days: 400 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(updateBusiness(repos, 999, { name: "q" })).rejects.toBeInstanceOf(ValidationError);
    const cleared = await updateBusiness(repos, b.id, { logo_png_base64: null });
    expect(cleared.logo_png_base64).toBeNull();
  });

  it("setDefaultBusiness switches the default atomically", async () => {
    const a = await createBusiness(repos, { name: "A" });
    const b = await createBusiness(repos, { name: "B" });
    await setDefaultBusiness(repos, b.id);
    expect((await getBusiness(repos, a.id))?.is_default).toBe(false);
    expect((await getBusiness(repos, b.id))?.is_default).toBe(true);
    const defaults = await t.db.select("SELECT id FROM businesses WHERE is_default = 1");
    expect(defaults).toHaveLength(1);
  });

  it("refuses archiving the default while another active business exists", async () => {
    const a = await createBusiness(repos, { name: "A" });
    const b = await createBusiness(repos, { name: "B" });
    await expect(archiveBusiness(repos, a.id, true)).rejects.toBeInstanceOf(ValidationError);
    expect((await getBusiness(repos, a.id))?.archived).toBe(false);
    // non-default can be archived; then the default becomes the only active one
    await archiveBusiness(repos, b.id, true);
    expect(await listBusinesses(repos)).toHaveLength(1);
    expect(await listBusinesses(repos, { includeArchived: true })).toHaveLength(2);
    await archiveBusiness(repos, a.id, true);
    const a2 = await getBusiness(repos, a.id);
    expect(a2?.archived).toBe(true);
    expect(a2?.is_default).toBe(false);
    expect(await getDefaultBusiness(repos)).toBeNull();
    // un-archiving with no default restores it as default
    await archiveBusiness(repos, a.id, false);
    expect((await getDefaultBusiness(repos))?.id).toBe(a.id);
  });

  it("allows archiving the default after picking a new default", async () => {
    const a = await createBusiness(repos, { name: "A" });
    const b = await createBusiness(repos, { name: "B" });
    await setDefaultBusiness(repos, b.id);
    await archiveBusiness(repos, a.id, true);
    expect((await getBusiness(repos, a.id))?.archived).toBe(true);
    await expect(setDefaultBusiness(repos, a.id)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("deposit accounts", () => {
  it("replaces the set and accepts only non-placeholder asset accounts", async () => {
    const biz = await createBusiness(repos, { name: "A" });
    const bank = await addAccount("Bank", "ASSET");
    const bank2 = await addAccount("Bank2", "ASSET");
    const folder = await addAccount("Folder", "ASSET", 1);
    const income = await addAccount("Sales", "INCOME", 0, "root_income");
    await setDepositAccounts(repos, biz.id, [bank, bank2, bank]);
    expect(await listDepositAccounts(repos, biz.id)).toEqual([bank, bank2].sort((x, y) => x - y));
    await setDepositAccounts(repos, biz.id, [bank2]);
    expect(await listDepositAccounts(repos, biz.id)).toEqual([bank2]);

    for (const bad of [folder, income, 99999]) {
      await expect(setDepositAccounts(repos, biz.id, [bank, bad])).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    // failed call left the previous set intact
    expect(await listDepositAccounts(repos, biz.id)).toEqual([bank2]);
    await setDepositAccounts(repos, biz.id, []);
    expect(await listDepositAccounts(repos, biz.id)).toEqual([]);
  });
});

describe("raiseNextSeq", () => {
  it("raises within a year, never lowers, and moves forward across years", async () => {
    const b = await createBusiness(repos, { name: "A" });
    await raiseNextSeq(repos, b.id, 10, 2026);
    let cur = (await getBusiness(repos, b.id))!;
    expect([cur.next_seq, cur.seq_year]).toEqual([10, 2026]);
    await raiseNextSeq(repos, b.id, 5, 2026);
    cur = (await getBusiness(repos, b.id))!;
    expect(cur.next_seq).toBe(10);
    await raiseNextSeq(repos, b.id, 11, 2026);
    expect((await getBusiness(repos, b.id))!.next_seq).toBe(11);
    await raiseNextSeq(repos, b.id, 99, 2025); // older year: ignored
    cur = (await getBusiness(repos, b.id))!;
    expect([cur.next_seq, cur.seq_year]).toEqual([11, 2026]);
    await raiseNextSeq(repos, b.id, 2, 2027); // newer year
    cur = (await getBusiness(repos, b.id))!;
    expect([cur.next_seq, cur.seq_year]).toEqual([2, 2027]);
  });

  it("targets the credit-note series separately", async () => {
    const b = await createBusiness(repos, { name: "A" });
    await raiseNextSeq(repos, b.id, 4, 2026, "credit_note");
    const cur = (await getBusiness(repos, b.id))!;
    expect([cur.credit_next_seq, cur.credit_seq_year]).toEqual([4, 2026]);
    expect([cur.next_seq, cur.seq_year]).toEqual([1, null]);
    await raiseNextSeq(repos, b.id, 2, 2026, "credit_note");
    expect((await getBusiness(repos, b.id))!.credit_next_seq).toBe(4);
  });

  it("only raises the seq when yearly reset is off", async () => {
    const b = await createBusiness(repos, { name: "A", seq_reset_yearly: false });
    await raiseNextSeq(repos, b.id, 9, 2026);
    await raiseNextSeq(repos, b.id, 3, 2027);
    expect((await getBusiness(repos, b.id))!.next_seq).toBe(9);
  });

  it("never moves seq_year backwards when yearly reset is off, for both series", async () => {
    const b = await createBusiness(repos, { name: "A", seq_reset_yearly: false });
    await raiseNextSeq(repos, b.id, 5, 2026);
    await raiseNextSeq(repos, b.id, 8, 2025);
    let cur = (await getBusiness(repos, b.id))!;
    expect([cur.next_seq, cur.seq_year]).toEqual([8, 2026]);
    await raiseNextSeq(repos, b.id, 9, 2027);
    cur = (await getBusiness(repos, b.id))!;
    expect([cur.next_seq, cur.seq_year]).toEqual([9, 2027]);
    await raiseNextSeq(repos, b.id, 4, 2026, "credit_note");
    await raiseNextSeq(repos, b.id, 6, 2024, "credit_note");
    cur = (await getBusiness(repos, b.id))!;
    expect([cur.credit_next_seq, cur.credit_seq_year]).toEqual([6, 2026]);
  });

  it("sets the seq year when raising from a null year with yearly reset off", async () => {
    const b = await createBusiness(repos, { name: "A", seq_reset_yearly: false });
    await raiseNextSeq(repos, b.id, 3, 2025);
    const cur = (await getBusiness(repos, b.id))!;
    expect([cur.next_seq, cur.seq_year]).toEqual([3, 2025]);
  });
});

describe("customers", () => {
  let bizId: number;
  beforeEach(async () => {
    bizId = (await createBusiness(repos, { name: "A", payment_terms_days: 14 })).id;
  });

  it("creates with defaults and enforces case-insensitive unique names per business", async () => {
    const c = await createCustomer(repos, {
      business_id: bizId,
      name: " Acme ",
      default_rate_cents: 12500,
    });
    expect(c.name).toBe("Acme");
    expect(c.default_rate_cents).toBe(12500);
    expect(c.payment_terms_days).toBeNull();
    expect(c.archived).toBe(false);
    await expect(
      createCustomer(repos, { business_id: bizId, name: "ACME" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const other = await createBusiness(repos, { name: "B" });
    await createCustomer(repos, { business_id: other.id, name: "acme" });
    const d = await createCustomer(repos, { business_id: bizId, name: "Dyna" });
    await expect(updateCustomer(repos, d.id, { name: "aCmE" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    // renaming to its own name with different case is fine
    expect((await updateCustomer(repos, d.id, { name: "DYNA" })).name).toBe("DYNA");
  });

  it("validates rate, terms and name", async () => {
    for (const bad of [
      { name: " " },
      { name: "x", default_rate_cents: -1 },
      { name: "x", default_rate_cents: 1.5 },
      { name: "x", payment_terms_days: -1 },
    ]) {
      await expect(createCustomer(repos, { business_id: bizId, ...bad })).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    await expect(createCustomer(repos, { business_id: 999, name: "x" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    const c = await createCustomer(repos, {
      business_id: bizId,
      name: "ok",
      default_rate_cents: 0,
    });
    await expect(updateCustomer(repos, c.id, { default_rate_cents: -5 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    const nulled = await updateCustomer(repos, c.id, { default_rate_cents: null });
    expect(nulled.default_rate_cents).toBeNull();
  });

  it("inherits terms from the business unless set", async () => {
    const biz = (await getBusiness(repos, bizId))!;
    const inherit = await createCustomer(repos, { business_id: bizId, name: "I" });
    const own = await createCustomer(repos, {
      business_id: bizId,
      name: "O",
      payment_terms_days: 0,
    });
    expect(effectiveTermsDays(inherit, biz)).toBe(14);
    expect(effectiveTermsDays(own, biz)).toBe(0);
  });

  it("lists active only by default, archived on request, sorted by name", async () => {
    const b = await createCustomer(repos, { business_id: bizId, name: "bravo" });
    await createCustomer(repos, { business_id: bizId, name: "Alpha" });
    await archiveCustomer(repos, b.id, true);
    expect((await listCustomers(repos, bizId)).map((c) => c.name)).toEqual(["Alpha"]);
    expect(
      (await listCustomers(repos, bizId, { includeArchived: true })).map((c) => c.name),
    ).toEqual(["Alpha", "bravo"]);
    await archiveCustomer(repos, b.id, false);
    expect(await listCustomers(repos, bizId)).toHaveLength(2);
  });

  it("allows archiving a customer that has a sent, unpaid invoice", async () => {
    const c = await createCustomer(repos, { business_id: bizId, name: "Open" });
    await t.db.execute(
      "INSERT INTO invoices (business_id, customer_id, number, status, total_cents) VALUES (?, ?, 'X1', 'sent', 1000)",
      [bizId, c.id],
    );
    await archiveCustomer(repos, c.id, true);
    expect((await listCustomers(repos, bizId, { includeArchived: true }))[0].archived).toBe(true);
  });
});

describe("custom fields", () => {
  it("replaces the owner's set, preserves sort_order, and isolates owners", async () => {
    const biz = await createBusiness(repos, { name: "A" });
    const cust = await createCustomer(repos, { business_id: biz.id, name: "C" });
    const saved = await saveCustomFields(repos, { business_id: biz.id }, [
      { label: "VAT", value: "123", sort_order: 5 },
      { label: " PO ", value: "x", sort_order: 1, print_on_invoice: false },
    ]);
    expect(saved.map((f) => [f.label, f.sort_order, f.print_on_invoice])).toEqual([
      ["PO", 1, false],
      ["VAT", 5, true],
    ]);
    await saveCustomFields(repos, { customer_id: cust.id }, [{ label: "Ref", value: "r" }]);
    await saveCustomFields(repos, { business_id: biz.id }, [{ label: "Only", value: "" }]);
    expect((await listCustomFields(repos, { business_id: biz.id })).map((f) => f.label)).toEqual([
      "Only",
    ]);
    expect(await listCustomFields(repos, { customer_id: cust.id })).toHaveLength(1);
    await saveCustomFields(repos, { business_id: biz.id }, []);
    expect(await listCustomFields(repos, { business_id: biz.id })).toEqual([]);
  });

  it("supports invoice owners and rejects empty labels without changing the set", async () => {
    const biz = await createBusiness(repos, { name: "A" });
    const cust = await createCustomer(repos, { business_id: biz.id, name: "C" });
    const inv = await t.db.execute(
      "INSERT INTO invoices (business_id, customer_id) VALUES (?, ?)",
      [biz.id, cust.id],
    );
    const owner = { invoice_id: inv.lastInsertId };
    await saveCustomFields(repos, owner, [{ label: "A", value: "1" }]);
    await expect(
      saveCustomFields(repos, owner, [{ label: "  ", value: "2" }]),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await listCustomFields(repos, owner)).toHaveLength(1);
  });

  it("reports a missing owner as a readable ValidationError, not a raw FK failure", async () => {
    const fields = [{ label: "A", value: "1" }];
    const invoice = saveCustomFields(repos, { invoice_id: 42 }, fields);
    await expect(invoice).rejects.toBeInstanceOf(ValidationError);
    await expect(invoice).rejects.toThrow("invoice 42 not found");
    await expect(saveCustomFields(repos, { customer_id: 7 }, fields)).rejects.toThrow(
      "customer 7 not found",
    );
    await expect(saveCustomFields(repos, { business_id: 9 }, fields)).rejects.toThrow(
      "business 9 not found",
    );
    await expect(saveCustomFields(repos, { invoice_id: 42 }, fields)).rejects.not.toThrow(
      /FOREIGN KEY/i,
    );
  });
});

describe("repository SQL shape", () => {
  it("emits no row-returning statements inside batches", async () => {
    const biz = await createBusiness(repos, { name: "A" });
    const bank = await addAccount("Bank", "ASSET");
    t.calls.length = 0;
    await setDepositAccounts(repos, biz.id, [bank]);
    await saveCustomFields(repos, { business_id: biz.id }, [{ label: "a", value: "b" }]);
    for (const call of t.calls.filter((c) => c.kind === "batch")) {
      for (const sql of call.sql.split(";\n")) {
        expect(sql.trim()).toMatch(/^(INSERT|DELETE|UPDATE)/i);
        expect(sql).not.toMatch(/RETURNING/i);
      }
    }
  });
});
