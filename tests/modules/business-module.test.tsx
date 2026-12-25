// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Briefcase,
  Clock,
  FileSignature,
  FileSpreadsheet,
  ReceiptText,
  HandCoins,
  PieChart,
  Receipt,
  Settings,
} from "lucide-react";
import {
  BUSINESS_PROMPT,
  BUSINESS_TOOL_PREFIX,
  createAgentToolCatalog,
  type DepositContext,
  type ReceivablesSummary,
  type Repositories,
} from "../../src/core";
import * as core from "../../src/core";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { billsModule } from "../../src/modules/bills";
import { receiptsModule } from "../../src/modules/receipts";
import { investmentsModule } from "../../src/modules/investments";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { businessModule } from "../../src/modules/business";
import { businessAssistant } from "../../src/modules/business/assistant";
import { ReceivablesCard } from "../../src/modules/business/ReceivablesCard";
import { BusinessSettingsCard } from "../../src/modules/business/BusinessSettingsCard";
import { ApplyToInvoicesAction } from "../../src/modules/business/ApplyToInvoicesAction";
import {
  BusinessReportsModulePage,
  BusinessSettingsModulePage,
  CustomersModulePage,
  DepositMatchingModulePage,
  EstimatesModulePage,
  InvoicesModulePage,
  ReceivablesModulePage,
  TimeLogModulePage,
} from "../../src/modules/business/pages";
import { validateModules } from "../../src/modules/registry";
import { PAGES } from "../../src/shell/pages";
import type { ModuleActionCall, ModulePageProps } from "../../src/modules/types";

const h = vi.hoisted(() => ({
  findDepositContexts: vi.fn(),
  receivablesSummary: vi.fn(),
  listBusinesses: vi.fn(),
  pageProps: {} as Record<string, Record<string, unknown>>,
  pageStub: (name: string) => ({
    [name]: (props: Record<string, unknown>) => {
      h.pageProps[name] = props;
      return null;
    },
  }),
}));

vi.mock("../../src/core", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/core")>();
  return {
    ...orig,
    findDepositContexts: h.findDepositContexts,
    receivablesSummary: h.receivablesSummary,
    listBusinesses: h.listBusinesses,
  };
});

vi.mock("../../src/modules/business/pages/LinkDepositDialog", () => ({
  LinkDepositDialog: (p: {
    businessId: number;
    deposit: { remaining_cents: number };
    onClose: () => void;
    onLinked: (n: number) => void;
  }) => (
    <div
      data-testid="link-dialog"
      data-business-id={p.businessId}
      data-remaining={p.deposit.remaining_cents}
    >
      <button onClick={() => p.onLinked(2)}>stub-link</button>
      <button onClick={p.onClose}>stub-close</button>
    </div>
  ),
}));

vi.mock("../../src/modules/business/BusinessActionCard", () => ({
  BusinessActionCard: (p: {
    prepared: { action: { kind: string } };
    streaming: boolean;
    today: string;
    onOpenPage?: (id: string, opts?: { invoiceId?: number }) => void;
    onReload: () => Promise<void>;
  }) => (
    <div data-testid="card" data-streaming={String(p.streaming)} data-today={p.today}>
      card-{p.prepared.action.kind}
      {p.onOpenPage && (
        <button onClick={() => p.onOpenPage?.("invoices", { invoiceId: 41 })}>card-open</button>
      )}
      <button onClick={() => void p.onReload()}>card-reload</button>
    </div>
  ),
}));

vi.mock("../../src/modules/business/pages/InvoicesPage", () => h.pageStub("InvoicesPage"));
vi.mock("../../src/modules/business/pages/EstimatesPage", () => h.pageStub("EstimatesPage"));
vi.mock("../../src/modules/business/pages/CustomersPage", () => h.pageStub("CustomersPage"));
vi.mock("../../src/modules/business/pages/TimeLogPage", () => h.pageStub("TimeLogPage"));
vi.mock("../../src/modules/business/pages/DepositMatchingPage", () =>
  h.pageStub("DepositMatchingPage"),
);
vi.mock("../../src/modules/business/pages/ReceivablesPage", () => h.pageStub("ReceivablesPage"));
vi.mock("../../src/modules/business/pages/BusinessReportsPage", () =>
  h.pageStub("BusinessReportsPage"),
);
vi.mock("../../src/modules/business/pages/BusinessSettingsPage", () =>
  h.pageStub("BusinessSettingsPage"),
);

const fakeRepos = { businesses: {}, invoicePayments: {}, invoices: {} } as unknown as Repositories;

beforeEach(() => {
  h.findDepositContexts.mockReset();
  h.receivablesSummary.mockReset();
  h.listBusinesses.mockReset();
  h.pageProps = {};
});
afterEach(cleanup);

describe("business module definition", () => {
  it("passes validateModules with core page ids and the full core tool-name list", () => {
    const corePageIds = PAGES.filter((p) => p.group !== "Business").map((p) => p.id);
    const toolNames = createAgentToolCatalog({ sqlToolEnabled: true, proposalsEnabled: true }).map(
      (t) => t.spec.name,
    );
    expect(toolNames.length).toBeGreaterThan(0);
    expect(() => validateModules(BUILT_IN_MODULES, corePageIds, toolNames)).not.toThrow();
    expect(BUILT_IN_MODULES).toEqual([
      businessModule,
      billsModule,
      receiptsModule,
      investmentsModule,
      dataBrokersModule,
    ]);
  });

  it("has today's id, nav group and the nine pages in order with labels and icons", () => {
    expect(businessModule.id).toBe("business");
    expect(businessModule.navGroup).toEqual({ label: "Business", after: "Books" });
    expect(businessModule.pages.map((p) => [p.id, p.label, p.icon])).toEqual([
      ["invoices", "Invoices", Receipt],
      ["estimates", "Estimates", FileSignature],
      ["customers", "Customers", Briefcase],
      ["time-log", "Time Log", Clock],
      ["deposit-matching", "Deposits & Matching", HandCoins],
      ["receivables", "Receivables", FileSpreadsheet],
      ["receipts", "Receipts", ReceiptText],
      ["business-reports", "Business Reports", PieChart],
      ["business-settings", "Business settings", Settings],
    ]);
    expect(businessModule.settingsSections?.[0]).toMatchObject({
      id: "settings-business",
      label: "Business",
    });
  });

  it("install probe: true with any business (archived included), false without a repository, rejection propagates", async () => {
    expect(businessModule.install?.name).toBe("Business");
    const withBusinesses = (n: number | Error) =>
      ({
        businesses: {
          listBusinesses: vi.fn((includeArchived: boolean) => {
            expect(includeArchived).toBe(true);
            return n instanceof Error
              ? Promise.reject(n)
              : Promise.resolve(Array.from({ length: n }));
          }),
        },
      }) as unknown as Repositories;
    expect(await businessModule.install?.hasData(withBusinesses(1))).toBe(true);
    expect(await businessModule.install?.hasData(withBusinesses(0))).toBe(false);
    expect(await businessModule.install?.hasData({} as Repositories)).toBe(false);
    await expect(
      businessModule.install?.hasData(withBusinesses(new Error("boom"))),
    ).rejects.toThrow("boom");
  });

  it("page wrappers are stable and pass focusInvoiceId and onBusinessesChanged", () => {
    const byId = (id: string) => businessModule.pages.find((p) => p.id === id)!.component;
    const onOpenPage = vi.fn();
    const onModuleChanged = vi.fn();
    const base: ModulePageProps = { repos: fakeRepos, onOpenPage, params: null, onModuleChanged };
    const Invoices = byId("invoices");
    expect(Invoices).toBe(InvoicesModulePage);
    expect(byId("estimates")).toBe(EstimatesModulePage);
    expect(byId("customers")).toBe(CustomersModulePage);
    expect(byId("time-log")).toBe(TimeLogModulePage);
    expect(byId("deposit-matching")).toBe(DepositMatchingModulePage);
    expect(byId("receivables")).toBe(ReceivablesModulePage);
    expect(byId("business-reports")).toBe(BusinessReportsModulePage);
    expect(byId("business-settings")).toBe(BusinessSettingsModulePage);

    const r = render(<Invoices {...base} params={{ invoiceId: 7 }} />);
    expect(h.pageProps.InvoicesPage.focusInvoiceId).toBe(7);
    r.rerender(<Invoices {...base} params={{ invoiceId: "7" }} />);
    expect(h.pageProps.InvoicesPage.focusInvoiceId).toBeNull();
    r.rerender(<Invoices {...base} />);
    expect(h.pageProps.InvoicesPage.focusInvoiceId).toBeNull();
    expect(h.pageProps.InvoicesPage.repos).toBe(fakeRepos);
    expect(h.pageProps.InvoicesPage.onOpenPage).toBe(onOpenPage);

    const Settings = byId("business-settings");
    const sr = render(<Settings {...base} />);
    expect(h.pageProps.BusinessSettingsPage.onBusinessesChanged).toBe(onModuleChanged);
    expect(h.pageProps.BusinessSettingsPage.focus).toBeNull();
    sr.rerender(<Settings {...base} params={{ businessId: 4, businessTab: "tax" }} />);
    expect(h.pageProps.BusinessSettingsPage.focus).toEqual({ businessId: 4, tab: "tax" });
    sr.rerender(<Settings {...base} params={{ businessId: "4", businessTab: "tax" }} />);
    expect(h.pageProps.BusinessSettingsPage.focus).toBeNull();
    for (const [id, name] of [
      ["estimates", "EstimatesPage"],
      ["customers", "CustomersPage"],
      ["time-log", "TimeLogPage"],
      ["deposit-matching", "DepositMatchingPage"],
      ["receivables", "ReceivablesPage"],
      ["business-reports", "BusinessReportsPage"],
    ]) {
      const C = byId(id);
      render(<C {...base} />);
      expect(h.pageProps[name].repos).toBe(fakeRepos);
    }
  });
});

describe("ReceivablesCard", () => {
  const summary = (over: Partial<ReceivablesSummary> = {}): ReceivablesSummary => ({
    open_count: 2,
    open_cents: 12345,
    overdue_count: 1,
    overdue_cents: 500,
    unmatched_deposit_count: 3,
    unmatched_deposit_cents: 0,
    unlinked_payment_count: 0,
    unlinked_payment_cents: 0,
    ...over,
  });

  it("renders the summary and opens Receivables", async () => {
    h.receivablesSummary.mockResolvedValue(summary());
    const onOpenPage = vi.fn();
    render(<ReceivablesCard repos={fakeRepos} onOpenPage={onOpenPage} />);
    expect(await screen.findByText("Accounts receivable")).toBeTruthy();
    expect(screen.getByText("1 overdue invoice")).toBeTruthy();
    expect(screen.getByText("2 open invoices")).toBeTruthy();
    expect(statValue("Overdue receivables")).toBe("$5.00");
    expect(statValue("Open receivables")).toBe("$123.45");
    expect(statValue("Unmatched deposits")).toBe("3");
    expect(screen.getByText("1 overdue invoice").className).toContain("ui-tone--negative");
    expect(screen.getByText("2 open invoices").className).toContain("ui-tone--neutral");
    await userEvent.setup().click(screen.getByRole("button", { name: "Open Receivables" }));
    expect(onOpenPage).toHaveBeenCalledWith("receivables");
  });

  const statValue = (label: string) =>
    screen.getByText(label).parentElement?.querySelector(".ui-stat-card__value")?.textContent;

  it("shows no overdue note when nothing is overdue, with a plural overdue count", async () => {
    h.receivablesSummary.mockResolvedValue(
      summary({ overdue_count: 0, overdue_cents: 0, open_count: 1 }),
    );
    const a = render(<ReceivablesCard repos={fakeRepos} />);
    await screen.findByText("1 open invoice");
    expect(a.container.textContent).not.toContain("overdue invoice");
    expect(statValue("Overdue receivables")).toBe("$0.00");
    a.unmount();
    h.receivablesSummary.mockResolvedValue(summary({ overdue_count: 4 }));
    render(<ReceivablesCard repos={fakeRepos} />);
    expect(await screen.findByText("4 overdue invoices")).toBeTruthy();
  });

  it("shows with no open invoices when a deposit is unmatched", async () => {
    h.receivablesSummary.mockResolvedValue(
      summary({
        open_count: 0,
        open_cents: 0,
        overdue_count: 0,
        overdue_cents: 0,
        unmatched_deposit_count: 4,
      }),
    );
    render(<ReceivablesCard repos={fakeRepos} />);
    await screen.findByText("Accounts receivable");
    expect(statValue("Unmatched deposits")).toBe("4");
    expect(screen.getByText("0 open invoices")).toBeTruthy();
  });

  it("has no button without onOpenPage", async () => {
    h.receivablesSummary.mockResolvedValue(summary());
    render(<ReceivablesCard repos={fakeRepos} />);
    await screen.findByText("Accounts receivable");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is hidden with nothing open, with a missing repository, and when the query fails", async () => {
    h.receivablesSummary.mockResolvedValue(summary({ open_count: 0, unmatched_deposit_count: 0 }));
    const a = render(<ReceivablesCard repos={fakeRepos} />);
    await waitFor(() => expect(h.receivablesSummary).toHaveBeenCalled());
    expect(a.container.textContent).toBe("");
    a.unmount();

    h.receivablesSummary.mockClear();
    const b = render(<ReceivablesCard repos={{} as Repositories} />);
    render(<ReceivablesCard repos={undefined} />);
    expect(h.receivablesSummary).not.toHaveBeenCalled();
    expect(b.container.textContent).toBe("");
    b.unmount();

    h.receivablesSummary.mockRejectedValue(new Error("x"));
    const c = render(<ReceivablesCard repos={fakeRepos} />);
    await waitFor(() => expect(h.receivablesSummary).toHaveBeenCalled());
    expect(c.container.textContent).toBe("");
  });

  it("ignores a result that arrives after repos changed", async () => {
    let resolveFirst: (s: ReceivablesSummary) => void = () => {};
    h.receivablesSummary
      .mockReturnValueOnce(new Promise((r) => (resolveFirst = r)))
      .mockResolvedValueOnce(summary({ open_count: 9 }));
    const r = render(<ReceivablesCard repos={fakeRepos} />);
    const other = { ...fakeRepos } as Repositories;
    r.rerender(<ReceivablesCard repos={other} />);
    await screen.findByText("9 open invoices");
    await act(async () => resolveFirst(summary({ open_count: 1 })));
    expect(screen.queryByText("1 open invoice")).toBeNull();
    expect(screen.getByText("9 open invoices")).toBeTruthy();
  });
});

describe("BusinessSettingsCard", () => {
  it("shows the set-up copy and primary button with no business", async () => {
    h.listBusinesses.mockResolvedValue([]);
    const onOpenPage = vi.fn();
    render(<BusinessSettingsCard repos={fakeRepos} onOpenPage={onOpenPage} />);
    expect(await screen.findByText("Invoicing is off until you add a business.")).toBeTruthy();
    const setUp = screen.getByRole("button", { name: "Set up your business" });
    expect(setUp.className).toContain("ui-button--primary");
    await userEvent.setup().click(setUp);
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
  });

  it("shows the moved copy and secondary button with a business", async () => {
    h.listBusinesses.mockResolvedValue([{ id: 1 }]);
    render(<BusinessSettingsCard repos={fakeRepos} onOpenPage={vi.fn()} />);
    await waitFor(() => expect(h.listBusinesses).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Open Business settings" }).className).toContain(
      "ui-button--secondary",
    );
    expect(
      screen.getByText(
        "Business profile, invoice numbering and templates moved to Business settings.",
      ),
    ).toBeTruthy();
  });

  it("points to unarchiving with a primary button when only archived businesses exist", async () => {
    h.listBusinesses.mockResolvedValue([{ id: 1, archived: true }]);
    const onOpenPage = vi.fn();
    render(<BusinessSettingsCard repos={fakeRepos} onOpenPage={onOpenPage} />);
    expect(
      await screen.findByText(
        "Invoicing is off because your business is archived. Unarchive it in Business settings, or add a new one.",
      ),
    ).toBeTruthy();
    expect(h.listBusinesses).toHaveBeenCalledWith(fakeRepos, { includeArchived: true });
    const open = screen.getByRole("button", { name: "Open Business settings" });
    expect(open.className).toContain("ui-button--primary");
    await userEvent.setup().click(open);
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
  });

  it("uses the plural copy with several archived businesses", async () => {
    h.listBusinesses.mockResolvedValue([
      { id: 1, archived: true },
      { id: 2, archived: true },
    ]);
    render(<BusinessSettingsCard repos={fakeRepos} onOpenPage={vi.fn()} />);
    expect(
      await screen.findByText(
        "Invoicing is off because your businesses are archived. Unarchive one in Business settings, or add a new one.",
      ),
    ).toBeTruthy();
  });

  it("keeps the moved copy when an active business sits beside an archived one", async () => {
    h.listBusinesses.mockResolvedValue([
      { id: 1, archived: false },
      { id: 2, archived: true },
    ]);
    render(<BusinessSettingsCard repos={fakeRepos} onOpenPage={vi.fn()} />);
    expect(
      await screen.findByText(
        "Business profile, invoice numbering and templates moved to Business settings.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open Business settings" }).className).toContain(
      "ui-button--secondary",
    );
  });

  it("has no button without onOpenPage and keeps the neutral text when the count fails", async () => {
    h.listBusinesses.mockRejectedValue(new Error("x"));
    render(<BusinessSettingsCard repos={fakeRepos} />);
    await waitFor(() => expect(h.listBusinesses).toHaveBeenCalled());
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      screen.getByText(
        "Business profile, invoice numbering and templates moved to Business settings.",
      ),
    ).toBeTruthy();
  });
});

describe("business register actions", () => {
  it("registers Apply to invoices and the Business assignment action", () => {
    expect(businessModule.registerActions?.map((a) => a.id)).toEqual([
      "apply-to-invoices",
      "assign-business",
    ]);
  });
});

describe("ApplyToInvoicesAction", () => {
  const ctx = (id: number, name: string, remaining: number): DepositContext =>
    ({
      business_id: id,
      business_name: name,
      deposit: { remaining_cents: remaining },
    }) as unknown as DepositContext;

  function setup(over: Partial<React.ComponentProps<typeof ApplyToInvoicesAction>> = {}) {
    const props = {
      repos: fakeRepos,
      transactionId: 5 as number | null,
      refreshKey: 0,
      onStart: vi.fn(),
      onDialogOpenChange: vi.fn(),
      onDone: vi.fn(),
      ...over,
    };
    const parentKey = vi.fn();
    if (h.listBusinesses.getMockImplementation() === undefined) {
      h.listBusinesses.mockResolvedValue([{ id: 1 }]);
    }
    const view = render(
      <div onKeyDown={parentKey}>
        <ApplyToInvoicesAction {...props} />
      </div>,
    );
    return { props, parentKey, view };
  }
  const button = () =>
    screen.getByRole("button", { name: "Apply to invoices" }) as HTMLButtonElement;

  it("has the three titles and disabled rules", async () => {
    h.findDepositContexts.mockResolvedValue([]);
    const a = setup({ transactionId: null });
    await screen.findByRole("button", { name: "Apply to invoices" });
    expect(button().disabled).toBe(true);
    expect(button().title).toBe("Select a deposit into a business deposit account");
    a.view.unmount();

    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 0)]);
    setup();
    await waitFor(() => expect(button().title).toBe("This deposit is fully applied to invoices"));
    expect(button().disabled).toBe(true);
    cleanup();

    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 100)]);
    setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    expect(button().title).toBe("Apply this deposit to business invoices");
  });

  it("leaves the button disabled when the lookup fails", async () => {
    h.findDepositContexts.mockRejectedValue(new Error("x"));
    setup();
    await waitFor(() => expect(h.findDepositContexts).toHaveBeenCalled());
    await screen.findByRole("button", { name: "Apply to invoices" });
    expect(button().disabled).toBe(true);
  });

  it("shows nothing until the business lookup answered, then only when a business exists", async () => {
    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 100)]);
    let answer: (list: unknown[]) => void = () => {};
    h.listBusinesses.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const { props, view } = setup();
    await waitFor(() => expect(h.listBusinesses).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Apply to invoices" })).toBeNull();
    await act(async () => answer([]));
    expect(screen.queryByRole("button", { name: "Apply to invoices" })).toBeNull();
    // The first business appears while the register is open (it reloads: refreshKey changes).
    h.listBusinesses.mockResolvedValue([{ id: 2, archived: true }]);
    view.rerender(
      <div>
        <ApplyToInvoicesAction {...props} refreshKey={1} />
      </div>,
    );
    await screen.findByRole("button", { name: "Apply to invoices" });
    await waitFor(() => expect(button().disabled).toBe(false));
  });

  it("keeps the button disabled with its reason when the business lookup fails", async () => {
    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 100)]);
    h.listBusinesses.mockRejectedValue(new Error("x"));
    setup();
    await screen.findByRole("button", { name: "Apply to invoices" });
    expect(button().disabled).toBe(true);
    expect(button().title).toBe("The businesses could not be loaded");
  });

  it("never uses a result for an earlier selection", async () => {
    let resolveFirst: (c: DepositContext[]) => void = () => {};
    h.findDepositContexts
      .mockReturnValueOnce(new Promise((r) => (resolveFirst = r)))
      .mockResolvedValueOnce([]);
    const { props, view } = setup();
    view.rerender(
      <div>
        <ApplyToInvoicesAction {...props} transactionId={6} />
      </div>,
    );
    await waitFor(() => expect(h.findDepositContexts).toHaveBeenCalledTimes(2));
    await act(async () => resolveFirst([ctx(1, "A", 100)]));
    await screen.findByRole("button", { name: "Apply to invoices" });
    expect(button().disabled).toBe(true);
  });

  it("repeats the lookup when refreshKey changes", async () => {
    h.findDepositContexts.mockResolvedValue([]);
    const { props, view } = setup();
    await waitFor(() => expect(h.findDepositContexts).toHaveBeenCalledTimes(1));
    view.rerender(
      <div>
        <ApplyToInvoicesAction {...props} refreshKey={1} />
      </div>,
    );
    await waitFor(() => expect(h.findDepositContexts).toHaveBeenCalledTimes(2));
  });

  it("opens the link dialog for one business, reports dialog state and done message", async () => {
    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 100)]);
    const { props } = setup();
    const user = userEvent.setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await user.click(button());
    expect(props.onStart).toHaveBeenCalledTimes(1);
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByText("stub-link"));
    expect(props.onDone).toHaveBeenCalledWith("Deposit applied to 2 invoice(s).");
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByText("stub-link")).toBeNull();
  });

  it("reports false on close", async () => {
    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 100)]);
    const { props } = setup();
    const user = userEvent.setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await user.click(button());
    await user.click(screen.getByText("stub-close"));
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(false);
    expect(props.onDone).not.toHaveBeenCalled();
  });

  it("asks which business when several apply, then continues", async () => {
    h.findDepositContexts.mockResolvedValue([ctx(1, "Alpha", 100), ctx(2, "Beta", 50)]);
    const { props } = setup();
    const user = userEvent.setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await user.click(button());
    expect(screen.getByText("Which business is this deposit for?")).toBeTruthy();
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(true);
    await user.selectOptions(screen.getByRole("combobox"), "2");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText("stub-link")).toBeTruthy();
    const link = screen.getByTestId("link-dialog");
    expect(link.getAttribute("data-business-id")).toBe("2");
    expect(link.getAttribute("data-remaining")).toBe("50");
    expect(props.onDialogOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("reports false when unmounted with a dialog open", async () => {
    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 100)]);
    const { props, view } = setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.setup().click(button());
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("keeps key events from the dialogs away from parent handlers", async () => {
    h.findDepositContexts.mockResolvedValue([ctx(1, "A", 100)]);
    const { parentKey } = setup();
    const user = userEvent.setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await user.click(button());
    parentKey.mockClear();
    screen.getByText("stub-link").focus();
    await user.keyboard("{Control>}d{/Control}");
    await user.keyboard("a");
    expect(parentKey).not.toHaveBeenCalled();
  });
});

describe("businessAssistant", () => {
  const prepared = {
    ok: true,
    data: {
      action: { kind: "create_customer" },
      summary: { title: "T", lines: [] },
    },
  };
  const call = (over: Partial<ModuleActionCall> = {}): ModuleActionCall => ({
    id: 1,
    name: "prepare_create_customer",
    ok: true,
    resultJson: JSON.stringify(prepared),
    actionStatus: null,
    actionResultJson: null,
    ...over,
  });

  it("exposes the prefix, prompt, hint and tools", () => {
    expect(businessAssistant.toolPrefix).toBe(BUSINESS_TOOL_PREFIX);
    expect(businessAssistant.prompt).toBe(BUSINESS_PROMPT);
    expect(businessAssistant.exampleHint).toBe(
      "For example “How much did I spend on groceries last year?”, “Create an invoice for Acme for Dec 1–15, 32 hours of API work”, or “Mark INV-2026-014 as paid today”.",
    );
    expect(businessAssistant.createTools().length).toBeGreaterThan(0);
  });

  it("isAvailable follows listBusinesses", async () => {
    h.listBusinesses.mockResolvedValueOnce([{ id: 1 }]).mockResolvedValueOnce([]);
    expect(await businessAssistant.isAvailable(fakeRepos)).toBe(true);
    expect(await businessAssistant.isAvailable(fakeRepos)).toBe(false);
    expect(core.listBusinesses).toBe(h.listBusinesses);
  });

  it("isAction accepts prepared actions and rejects malformed results", () => {
    expect(businessAssistant.isAction(JSON.stringify(prepared))).toBe(true);
    for (const bad of [
      "not json",
      "null",
      JSON.stringify({ ok: false, data: prepared.data }),
      JSON.stringify({ ok: true, data: { action: { kind: 1 }, summary: prepared.data.summary } }),
      JSON.stringify({ ok: true, data: { action: prepared.data.action, summary: { title: "T" } } }),
      JSON.stringify({ ok: true, data: { action: prepared.data.action, summary: { lines: [] } } }),
    ]) {
      expect(businessAssistant.isAction(bad)).toBe(false);
    }
  });

  it("builds the history lines", () => {
    const line = (c: ModuleActionCall) => businessAssistant.historyLine(c);
    expect(line(call())).toBe("[action create_customer: awaiting user confirmation]");
    expect(line(call({ actionStatus: "pending" }))).toBe(
      "[action create_customer: awaiting user confirmation]",
    );
    expect(line(call({ actionStatus: "cancelled" }))).toBe(
      "[action create_customer: cancelled; cancelled by the user]",
    );
    expect(
      line(call({ actionStatus: "confirmed", actionResultJson: '{"message":"Done it"}' })),
    ).toBe("[action create_customer: confirmed; Done it]");
    expect(line(call({ actionStatus: "failed", actionResultJson: "garbage" }))).toBe(
      "[action create_customer: failed; outcome not recorded]",
    );
    expect(line(call({ ok: false }))).toBeNull();
    expect(line(call({ resultJson: "nope" }))).toBeNull();
    expect(
      line(
        call({
          resultJson: JSON.stringify({
            ok: true,
            data: { action: prepared.data.action, summary: { lines: [] } },
          }),
        }),
      ),
    ).toBeNull();
  });

  it("renders the card for an action and nothing for a malformed result", () => {
    const Card = businessAssistant.ActionCard;
    const props = {
      repos: fakeRepos,
      streaming: false,
      today: "2026-01-01",
      onChange: vi.fn(),
      onReload: vi.fn(async () => {}),
    };
    const a = render(<Card {...props} call={call()} />);
    expect(screen.getByText("card-create_customer")).toBeTruthy();
    a.unmount();
    const b = render(<Card {...props} call={call({ resultJson: "nope" })} />);
    expect(b.container.textContent).toBe("");
    b.unmount();
    const noTitle = JSON.stringify({
      ok: true,
      data: { action: prepared.data.action, summary: { lines: [] } },
    });
    const c = render(<Card {...props} call={call({ resultJson: noTitle })} />);
    expect(c.container.textContent).toBe("");
  });

  it("passes streaming, today, onOpenPage and onReload through to the card", async () => {
    const Card = businessAssistant.ActionCard;
    const onOpenPage = vi.fn();
    const onReload = vi.fn(async () => {});
    const user = userEvent.setup();
    const props = {
      repos: fakeRepos,
      today: "2026-02-03",
      onChange: vi.fn(),
      onReload,
    };
    const a = render(<Card {...props} streaming={true} onOpenPage={onOpenPage} call={call()} />);
    const card = screen.getByTestId("card");
    expect(card.getAttribute("data-streaming")).toBe("true");
    expect(card.getAttribute("data-today")).toBe("2026-02-03");
    await user.click(screen.getByText("card-open"));
    expect(onOpenPage).toHaveBeenCalledWith("invoices", { invoiceId: 41 });
    await user.click(screen.getByText("card-reload"));
    expect(onReload).toHaveBeenCalledTimes(1);
    a.unmount();

    render(<Card {...props} streaming={false} call={call()} />);
    expect(screen.getByTestId("card").getAttribute("data-streaming")).toBe("false");
    expect(screen.queryByText("card-open")).toBeNull();
  });
});
