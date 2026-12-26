import { afterEach, describe, expect, it } from "vitest";
import {
  EMAIL_PLACEHOLDERS,
  customFieldKey,
  customPlaceholderValues,
  fillTemplate,
} from "../../src/core";
import {
  createBusiness,
  createCustomer,
  saveCustomFields,
  updateBusiness,
} from "../../src/core/business/businesses";
import {
  buildCustomerReminderEmail,
  buildEstimateEmail,
  buildInvoiceEmail,
  buildReminderEmail,
} from "../../src/core/business/collections";
import { createEstimate } from "../../src/core/business/estimates";
import { createDraft, issueInvoice } from "../../src/core/business/invoices";
import { unknownPlaceholders } from "../../src/modules/business/pages/settings/business-editor-state";
import { openTestDb, type TestDb } from "../support/test-db";

describe("customFieldKey", () => {
  it("slugs a label to lowercase letters, digits and _", () => {
    expect(customFieldKey("PO Number")).toBe("po_number");
    expect(customFieldKey("  Ref.  #2 -- (main) ")).toBe("ref_2_main");
    expect(customFieldKey("Café Code")).toBe("cafe_code");
    expect(customFieldKey("2030 Rate")).toBe("rate");
  });

  it("caps the key at 32 characters with no trailing _", () => {
    const key = customFieldKey(`${"a".repeat(31)} b`)!;
    expect(key).toBe("a".repeat(31));
    expect(customFieldKey("x".repeat(50))!.length).toBe(32);
  });

  it("gives null for an empty slug or a built-in name (the built-in wins)", () => {
    expect(customFieldKey("")).toBeNull();
    expect(customFieldKey("!!!")).toBeNull();
    expect(customFieldKey("customer")).toBeNull();
    expect(customFieldKey("Due Date")).toBeNull();
    for (const p of EMAIL_PLACEHOLDERS) expect(customFieldKey(p)).toBeNull();
    expect(EMAIL_PLACEHOLDERS).toHaveLength(7);
  });
});

describe("customPlaceholderValues and fillTemplate", () => {
  const business = [{ label: "PO Number", value: "A" }];
  const customer = [{ label: "PO number", value: "B" }];
  const invoice = [{ label: "po-number", value: "C" }];

  it("invoice beats customer beats business", () => {
    expect(
      fillTemplate("PO {po_number}", {}, customPlaceholderValues({ business, customer, invoice })),
    ).toBe("PO C");
    expect(
      fillTemplate("PO {po_number}", {}, customPlaceholderValues({ business, customer })),
    ).toBe("PO B");
    expect(fillTemplate("PO {po_number}", {}, customPlaceholderValues({ business }))).toBe("PO A");
  });

  it("the first field of a key in one level is used", () => {
    expect(
      customPlaceholderValues({
        business: [
          { label: "Code", value: "first" },
          { label: "code", value: "second" },
        ],
      }),
    ).toEqual({ code: "first" });
  });

  it("fills in one pass: a value holding a placeholder is not filled again", () => {
    const custom = { ref_1: "{customer}", note: "{ref_1}" };
    expect(fillTemplate("{customer} {ref_1} {note}", { customer: "Northwind" }, custom)).toBe(
      "Northwind {customer} {ref_1}",
    );
  });

  it("a built-in beats a custom value of the same name and unknown keys stay literal", () => {
    expect(fillTemplate("{customer}", { customer: "Northwind" }, { customer: "X" })).toBe(
      "Northwind",
    );
    expect(fillTemplate("{nope} {Ref} {_x}", {}, { ref: "r" })).toBe("{nope} {Ref} {_x}");
    expect(fillTemplate("{customer}", {})).toBe("{customer}");
  });

  it("the settings warning knows custom keys", () => {
    expect(unknownPlaceholders("{po_number} {nope}", ["po_number"])).toEqual(["{nope}"]);
    expect(unknownPlaceholders("{po_number}")).toEqual(["{po_number}"]);
  });
});

describe("custom placeholders in the drafted emails", () => {
  let t: TestDb;
  afterEach(() => t?.close?.());

  async function setup() {
    t = openTestDb();
    const r = t.repos;
    const biz = await createBusiness(r, { name: "Fabrikam Studio" });
    await updateBusiness(r, biz.id, {
      invoice_email_subject: "Invoice {number} PO {po_number}",
      invoice_email_body: "Hi {customer}, ref {client_ref}, site {site}.",
      reminder_email_subject: "Reminder PO {po_number}",
      reminder_email_body: "Due: PO {po_number}",
      estimate_email_subject: "Estimate PO {po_number}",
      estimate_email_body: "Site {site}",
    });
    const cust = await createCustomer(r, { business_id: biz.id, name: "Northwind Traders" });
    await saveCustomFields(r, { business_id: biz.id }, [
      { label: "PO Number", value: "BIZ-1" },
      { label: "Site", value: "Main hall" },
    ]);
    await saveCustomFields(r, { customer_id: cust.id }, [
      { label: "PO Number", value: "CUST-2" },
      { label: "Client Ref", value: "NW-77" },
    ]);
    const d = await createDraft(r, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Widget", quantity_milli: 1000, unit_price_cents: 5000 },
      ],
      custom_fields: [{ label: "PO Number", value: "INV-3" }],
    });
    const inv = await issueInvoice(r, d.id, { issueDate: "2030-01-02" });
    const plain = await createDraft(r, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [
        { kind: "item", description: "Widget", quantity_milli: 1000, unit_price_cents: 5000 },
      ],
    });
    const plainInv = await issueInvoice(r, plain.id, { issueDate: "2030-01-02" });
    const est = await createEstimate(r, {
      business_id: biz.id,
      customer_id: cust.id,
      issue_date: "2030-01-03",
      lines: [{ kind: "item", description: "Plan", quantity_milli: 1000, unit_price_cents: 9000 }],
      custom_fields: [{ label: "Site", value: "Annex" }],
    });
    return { r, cust, inv, plainInv, est };
  }

  it("invoice and reminder emails fill invoice > customer > business", async () => {
    const { r, inv, plainInv } = await setup();
    const mail = await buildInvoiceEmail(r, inv.id, "2030-01-05");
    expect(mail.subject).toBe(`Invoice ${inv.number} PO INV-3`);
    expect(mail.body).toBe("Hi Northwind Traders, ref NW-77, site Main hall.");
    expect(mail.mailto).toContain("INV-3");
    const plain = await buildInvoiceEmail(r, plainInv.id, "2030-01-05");
    expect(plain.subject).toBe(`Invoice ${plainInv.number} PO CUST-2`);
    expect((await buildReminderEmail(r, inv.id, "2030-03-01")).subject).toBe("Reminder PO INV-3");
  });

  it("a customer reminder uses customer and business fields", async () => {
    const { r, cust } = await setup();
    const mail = await buildCustomerReminderEmail(r, cust.id, "2030-06-01");
    expect(mail.subject).toBe("Reminder PO CUST-2");
    expect(mail.body.startsWith("Due: PO CUST-2")).toBe(true);
  });

  it("an estimate email uses the estimate's own fields in the invoice slot", async () => {
    const { r, est } = await setup();
    const mail = await buildEstimateEmail(r, est.id, "2030-01-05");
    expect(mail.subject).toBe("Estimate PO CUST-2");
    expect(mail.body).toBe("Site Annex");
  });
});
