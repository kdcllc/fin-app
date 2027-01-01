// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  acceptEstimate,
  addDaysIso,
  createBusiness,
  createCustomer,
  archiveCustomer,
  createEstimate,
  getEstimateDetail,
  listEstimates,
  listInvoices,
  markEstimateSent,
  type Business,
  type Customer,
  type EstimateDetail,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { EstimatesPage } from "../src/modules/business/pages/EstimatesPage";

const bridge = vi.hoisted(() => ({
  archiveEstimateDocuments: vi.fn(),
}));
const opener = vi.hoisted(() => ({
  openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
  revealItemInDir: vi.fn<(path: string) => Promise<void>>(async () => {}),
}));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-opener", () => opener);

const TODAY = "2026-12-11";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let onOpenPage: Mock<NonNullable<ComponentProps<typeof EstimatesPage>["onOpenPage"]>>;

function renderPage(pageRepos: Repositories = repos) {
  return render(<EstimatesPage repos={pageRepos} onOpenPage={onOpenPage} />);
}

function item(description: string, cents: number, qtyMilli = 1000) {
  return {
    kind: "item" as const,
    description,
    quantity_milli: qtyMilli,
    unit_price_cents: cents,
    taxable: true,
  };
}

async function makeEstimate(
  opts: { validUntil?: string; status?: "draft" | "sent" | "accepted" } = {},
): Promise<EstimateDetail> {
  let est = await createEstimate(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    issue_date: "2026-12-01",
    valid_until: opts.validUntil,
    lines: [item("Design work", 50000)],
    custom_fields: [{ label: "PO", value: "42", print_on_invoice: true }],
  });
  if (opts.status === "sent" || opts.status === "accepted") {
    est = await markEstimateSent(repos, est.id, "2026-12-02");
  }
  if (opts.status === "accepted") est = await acceptEstimate(repos, est.id, "2026-12-03");
  return est;
}

async function openDetail(est: EstimateDetail) {
  const user = userEvent.setup();
  renderPage();
  const table = await screen.findByRole("table", { name: "Estimates" });
  await user.click(await within(table).findByText(est.number ?? ""));
  await screen.findByRole("region", { name: "Estimate detail" });
  return user;
}

const archived = (kind: "pdf" | "xlsx", dedup = false) => ({
  kind,
  archivedPath: `/book/invoices/Alpha Co/estimates/2026/est.${kind}`,
  sha256: "a".repeat(64),
  version: 1,
  deduplicated: dedup,
  specSha256: "s".repeat(64),
});

beforeEach(async () => {
  bridge.archiveEstimateDocuments.mockReset();
  opener.openUrl.mockReset();
  opener.openUrl.mockResolvedValue(undefined);
  opener.revealItemInDir.mockReset();
  opener.revealItemInDir.mockResolvedValue(undefined);
  onOpenPage = vi.fn();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 11, 12, 0, 0));
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("EstimatesPage editor", () => {
  it("editor: creates an estimate with integer-cent lines and the exact core total", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New estimate" }));
    await screen.findByRole("form", { name: "Estimate editor" });
    await user.selectOptions(await screen.findByLabelText(/^Customer/), String(alpha.id));
    await user.click(screen.getByRole("button", { name: "Add line" }));
    await user.type(screen.getByLabelText("Line 1 description"), "Survey");
    await user.clear(screen.getByLabelText("Line 1 quantity"));
    await user.type(screen.getByLabelText("Line 1 quantity"), "7.5");
    await user.type(screen.getByLabelText("Line 1 unit price"), "12.34");
    await user.click(screen.getByRole("button", { name: "Add line" }));
    await user.type(screen.getByLabelText("Line 2 description"), "Report");
    await user.type(screen.getByLabelText("Line 2 unit price"), "10.00");
    await user.click(screen.getByRole("button", { name: "Save estimate" }));

    expect(await screen.findByRole("region", { name: "Estimate detail" })).toBeTruthy();
    const all = await listEstimates(repos, { business_id: biz.id }, TODAY);
    expect(all).toHaveLength(1);
    const detail = (await getEstimateDetail(repos, all[0].id, TODAY))!;
    expect(detail.lines.map((l) => [l.quantity_milli, l.unit_price_cents, l.amount_cents])).toEqual(
      [
        [7500, 1234, 9255],
        [1000, 1000, 1000],
      ],
    );
    expect(detail.total_cents).toBe(10255);
    expect(detail.issue_date).toBe(TODAY);
    expect(detail.valid_until).toBe(addDaysIso(TODAY, biz.estimate_valid_days));
    expect(within(await screen.findByTestId("detail-total")).getByText(/102\.55/)).toBeTruthy();
  });

  it("editor: no customer or no lines shows an alert and persists nothing", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New estimate" }));
    await screen.findByRole("form", { name: "Estimate editor" });
    await user.click(screen.getByRole("button", { name: "Save estimate" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Choose a customer/);
    expect(alert.textContent).toMatch(/at least one line/);

    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
    await user.click(screen.getByRole("button", { name: "Save estimate" }));
    expect((await screen.findByRole("alert")).textContent).not.toMatch(/Choose a customer/);
    expect(await listEstimates(repos, { business_id: biz.id }, TODAY)).toHaveLength(0);
  });
});

describe("EstimatesPage expired status", () => {
  it("expired: shows Expired only when today is strictly after valid_until", async () => {
    const past = await makeEstimate({ validUntil: "2026-12-10", status: "sent" });
    const edge = await makeEstimate({ validUntil: TODAY, status: "sent" });
    renderPage();
    const table = await screen.findByRole("table", { name: "Estimates" });
    const pastRow = (await within(table).findByText(past.number ?? "")).closest("tr")!;
    const edgeRow = (await within(table).findByText(edge.number ?? "")).closest("tr")!;
    expect(within(pastRow).getByText("Expired")).toBeTruthy();
    expect(within(edgeRow).queryByText("Expired")).toBeNull();
    expect(within(edgeRow).getByText("Sent")).toBeTruthy();
  });
});

describe("EstimatesPage convert", () => {
  it("convert: creates exactly one invoice draft, then disables Convert", async () => {
    const est = await makeEstimate({ status: "accepted" });
    const user = await openDetail(est);
    await user.click(screen.getByRole("button", { name: "Convert to invoice" }));
    expect(await screen.findByText("Converted to invoice.")).toBeTruthy();
    expect(screen.queryByText(/invoice #/)).toBeNull();
    const invoices = await listInvoices(repos, { business_id: biz.id });
    expect(invoices).toHaveLength(1);
    expect(invoices[0].status).toBe("draft");
    const after = (await getEstimateDetail(repos, est.id, TODAY))!;
    expect(after.converted_invoice_id).toBe(invoices[0].id);
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Convert to invoice" }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    await user.click(screen.getByRole("button", { name: "Convert to invoice" }));
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Open invoice" }));
    expect(onOpenPage).toHaveBeenCalledWith("invoices", { invoiceId: invoices[0].id });
  });
});

describe("EstimatesPage send", () => {
  it("send: opens the mailto URL first, then marks the estimate sent", async () => {
    const est = await makeEstimate();
    const user = await openDetail(est);
    let statusAtOpen: string | null = null;
    opener.openUrl.mockImplementation(async () => {
      statusAtOpen = (await getEstimateDetail(repos, est.id, TODAY))!.status;
    });
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect(await screen.findByText(/Attach the generated PDF manually/)).toBeTruthy();
    expect(opener.openUrl).toHaveBeenCalledTimes(1);
    const url = decodeURIComponent(opener.openUrl.mock.calls[0][0] as string);
    expect(url.startsWith("mailto:")).toBe(true);
    expect(url).toContain(est.number ?? "never");
    expect(url).toContain("Alpha Co");
    expect(url).toContain("Acme Studio");
    expect(statusAtOpen).toBe("draft");
    expect((await getEstimateDetail(repos, est.id, TODAY))!.status).toBe("sent");
  });

  it("send: a rejecting openUrl leaves the estimate a draft and shows an error", async () => {
    const est = await makeEstimate();
    const user = await openDetail(est);
    opener.openUrl.mockRejectedValueOnce(new Error("no mail client"));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Couldn't open your email program. Check that a default email app is set, or copy the email and send it yourself.",
    );
    expect((await getEstimateDetail(repos, est.id, TODAY))!.status).toBe("draft");
    expect(screen.queryByText(/Attach the generated PDF manually/)).toBeNull();
  });

  it("send: re-send on a sent estimate only opens the email", async () => {
    const est = await makeEstimate({ status: "sent" });
    const user = await openDetail(est);
    await user.click(screen.getByRole("button", { name: "Re-send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await waitFor(() => expect(opener.openUrl).toHaveBeenCalledTimes(1));
    expect((await getEstimateDetail(repos, est.id, TODAY))!.status).toBe("sent");
  });
});

describe("EstimatesPage documents", () => {
  it("documents: records one document per result; a deduplicated repeat records none", async () => {
    const est = await makeEstimate({ status: "sent" });
    const user = await openDetail(est);
    bridge.archiveEstimateDocuments.mockResolvedValueOnce([archived("pdf"), archived("xlsx")]);
    await user.click(screen.getByRole("button", { name: "Generate documents" }));
    expect(await screen.findByText("Archived 2 documents.")).toBeTruthy();
    const call = bridge.archiveEstimateDocuments.mock.calls[0][0];
    expect(call.customerLabel).toBe("Alpha Co");
    expect(call.year).toBe(2026);
    expect(call.formats).toEqual(["pdf", "xlsx"]);
    expect(call.spec.title).toBe("Estimate");
    let docs = (await getEstimateDetail(repos, est.id, TODAY))!.documents;
    expect(docs).toHaveLength(2);

    bridge.archiveEstimateDocuments.mockResolvedValueOnce([
      archived("pdf", true),
      archived("xlsx", true),
    ]);
    await user.click(screen.getByRole("button", { name: "Generate documents" }));
    expect(await screen.findByText("Already archived.")).toBeTruthy();
    docs = (await getEstimateDetail(repos, est.id, TODAY))!.documents;
    expect(docs).toHaveLength(2);
    expect(bridge.archiveEstimateDocuments.mock.calls[1][0].existing).toHaveLength(2);
  });

  it("documents: a partial failure reports the recorded count and no success notice", async () => {
    const est = await makeEstimate({ status: "sent" });
    const user = await openDetail(est);
    bridge.archiveEstimateDocuments.mockResolvedValueOnce([
      archived("pdf"),
      { ...archived("xlsx"), sha256: null },
    ]);
    await user.click(screen.getByRole("button", { name: "Generate documents" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Recorded 1 of 2 documents/);
    expect(screen.queryByText(/^Archived/)).toBeNull();
  });
});

/** Repos whose estimate-row read (the reload) can be held or failed on demand. */
function gatedRepos() {
  const gate: { hold: boolean; fail: boolean; release: (() => void) | null } = {
    hold: false,
    fail: false,
    release: null,
  };
  const wrapped = {
    ...repos,
    estimates: {
      ...repos.estimates,
      getEstimateRow: async (id: number) => {
        if (gate.hold) {
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
          gate.hold = false;
        }
        if (gate.fail) throw new Error("reload failed");
        return repos.estimates.getEstimateRow(id);
      },
    },
  } as Repositories;
  return { gate, wrapped };
}

describe("EstimatesPage notices", () => {
  it("notice: appears only after the reload commits", async () => {
    const est = await makeEstimate({ status: "sent" });
    const { gate, wrapped } = gatedRepos();
    const user = userEvent.setup();
    renderPage(wrapped);
    const table = await screen.findByRole("table", { name: "Estimates" });
    await user.click(await within(table).findByText(est.number ?? ""));
    await screen.findByRole("region", { name: "Estimate detail" });

    gate.hold = true;
    await user.click(screen.getByRole("button", { name: "Mark accepted" }));
    await waitFor(() => expect(gate.release).not.toBeNull());
    expect(screen.queryByText("Estimate marked accepted.")).toBeNull();
    gate.release?.();
    expect(await screen.findByText("Estimate marked accepted.")).toBeTruthy();
  });

  it("notice: a failed reload clears the pending notice", async () => {
    const est = await makeEstimate({ status: "sent" });
    const { gate, wrapped } = gatedRepos();
    const user = userEvent.setup();
    renderPage(wrapped);
    const table = await screen.findByRole("table", { name: "Estimates" });
    await user.click(await within(table).findByText(est.number ?? ""));
    await screen.findByRole("region", { name: "Estimate detail" });

    gate.hold = true;
    gate.fail = true;
    await user.click(screen.getByRole("button", { name: "Mark declined" }));
    await waitFor(() => expect(gate.release).not.toBeNull());
    gate.release?.();
    expect((await screen.findByRole("alert")).textContent).toMatch(/reload failed/);
    expect(screen.queryByText("Estimate marked declined.")).toBeNull();
  });
});

describe("EstimatesPage review fixes", () => {
  it("detail and editor show a negative quantity as sign plus magnitude", async () => {
    const est = await createEstimate(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      issue_date: "2026-12-01",
      lines: [item("Credit", 1000, -250)],
    });
    const user = await openDetail(est);
    expect(screen.getByText("-0.25")).toBeTruthy();
    expect(screen.queryByText("-1.-25")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("form", { name: "Estimate editor" });
    expect((screen.getByLabelText("Line 1 quantity") as HTMLInputElement).value).toBe("-0.25");
  });

  it("editor keeps the draft's archived customer selectable with an (archived) suffix", async () => {
    const est = await makeEstimate();
    const other = await createCustomer(repos, { business_id: biz.id, name: "Gone Inc" });
    await archiveCustomer(repos, alpha.id, true);
    await archiveCustomer(repos, other.id, true);
    const user = await openDetail(est);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("form", { name: "Estimate editor" });
    const select = screen.getByLabelText(/^Customer/) as HTMLSelectElement;
    expect(select.value).toBe(String(alpha.id));
    expect(within(select).getByRole("option", { name: "Alpha Co (archived)" })).toBeTruthy();
    expect(within(select).queryByRole("option", { name: /Gone Inc/ })).toBeNull();
  });

  it("editor labels its custom fields group for estimates", async () => {
    const est = await makeEstimate();
    const user = await openDetail(est);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("form", { name: "Estimate editor" });
    expect(screen.getByRole("group", { name: "Custom fields (estimate)" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Custom fields (invoice)" })).toBeNull();
  });
});
