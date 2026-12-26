// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  createBusiness,
  createCustomer,
  createDraft,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoiceDetail } from "../src/modules/business/pages/InvoiceDetail";
import { InvoiceEditor } from "../src/modules/business/pages/InvoiceEditor";

vi.mock("../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

let t: TestDb;
let repos: Repositories;
let biz: Business;
let customer: Customer;

function line(description: string, qtyMilli: number, date: string) {
  return {
    kind: "item" as const,
    description,
    quantity_milli: qtyMilli,
    unit_price_cents: 1000,
    taxable: false,
    service_date: date,
  };
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Orchard Works", payment_terms_days: 30 });
  customer = await createCustomer(repos, { business_id: biz.id, name: "Birch Ltd" });
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("InvoiceDetail blank days and total quantity", () => {
  it("renders the four unentered days of a 7-day period in order, plus the summed quantity", async () => {
    const inv = await createDraft(repos, {
      business_id: biz.id,
      customer_id: customer.id,
      period_start: "2030-03-04",
      period_end: "2030-03-10",
      lines: [
        line("Mon work", 1500, "2030-03-04"),
        line("Wed work", 2000, "2030-03-06"),
        line("Fri work", 500, "2030-03-08"),
      ],
    });
    render(
      <InvoiceDetail
        repos={repos}
        invoiceId={inv.id}
        onBack={vi.fn()}
        onEditDraft={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    await screen.findByRole("region", { name: "Invoice detail" });
    const blanks = await screen.findAllByTestId("blank-day-row");
    expect(blanks.map((r) => r.textContent)).toEqual([
      "2030-03-05",
      "2030-03-07",
      "2030-03-09",
      "2030-03-10",
    ]);
    // blank rows sit between the dated rows, in date order
    const rows = Array.from(blanks[0].closest("tbody")!.querySelectorAll("tr")).map(
      (r) => r.cells[0].textContent,
    );
    expect(rows).toEqual([
      "2030-03-04",
      "2030-03-05",
      "2030-03-06",
      "2030-03-07",
      "2030-03-08",
      "2030-03-09",
      "2030-03-10",
    ]);
    // 1.5 + 2 + 0.5 hours; blank rows add nothing
    expect(screen.getByTestId("lines-total-qty").textContent).toBe("4");
    expect(screen.getByTestId("lines-total-amount").textContent).toContain("40.00");
  });

  it("shows no blank rows when the invoice has no period", async () => {
    const inv = await createDraft(repos, {
      business_id: biz.id,
      customer_id: customer.id,
      lines: [line("Solo", 1000, "2030-03-04")],
    });
    render(
      <InvoiceDetail
        repos={repos}
        invoiceId={inv.id}
        onBack={vi.fn()}
        onEditDraft={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    await screen.findByRole("region", { name: "Invoice detail" });
    await screen.findByTestId("lines-total-qty");
    expect(screen.queryAllByTestId("blank-day-row")).toHaveLength(0);
  });
});

describe("InvoiceEditor total quantity", () => {
  it("sums the line quantities and follows an edited quantity", async () => {
    const inv = await createDraft(repos, {
      business_id: biz.id,
      customer_id: customer.id,
      lines: [line("A", 1500, "2030-03-04"), line("B", 2000, "2030-03-05")],
    });
    render(
      <InvoiceEditor
        repos={repos}
        businessId={biz.id}
        invoiceId={inv.id}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const total = await screen.findByTestId("editor-total-qty");
    expect(total.textContent).toContain("3.5");
    const qty = screen.getByLabelText("Line 2 quantity");
    fireEvent.change(qty, { target: { value: "4" } });
    expect(screen.getByTestId("editor-total-qty").textContent).toContain("5.5");
  });
});
