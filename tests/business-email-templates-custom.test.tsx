// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createBusiness, saveCustomFields, updateBusiness } from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/modules/business/invoice-files", () => ({ readLogoPng: vi.fn() }));

import { BusinessSettingsSection } from "../src/modules/business/BusinessSettingsSection";

// Business settings > Email: the editor passes the business's own custom fields to the template
// editor, so a field "PO Number" is offered as {po_number} and filled in the preview.

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

describe("business settings email templates with custom fields", () => {
  it("offers the business's PO Number as a {po_number} chip and fills its value in the preview", async () => {
    const biz = await createBusiness(t.repos, { name: "Orchard Works" });
    await saveCustomFields(t.repos, { business_id: biz.id }, [
      { label: "PO Number", value: "BIZ-5521" },
    ]);
    await updateBusiness(t.repos, biz.id, {
      invoice_email_subject: "Invoice for PO {po_number}",
      invoice_email_body: "Ref {po_number} from {business}.",
    });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={t.repos} />);
    const save = await screen.findByRole("button", { name: "Save business" });
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("tab", { name: "Email" }));
    await user.click(screen.getByRole("button", { name: "Edit invoice email" }));

    const dlg = within(await screen.findByRole("dialog"));
    expect(dlg.getByRole("button", { name: "Insert custom field {po_number}" }).textContent).toBe(
      "{po_number} (custom)",
    );
    // known custom key is not flagged as unknown
    expect(dlg.queryByText(/Unknown placeholder/)).toBeNull();
    const preview = within(dlg.getByRole("region", { name: "Invoice email preview" }));
    expect(preview.getByText("Invoice for PO BIZ-5521")).toBeTruthy();
    expect(preview.getByText(/^Ref BIZ-5521 from Orchard Works\.$/)).toBeTruthy();
    expect(preview.queryByText(/\{po_number\}/)).toBeNull();
  });

  it("offers no custom chip when the business has no custom field", async () => {
    const biz = await createBusiness(t.repos, { name: "Orchard Works" });
    await updateBusiness(t.repos, biz.id, { invoice_email_subject: "PO {po_number}" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={t.repos} />);
    const save = await screen.findByRole("button", { name: "Save business" });
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("tab", { name: "Email" }));
    await user.click(screen.getByRole("button", { name: "Edit invoice email" }));
    const dlg = within(await screen.findByRole("dialog"));
    expect(dlg.queryByRole("button", { name: /Insert custom field/ })).toBeNull();
    expect(dlg.getByText(/Unknown placeholder:.*po_number/)).toBeTruthy();
  });
});
