// @vitest-environment jsdom
// BIE-8: the invoice and estimate editors keep an archived customer as an option after the user
// switches to another customer and back, without a reload. Invented values only.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  archiveCustomer,
  createBusiness,
  createCustomer,
  createDraft,
  createEstimate,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoiceEditor } from "../src/modules/business/pages/InvoiceEditor";
import { EstimateEditor } from "../src/modules/business/pages/EstimateEditor";

vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/fin-app.db" }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

let t: TestDb;
let repos: Repositories;
let biz: Business;
let old: Customer;
let current: Customer;

beforeEach(async () => {
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Sample Studio", payment_terms_days: 30 });
  old = await createCustomer(repos, { business_id: biz.id, name: "Retired Client" });
  current = await createCustomer(repos, { business_id: biz.id, name: "Active Client" });
});

afterEach(() => {
  cleanup();
  t.close();
});

const lines = [
  { kind: "item" as const, description: "Work", quantity_milli: 1000, unit_price_cents: 5000 },
];

async function expectKeepsArchived() {
  const user = userEvent.setup();
  const select = (await screen.findByLabelText(/^Customer/)) as HTMLSelectElement;
  await screen.findByRole("option", { name: "Retired Client (archived)" });
  expect(select.value).toBe(String(old.id));
  await user.selectOptions(select, String(current.id));
  expect(select.value).toBe(String(current.id));
  // Switched away: the archived customer must still be offered so the user can go back.
  const back = screen.getByRole("option", { name: "Retired Client (archived)" });
  await user.selectOptions(select, back);
  expect(select.value).toBe(String(old.id));
}

describe("BIE-8 archived customer stays selectable", () => {
  it("invoice editor", async () => {
    const draft = await createDraft(repos, { business_id: biz.id, customer_id: old.id, lines });
    await archiveCustomer(repos, old.id, true);
    render(
      <InvoiceEditor
        repos={repos}
        businessId={biz.id}
        invoiceId={draft.id}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await expectKeepsArchived();
  });

  it("estimate editor", async () => {
    const est = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: old.id,
      issue_date: "2026-12-01",
      lines,
    });
    await archiveCustomer(repos, old.id, true);
    render(
      <EstimateEditor
        repos={repos}
        businessId={biz.id}
        estimateId={est.id}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await expectKeepsArchived();
  });

  it("a new draft does not offer archived customers", async () => {
    await archiveCustomer(repos, old.id, true);
    render(
      <InvoiceEditor
        repos={repos}
        businessId={biz.id}
        invoiceId={null}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await screen.findByRole("option", { name: "Active Client" });
    expect(screen.queryByRole("option", { name: /Retired Client/ })).toBeNull();
  });
});
