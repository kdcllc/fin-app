import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  acceptEstimate,
  buildEstimateRenderSpec,
  computeTotals,
  convertEstimateToInvoice,
  createBusiness,
  createCustomer,
  createDraft,
  createEstimate,
  declineEstimate,
  deleteDraft,
  deleteEstimate,
  deriveEstimateStatus,
  getBusiness,
  getEstimateDetail,
  getInvoiceDetail,
  listEstimates,
  markEstimateSent,
  nextEstimateNumberPreview,
  recordEstimateDocument,
  saveCustomFields,
  updateEstimate,
  type Business,
  type Customer,
  type NewInvoiceLine,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Consulting" });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex", external_id: "GLB" });
});
afterEach(() => t.close());

const item = (cents: number, extra: Partial<NewInvoiceLine> = {}): NewInvoiceLine => ({
  kind: "item",
  description: "Service",
  quantity_milli: 1000,
  unit_price_cents: cents,
  ...extra,
});

async function est(extra: Record<string, unknown> = {}) {
  return createEstimate(repos, {
    business_id: biz.id,
    customer_id: cust.id,
    issue_date: "2026-03-01",
    lines: [item(10000)],
    ...extra,
  });
}

async function count(table: string): Promise<number> {
  const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return rows[0].n;
}

async function reload(id: number, today = "2026-03-02") {
  return (await getEstimateDetail(repos, id, today))!;
}

describe("createEstimate", () => {
  it("computes totals with computeTotals, starts as draft, numbered, valid 30 days (AC1)", async () => {
    const lines = [item(12345, { quantity_milli: 2500 }), item(999, { taxable: false })];
    const e = await est({
      lines,
      tax_rate_bp: 825,
      discount_kind: "percent",
      discount_value: 1000,
    });
    const expected = computeTotals(lines, {
      tax_rate_bp: 825,
      discount_kind: "percent",
      discount_value: 1000,
    });
    expect(e.subtotal_cents).toBe(expected.subtotal_cents);
    expect(e.discount_cents).toBe(expected.discount_cents);
    expect(e.tax_cents).toBe(expected.tax_cents);
    expect(e.total_cents).toBe(expected.total_cents);
    expect(e.total_cents).toBeGreaterThan(0);
    expect(e.status).toBe("draft");
    expect(e.number).toBe("Q-20260001");
    expect(e.valid_until).toBe("2026-03-31");
    expect(e.lines).toHaveLength(2);
  });

  it("honours an explicit valid_until, explicit null notes and business defaults", async () => {
    await t.db.execute("UPDATE businesses SET default_notes = 'Thanks', default_tax_rate_bp = 500");
    const a = await est();
    expect(a.notes).toBe("Thanks");
    expect(a.tax_rate_bp).toBe(500);
    const b = await est({ notes: null, valid_until: "2026-12-31" });
    expect(b.notes).toBeNull();
    expect(b.valid_until).toBe("2026-12-31");
  });

  it("uses the customer's default hourly rate unless given", async () => {
    await t.db.execute("UPDATE customers SET default_rate_cents = 9000");
    expect((await est()).hourly_rate_cents).toBe(9000);
    expect((await est({ hourly_rate_cents: null })).hourly_rate_cents).toBeNull();
  });

  it("validates input", async () => {
    const other = await createBusiness(repos, { name: "Other" });
    const otherCust = await createCustomer(repos, { business_id: other.id, name: "Initech" });
    await expect(est({ customer_id: otherCust.id })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ business_id: 9999 })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ issue_date: "2026-02-30" })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ issue_date: "03/01/2026" })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ valid_until: "tomorrow" })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ tax_rate_bp: 10001 })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ discount_kind: "percent", discount_value: 10001 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(est({ discount_kind: "bogus" })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ lines: [item(1.5)] })).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ lines: [item(100, { quantity_milli: 1.5 })] })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      est({ lines: [{ ...item(100), kind: "bogus" as unknown as "item" }] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(est({ custom_fields: [{ label: " ", value: "x" }] })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await count("estimates")).toBe(0);
    expect((await getBusiness(repos, biz.id))!.estimate_next_seq).toBe(1);
  });
});

describe("estimate numbering", () => {
  it("allocates Q-20260001 then Q-20260002 and advances the counter (AC2)", async () => {
    const a = await est();
    expect(a.number).toBe("Q-20260001");
    expect(a.valid_until).toBe("2026-03-31");
    const afterFirst = (await getBusiness(repos, biz.id))!;
    expect(afterFirst.estimate_next_seq).toBe(2);
    expect(afterFirst.estimate_seq_year).toBe(2026);
    const b = await est();
    expect(b.number).toBe("Q-20260002");
  });

  it("restarts per year when seq_reset_yearly is on (AC2)", async () => {
    await est();
    await est();
    const c = await est({ issue_date: "2027-01-05" });
    expect(c.number).toBe("Q-20270001");
    const business = (await getBusiness(repos, biz.id))!;
    expect(business.estimate_next_seq).toBe(2);
    expect(business.estimate_seq_year).toBe(2027);
  });

  it("continues across years when seq_reset_yearly is off (AC2)", async () => {
    await t.db.execute("UPDATE businesses SET seq_reset_yearly = 0");
    await est();
    await est();
    const c = await est({ issue_date: "2027-01-05" });
    expect(c.number).toBe("Q-20270003");
  });

  it("previews exactly the number the next createEstimate allocates (AC2)", async () => {
    const fresh = (await getBusiness(repos, biz.id))!;
    expect(nextEstimateNumberPreview(fresh, "2026-05-01")).toBe("Q-20260001");
    await est();
    await est();
    const business = (await getBusiness(repos, biz.id))!;
    for (const date of ["2026-03-01", "2027-02-01"]) {
      const preview = nextEstimateNumberPreview(business, date);
      const created = await est({ issue_date: date });
      expect(created.number).toBe(preview);
    }
    await t.db.execute("UPDATE businesses SET seq_reset_yearly = 0");
    const noReset = (await getBusiness(repos, biz.id))!;
    expect(nextEstimateNumberPreview(noReset, "2030-01-01")).toBe(
      (await est({ issue_date: "2030-01-01" })).number,
    );
  });

  it("skips numbers already used by the business and leaves the counter past them (AC3)", async () => {
    await est(); // Q-20260001 (counter now 2)
    await t.db.execute("UPDATE businesses SET estimate_next_seq = 1");
    const e = await est();
    expect(e.number).toBe("Q-20260002");
    expect((await getBusiness(repos, biz.id))!.estimate_next_seq).toBe(3);
  });

  it("does not count another business's estimate numbers as collisions (AC3)", async () => {
    const other = await createBusiness(repos, { name: "Other" });
    const otherCust = await createCustomer(repos, { business_id: other.id, name: "Initech" });
    const o = await createEstimate(repos, {
      business_id: other.id,
      customer_id: otherCust.id,
      issue_date: "2026-03-01",
    });
    expect(o.number).toBe("Q-20260001");
    expect((await est()).number).toBe("Q-20260001");
  });

  it("never lowers the counter", async () => {
    await t.db.execute("UPDATE businesses SET estimate_next_seq = 50, estimate_seq_year = 2026");
    await est({ issue_date: "2025-06-01" }); // earlier year, reset on -> seq 1
    const business = (await getBusiness(repos, biz.id))!;
    expect(business.estimate_next_seq).toBe(50);
    expect(business.estimate_seq_year).toBe(2026);
  });
});

describe("deriveEstimateStatus (AC4)", () => {
  it("is strict at the valid_until boundary", () => {
    expect(deriveEstimateStatus("sent", "2026-03-31", "2026-03-31")).toBe("sent");
    expect(deriveEstimateStatus("sent", "2026-03-31", "2026-04-01")).toBe("expired");
  });
  it("never expires non-sent statuses or open-ended estimates", () => {
    expect(deriveEstimateStatus("accepted", "2026-03-31", "2027-01-01")).toBe("accepted");
    expect(deriveEstimateStatus("declined", "2026-03-31", "2027-01-01")).toBe("declined");
    expect(deriveEstimateStatus("draft", "2026-03-31", "2027-01-01")).toBe("draft");
    expect(deriveEstimateStatus("sent", null, "2027-01-01")).toBe("sent");
  });
  it("is reported by listEstimates and getEstimateDetail", async () => {
    const e = await est();
    await markEstimateSent(repos, e.id, "2026-03-02");
    const on = await listEstimates(repos, { business_id: biz.id }, "2026-03-31");
    const after = await listEstimates(repos, { business_id: biz.id }, "2026-04-01");
    expect(on[0].display_status).toBe("sent");
    expect(after[0].display_status).toBe("expired");
    expect((await reload(e.id, "2026-04-01")).display_status).toBe("expired");
    expect(await getEstimateDetail(repos, 9999, "2026-04-01")).toBeNull();
  });
});

describe("updateEstimate / deleteEstimate / markEstimateSent (AC7)", () => {
  it("edits a draft keeping the number and replaces lines wholesale", async () => {
    const e = await est();
    const u = await updateEstimate(repos, e.id, {
      lines: [item(500), item(700)],
      tax_rate_bp: 1000,
      custom_fields: [{ label: "PO", value: "42" }],
    });
    expect(u.number).toBe(e.number);
    expect(u.lines).toHaveLength(2);
    expect(u.subtotal_cents).toBe(1200);
    expect(u.tax_cents).toBe(120);
    expect(u.custom_fields.map((f) => f.label)).toEqual(["PO"]);
    const cleared = await updateEstimate(repos, e.id, { custom_fields: [] });
    expect(cleared.custom_fields).toHaveLength(0);
  });

  it("recomputes totals from stored lines when only tax/discount change", async () => {
    const e = await est({ lines: [item(10000)] });
    const u = await updateEstimate(repos, e.id, {
      tax_rate_bp: 1000,
      discount_kind: "amount",
      discount_value: 1000,
    });
    expect(u.lines).toHaveLength(1);
    expect(u.subtotal_cents).toBe(10000);
    expect(u.discount_cents).toBe(1000);
    expect(u.total_cents).toBe(9900);
  });

  it("validates patches (customer ownership, header)", async () => {
    const e = await est();
    await expect(updateEstimate(repos, e.id, { customer_id: 9999 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(updateEstimate(repos, e.id, { tax_rate_bp: -1 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(updateEstimate(repos, 9999, {})).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects update and delete on a non-draft estimate", async () => {
    const e = await est();
    await markEstimateSent(repos, e.id, "2026-03-02");
    await expect(updateEstimate(repos, e.id, { notes: "x" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(deleteEstimate(repos, e.id)).rejects.toBeInstanceOf(ValidationError);
    expect(await count("estimates")).toBe(1);
  });

  it("deleting a draft removes lines, custom fields and documents; the number is not returned", async () => {
    const e = await est({ custom_fields: [{ label: "PO", value: "1" }] });
    await recordEstimateDocument(repos, e.id, {
      kind: "pdf",
      archived_path: "a.pdf",
      sha256: "abc",
      version: 1,
      spec_sha256: null,
    });
    expect(await count("estimate_lines")).toBe(1);
    expect(await count("estimate_custom_fields")).toBe(1);
    expect(await count("estimate_documents")).toBe(1);
    await deleteEstimate(repos, e.id);
    expect(await count("estimates")).toBe(0);
    expect(await count("estimate_lines")).toBe(0);
    expect(await count("estimate_custom_fields")).toBe(0);
    expect(await count("estimate_documents")).toBe(0);
    expect((await getBusiness(repos, biz.id))!.estimate_next_seq).toBe(2);
    expect((await est()).number).toBe("Q-20260002");
    await expect(deleteEstimate(repos, 9999)).rejects.toBeInstanceOf(ValidationError);
  });

  it("marks a draft sent and sets sent_at; other statuses cannot be re-sent", async () => {
    const e = await est();
    const s = await markEstimateSent(repos, e.id, "2026-03-02T10:00:00Z");
    expect(s.status).toBe("sent");
    expect(s.sent_at).toBe("2026-03-02T10:00:00Z");
    await expect(markEstimateSent(repos, e.id, "2026-03-03")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await acceptEstimate(repos, e.id, "2026-03-04");
    await expect(markEstimateSent(repos, e.id, "2026-03-05")).rejects.toBeInstanceOf(
      ValidationError,
    );
    const d = await est();
    await markEstimateSent(repos, d.id, "2026-03-02");
    await declineEstimate(repos, d.id, "2026-03-04");
    await expect(markEstimateSent(repos, d.id, "2026-03-05")).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("cannot mark a line-less, zero-total or 100%-discounted estimate sent (money edges)", async () => {
    const noLines = await est({ lines: [] });
    await expect(markEstimateSent(repos, noLines.id, "2026-03-02")).rejects.toBeInstanceOf(
      ValidationError,
    );
    const zero = await est({ lines: [item(0)] });
    await expect(markEstimateSent(repos, zero.id, "2026-03-02")).rejects.toBeInstanceOf(
      ValidationError,
    );
    const full = await est({ discount_kind: "percent", discount_value: 10000 });
    expect(full.total_cents).toBe(0);
    await expect(markEstimateSent(repos, full.id, "2026-03-02")).rejects.toBeInstanceOf(
      ValidationError,
    );
    const negative = await est({ lines: [item(10000), item(2000, { quantity_milli: -1000 })] });
    expect(negative.total_cents).toBe(8000);
    expect((await markEstimateSent(repos, negative.id, "2026-03-02")).status).toBe("sent");
    const negTotal = await est({ lines: [item(1000), item(2000, { quantity_milli: -1000 })] });
    expect(negTotal.total_cents).toBeLessThan(0);
    await expect(markEstimateSent(repos, negTotal.id, "2026-03-02")).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe("accept / decline", () => {
  it("accepts and declines from sent only", async () => {
    const a = await est();
    await expect(acceptEstimate(repos, a.id, "2026-03-03")).rejects.toBeInstanceOf(ValidationError);
    await expect(declineEstimate(repos, a.id, "2026-03-03")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await markEstimateSent(repos, a.id, "2026-03-02");
    const acc = await acceptEstimate(repos, a.id, "2026-03-03");
    expect(acc.status).toBe("accepted");
    expect(acc.accepted_at).toBe("2026-03-03");
    await expect(declineEstimate(repos, a.id, "2026-03-04")).rejects.toBeInstanceOf(
      ValidationError,
    );

    const d = await est();
    await markEstimateSent(repos, d.id, "2026-03-02");
    const dec = await declineEstimate(repos, d.id, "2026-03-03");
    expect(dec.status).toBe("declined");
    expect(dec.declined_at).toBe("2026-03-03");
    await expect(acceptEstimate(repos, d.id, "2026-03-04")).rejects.toBeInstanceOf(ValidationError);
  });

  it("allows acceptance after the estimate expired and records it", async () => {
    const e = await est();
    await markEstimateSent(repos, e.id, "2026-03-02");
    expect((await reload(e.id, "2026-06-01")).display_status).toBe("expired");
    const acc = await acceptEstimate(repos, e.id, "2026-06-01");
    expect(acc.status).toBe("accepted");
    expect(acc.accepted_at).toBe("2026-06-01");
    expect((await reload(e.id, "2026-06-02")).display_status).toBe("accepted");
  });
});

describe("convertEstimateToInvoice (AC5, AC6)", () => {
  async function sentEstimate() {
    const e = await est({
      lines: [item(12345, { quantity_milli: 2500 }), item(999, { taxable: false })],
      tax_rate_bp: 825,
      discount_kind: "percent",
      discount_value: 1000,
      notes: "Estimate notes",
      terms_text: "Net 14",
      hourly_rate_cents: 8000,
      custom_fields: [{ label: "PO", value: "42", print_on_invoice: false }],
    });
    return markEstimateSent(repos, e.id, "2026-03-02");
  }

  it("creates a matching invoice draft, links it and flips sent to accepted", async () => {
    const e = await sentEstimate();
    const r = await convertEstimateToInvoice(repos, e.id, "2026-03-10");
    const inv = r.invoice;
    expect(inv.status).toBe("draft");
    expect(inv.issue_date).toBeNull();
    expect(inv.due_date).toBeNull();
    expect(inv.customer_id).toBe(cust.id);
    expect(
      inv.lines.map((l) => [
        l.kind,
        l.description,
        l.quantity_milli,
        l.unit_price_cents,
        l.amount_cents,
        l.taxable,
      ]),
    ).toEqual(
      e.lines.map((l) => [
        l.kind,
        l.description,
        l.quantity_milli,
        l.unit_price_cents,
        l.amount_cents,
        l.taxable,
      ]),
    );
    expect(inv.custom_fields.map((f) => [f.label, f.value, f.print_on_invoice])).toEqual([
      ["PO", "42", false],
    ]);
    expect([inv.subtotal_cents, inv.discount_cents, inv.tax_cents, inv.total_cents]).toEqual([
      e.subtotal_cents,
      e.discount_cents,
      e.tax_cents,
      e.total_cents,
    ]);
    expect(inv.tax_rate_bp).toBe(825);
    expect(inv.discount_kind).toBe("percent");
    expect(inv.hourly_rate_cents).toBe(8000);
    expect(inv.notes).toBe("Estimate notes");
    expect(inv.terms_text).toBe("Net 14");
    expect(r.estimate.converted_invoice_id).toBe(inv.id);
    expect(r.estimate.status).toBe("accepted");
    expect(r.estimate.accepted_at).toBe("2026-03-10");
  });

  it("gives an estimate without terms the invoice's default terms line", async () => {
    const e = await est();
    expect(e.terms_text).toBeNull();
    await markEstimateSent(repos, e.id, "2026-03-02");
    const r = await convertEstimateToInvoice(repos, e.id, "2026-03-10");
    const plain = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [item(100)],
    });
    expect(plain.terms_text).not.toBeNull();
    expect(r.invoice.terms_text).toBe(plain.terms_text);
  });

  it("keeps the original accepted_at when already accepted, and converts when derived-expired", async () => {
    const e = await sentEstimate();
    await acceptEstimate(repos, e.id, "2026-03-05");
    const r = await convertEstimateToInvoice(repos, e.id, "2026-09-01");
    expect(r.estimate.accepted_at).toBe("2026-03-05");
    const e2 = await sentEstimate();
    expect((await reload(e2.id, "2026-09-01")).display_status).toBe("expired");
    const r2 = await convertEstimateToInvoice(repos, e2.id, "2026-09-01");
    expect(r2.estimate.status).toBe("accepted");
  });

  it("never creates a second invoice, and rejects draft and declined estimates", async () => {
    const e = await sentEstimate();
    await convertEstimateToInvoice(repos, e.id, "2026-03-10");
    await expect(convertEstimateToInvoice(repos, e.id, "2026-03-11")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await count("invoices")).toBe(1);

    const d = await est();
    await expect(convertEstimateToInvoice(repos, d.id, "2026-03-10")).rejects.toThrow(
      "send the estimate first",
    );
    const dec = await sentEstimate();
    await declineEstimate(repos, dec.id, "2026-03-04");
    await expect(convertEstimateToInvoice(repos, dec.id, "2026-03-10")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await count("invoices")).toBe(1);
    await expect(convertEstimateToInvoice(repos, 9999, "2026-03-10")).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it("is atomic: an injected failure leaves the estimate unchanged and no invoice", async () => {
    const e = await sentEstimate();
    const failing = (r: Repositories): Repositories => ({
      ...r,
      estimates: {
        ...r.estimates,
        updateEstimate: async () => {
          throw new Error("boom");
        },
      },
      withTransaction: (work) => r.withTransaction((tx) => work(failing(tx))),
    });
    await expect(convertEstimateToInvoice(failing(repos), e.id, "2026-03-10")).rejects.toThrow(
      "boom",
    );
    expect(await count("invoices")).toBe(0);
    expect(await count("invoice_lines")).toBe(0);
    const after = await reload(e.id);
    expect(after.status).toBe("sent");
    expect(after.converted_invoice_id).toBeNull();
    expect(after.accepted_at).toBeNull();
  });

  it("keeps the estimate when its converted invoice draft is deleted, and allows converting again", async () => {
    const e = await sentEstimate();
    const r = await convertEstimateToInvoice(repos, e.id, "2026-03-10");
    await deleteDraft(repos, r.invoice.id);
    const after = await reload(e.id);
    expect(after.converted_invoice_id).toBeNull();
    expect(after.status).toBe("accepted");
    const again = await convertEstimateToInvoice(repos, e.id, "2026-03-12");
    expect(again.estimate.converted_invoice_id).toBe(again.invoice.id);
    expect((await getInvoiceDetail(repos, again.invoice.id))!.status).toBe("draft");
  });
});

describe("buildEstimateRenderSpec (AC8)", () => {
  it("maps like an invoice spec with Estimate title and valid-until in the due slot", async () => {
    await t.db.execute("UPDATE businesses SET address = ? WHERE id = ?", [
      "1 Main St\n\nSpringfield",
      biz.id,
    ]);
    await saveCustomFields(repos, { business_id: biz.id }, [
      { label: "BizHidden", value: "x", print_on_invoice: false },
      { label: "BizShown", value: "y" },
    ]);
    const e = await est({
      discount_kind: "percent",
      discount_value: 1000,
      custom_fields: [
        { label: "EstShown", value: "1" },
        { label: "EstHidden", value: "2", print_on_invoice: false },
      ],
    });
    const spec = await buildEstimateRenderSpec(repos, e.id);
    expect(spec.title).toBe("Estimate");
    expect(spec.number).toBe(e.number);
    expect(spec.issueDate).toBe("2026-03-01");
    expect(spec.dueDate).toBe(e.valid_until);
    expect(spec.paidCents).toBe(0);
    expect(spec.balanceCents).toBe(e.total_cents);
    expect(spec.totalCents).toBe(e.total_cents);
    expect(spec.business.addressLines).toEqual(["1 Main St", "Springfield"]);
    expect(spec.customFields.map((f) => f.label)).toEqual(["BizShown", "EstShown"]);
    expect(spec.discountLabel).toBe("Discount (10%)");
    expect(spec.lines).toHaveLength(1);
    await expect(buildEstimateRenderSpec(repos, 9999)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("recordEstimateDocument", () => {
  it("lists documents newest first and rejects unknown estimates", async () => {
    const e = await est();
    for (const version of [1, 2]) {
      await recordEstimateDocument(repos, e.id, {
        kind: "pdf",
        archived_path: `v${version}.pdf`,
        sha256: `sha${version}`,
        version,
        spec_sha256: null,
      });
    }
    const docs = (await reload(e.id)).documents;
    expect(docs.map((d) => d.version)).toEqual([2, 1]);
    await expect(
      recordEstimateDocument(repos, 9999, {
        kind: "pdf",
        archived_path: "x",
        sha256: "x",
        version: 1,
        spec_sha256: null,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("listEstimates (AC9)", () => {
  it("filters by customer, display status, year and escaped text; drafts sort first", async () => {
    const other = await createCustomer(repos, { business_id: biz.id, name: "Initech_100%" });
    const sentOld = await est({ issue_date: "2025-12-01" });
    await markEstimateSent(repos, sentOld.id, "2025-12-02");
    const sentNew = await est({ issue_date: "2026-03-05", customer_id: other.id });
    await markEstimateSent(repos, sentNew.id, "2026-03-06");
    const accepted = await est({ issue_date: "2026-03-05" });
    await markEstimateSent(repos, accepted.id, "2026-03-06");
    await acceptEstimate(repos, accepted.id, "2026-03-07");
    const draftA = await est({ issue_date: "2030-01-01" });
    const draftB = await est({ issue_date: "2020-01-01" });

    const all = await listEstimates(repos, { business_id: biz.id }, "2026-03-10");
    expect(all.map((e) => e.id)).toEqual([
      draftB.id,
      draftA.id,
      accepted.id, // same issue_date as sentNew, higher id first
      sentNew.id,
      sentOld.id,
    ]);
    const ids = async (filter: Record<string, unknown>, today = "2026-03-10") =>
      (await listEstimates(repos, { business_id: biz.id, ...filter }, today)).map((e) => e.id);

    expect(await ids({ customer_id: other.id })).toEqual([sentNew.id]);
    expect(await ids({ statuses: ["expired"] })).toEqual([sentOld.id]);
    expect(await ids({ statuses: ["sent"] })).toEqual([sentNew.id]);
    expect(await ids({ statuses: ["expired", "draft"] })).toEqual([
      draftB.id,
      draftA.id,
      sentOld.id,
    ]);
    expect(await ids({ statuses: ["sent"] }, "2026-05-01")).toEqual([]);
    expect(await ids({ year: 2025 })).toEqual([sentOld.id]);
    expect(await ids({ year: null, text: "" })).toHaveLength(5);
    expect(await ids({ text: "Initech" })).toEqual([sentNew.id]);
    expect(await ids({ text: sentOld.number! })).toEqual([sentOld.id]);
    expect(await ids({ text: "%" })).toEqual([sentNew.id]); // literal % only in "Initech_100%"
    expect(await ids({ text: "_" })).toEqual([sentNew.id]);
    expect(await ids({ text: "Initech%Z" })).toEqual([]);
    const otherBiz = await createBusiness(repos, { name: "Other" });
    expect(await listEstimates(repos, { business_id: otherBiz.id }, "2026-03-10")).toEqual([]);
  });
});
