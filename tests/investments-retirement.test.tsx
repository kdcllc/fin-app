// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  contributionProgress,
  addHolding,
  createBrokerageAccount,
  localToday,
  recordBuy,
  loadRetirementSettings,
  postTransaction,
  recordContribution,
  saveRetirementSettings,
  type RetirementType,
} from "../src/core";
import { AddBrokerageDialog } from "../src/modules/investments/AddBrokerageDialog";
import { ContributionDialog } from "../src/modules/investments/ContributionDialog";
import { RetirementPage } from "../src/modules/investments/RetirementPage";
import { RetirementSettingsCard } from "../src/modules/investments/RetirementSettingsCard";
import { WithdrawalDialog } from "../src/modules/investments/WithdrawalDialog";
import { barWidth, wholePercent } from "../src/modules/investments/retirement-labels";
import { blockText } from "../src/help/search";
import { INVESTMENTS_TOPICS } from "../src/help/topics/investments-topics";
import { openTestDb, type TestDb } from "./support/test-db";

const rolloverStub = vi.hoisted(() => ({ result: null as unknown }));
vi.mock("../src/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core")>();
  return {
    ...actual,
    recordRollover: (...args: Parameters<typeof actual.recordRollover>) =>
      rolloverStub.result === null
        ? actual.recordRollover(...args)
        : Promise.resolve(rolloverStub.result),
  };
});

// Invented account names, memos and amounts only (CLAUDE.md rule 6). Limits are read from the table.
type User = ReturnType<typeof userEvent.setup>;

let t: TestDb;
beforeEach(() => {
  t = openTestDb({ catchUpModules: true });
});
afterEach(() => {
  cleanup();
  t.close();
});

async function plan(name: string, retirementType: RetirementType) {
  const created = await createBrokerageAccount(t.repos, {
    name,
    kind: "retirement",
    retirementType,
  });
  return created;
}

async function checking(name = "Sample Checking") {
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  return t.repos.ledger.insertAccount({ name, type: "ASSET", parent_id: root!.id });
}

async function limitOf(year: number, kind: "ira" | "elective_deferral") {
  return (await t.repos.contributionLimits.get(year, kind))!.amount_cents;
}

const pageProps = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

async function fill(user: User, scope: HTMLElement, label: RegExp, text: string) {
  const input = within(scope).getByLabelText(label);
  await user.clear(input);
  await user.type(input, text);
}

const cents = (n: number) => (n / 100).toFixed(2);

describe("Retirement page", () => {
  it("shows accounts, an over-limit row, a no-limit row, untagged money, totals and the estimate prompt", async () => {
    const user = userEvent.setup();
    const ira = await plan("Sample IRA", "traditional_ira");
    const k = await plan("Sample 401k", "401k");
    const bank = await checking();
    const iraLimit = await limitOf(2025, "ira");
    await recordContribution(t.repos, {
      accountId: ira.account.id,
      kind: "personal",
      taxYear: 2025,
      date: "2025-06-01",
      amountCents: iraLimit + iraLimit / 10,
      fromAccountId: bank.id,
    });
    await t.repos.contributionLimits.remove(2025, "elective_deferral");
    await postTransaction(t.repos.ledger, {
      date: "2025-03-15",
      memo: "Invented paycheck deferral",
      splits: [
        { account_id: bank.id, amount_cents: -25_000 },
        { account_id: k.cash.id, amount_cents: 25_000 },
      ],
    });
    const props = pageProps();
    render(<RetirementPage {...props} />);
    await screen.findByRole("table", { name: "Retirement accounts" });
    await user.selectOptions(screen.getByLabelText("Tax year"), "2025");
    const accounts = await screen.findByRole("table", { name: "Retirement accounts" });
    expect(within(accounts).getByText("Sample IRA")).toBeTruthy();
    expect(within(accounts).getByText("Traditional IRA")).toBeTruthy();
    expect(within(accounts).getByText("401(k)")).toBeTruthy();
    const progress = await screen.findByRole("table", { name: "Contribution progress 2025" });
    const iraRow = progress.querySelector('[data-group="ira"]') as HTMLElement;
    expect(within(iraRow).getByText("Over limit")).toBeTruthy();
    const bar = within(iraRow).getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("110");
    expect((bar as HTMLProgressElement).value).toBe(100);
    const noLimit = progress.querySelector('[data-group="deferrals_401k"]') as HTMLElement;
    expect(within(noLimit).getByText(/No limit entered/)).toBeTruthy();
    await user.click(within(noLimit).getByRole("button", { name: "Retirement settings" }));
    expect(props.onOpenPage).toHaveBeenCalledWith("investments-settings", {
      section: "investments-settings-retirement",
    });
    expect(screen.getByText(/does not give tax advice/)).toBeTruthy();
    expect(screen.getByText("Not marked yet")).toBeTruthy();
    expect(screen.getByText("Invented paycheck deferral")).toBeTruthy();
    expect(screen.getByRole("button", { name: /as contribution/ })).toBeTruthy();
    for (const label of ["Taxable", "Tax-deferred", "Tax-free", "Total"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("heading", { name: /Estimate/ })).toBeTruthy();
    expect(
      screen.getByText(
        "Enter an assumed tax rate in Investments settings (Retirement section) to see an estimate.",
      ),
    ).toBeTruthy();
  });

  it("labels the estimate when a rate is set", async () => {
    await plan("Sample IRA", "traditional_ira");
    await saveRetirementSettings(t.repos, {
      assumedTaxRateBp: 2250,
      birthYear: null,
      hsaCoverage: {},
    });
    render(<RetirementPage {...pageProps()} />);
    expect(
      await screen.findByText("Estimate at 22.5% assumed tax on tax-deferred money"),
    ).toBeTruthy();
    expect(screen.getByText(/This is an estimate, not tax advice/)).toBeTruthy();
    expect(screen.getByText(/Taxable accounts are shown before any tax on gains/)).toBeTruthy();
  });

  it("shows the empty state and opens Add brokerage with Retirement preselected", async () => {
    const user = userEvent.setup();
    render(<RetirementPage {...pageProps()} />);
    expect(await screen.findByText("No retirement accounts yet.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add retirement account" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Kind") as HTMLSelectElement).value).toBe("retirement");
  });

  it("an over-limit save closes the dialog and shows the warning", async () => {
    const user = userEvent.setup();
    const ira = await plan("Sample IRA", "traditional_ira");
    const bank = await checking();
    const limit = await limitOf(2025, "ira");
    render(<RetirementPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Record contribution" }));
    const dialog = await screen.findByRole("dialog");
    await fill(user, dialog, /^Date/, "2025-06-01");
    await fill(user, dialog, /^Amount/, cents(limit + 100));
    await waitFor(() =>
      expect(within(dialog).getByRole("option", { name: "Sample Checking" })).toBeTruthy(),
    );
    await user.selectOptions(within(dialog).getByLabelText(/^From account/), String(bank.id));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText(/over the 2025 limit/)).toBeTruthy();
    expect(await t.repos.retirementTags.listContributions({ taxYear: 2025 })).toHaveLength(1);
    expect(ira.account.id).toBeGreaterThan(0);
  });
});

describe("Contribution and withdrawal dialogs", () => {
  it("defaults a January personal contribution to the prior tax year and saves", async () => {
    const user = userEvent.setup();
    const ira = await plan("Sample IRA", "traditional_ira");
    const bank = await checking();
    const onSaved = vi.fn();
    render(
      <ContributionDialog
        repos={t.repos}
        accounts={[{ id: ira.account.id, name: "Sample IRA", planType: "traditional_ira" }]}
        target={{ mode: "record" }}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    await fill(user, dialog, /^Date/, "2026-01-15");
    expect((within(dialog).getByLabelText("Tax year") as HTMLSelectElement).value).toBe("2025");
    await fill(user, dialog, /^Amount/, "100");
    await waitFor(() =>
      expect(within(dialog).getByRole("option", { name: "Sample Checking" })).toBeTruthy(),
    );
    await user.selectOptions(within(dialog).getByLabelText(/^From account/), String(bank.id));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const tags = await t.repos.retirementTags.listContributions();
    expect(tags.map((x) => [x.kind, x.tax_year, x.amount_cents])).toEqual([
      ["personal", 2025, 10_000],
    ]);
  });

  it("an employer contribution needs no from account", async () => {
    const user = userEvent.setup();
    const k = await plan("Sample 401k", "401k");
    const onSaved = vi.fn();
    render(
      <ContributionDialog
        repos={t.repos}
        accounts={[{ id: k.account.id, name: "Sample 401k", planType: "401k" }]}
        target={{ mode: "record" }}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    await user.selectOptions(within(dialog).getByLabelText("Kind"), "employer");
    await fill(user, dialog, /^Date/, "2025-05-01");
    await fill(user, dialog, /^Amount/, "50");
    expect(
      within(dialog).getByRole("option", { name: "Employer Contributions income account" }),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect((await t.repos.retirementTags.listContributions())[0].kind).toBe("employer");
  });

  it("marks an untagged paycheck as a deferral with the tag call", async () => {
    const user = userEvent.setup();
    const k = await plan("Sample 401k", "401k");
    const bank = await checking();
    const tx = await postTransaction(t.repos.ledger, {
      date: "2025-03-15",
      memo: "Invented paycheck",
      splits: [
        { account_id: bank.id, amount_cents: -30_000 },
        { account_id: k.cash.id, amount_cents: 30_000 },
      ],
    });
    const onSaved = vi.fn();
    render(
      <ContributionDialog
        repos={t.repos}
        accounts={[{ id: k.account.id, name: "Sample 401k", planType: "401k" }]}
        target={{
          mode: "mark",
          transactionId: tx.id,
          accountId: k.account.id,
          date: "2025-03-15",
          memo: "Invented paycheck",
          amountCents: 30_000,
        }}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Mark as contribution" });
    expect(within(dialog).getByText(/Invented paycheck/)).toBeTruthy();
    await user.selectOptions(within(dialog).getByLabelText("Kind"), "employee_deferral");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const tags = await t.repos.retirementTags.getForTransaction(tx.id);
    expect(tags.contributions.map((x) => [x.kind, x.tax_year])).toEqual([
      ["employee_deferral", 2025],
    ]);
  });

  it("a withdrawal with withholding but no withholding account shows the core error", async () => {
    const user = userEvent.setup();
    const ira = await plan("Sample IRA", "traditional_ira");
    const bank = await checking();
    const onSaved = vi.fn();
    render(
      <WithdrawalDialog
        repos={t.repos}
        accounts={[
          {
            id: ira.account.id,
            name: "Sample IRA",
            planType: "traditional_ira",
            treatment: "tax_deferred",
          },
        ]}
        target={{ mode: "record" }}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(
        within(dialog).getAllByRole("option", { name: "Sample Checking" }).length,
      ).toBeGreaterThan(0),
    );
    await fill(user, dialog, /^Date/, "2025-06-01");
    await fill(user, dialog, /^Gross amount/, "100");
    await user.selectOptions(within(dialog).getByLabelText(/^To account/), String(bank.id));
    await fill(user, dialog, /^Tax withheld/, "10");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Choose the account the withheld amount is recorded in.",
    );
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("does not offer a Roth as a rollover partner for a traditional account", async () => {
    await plan("Sample IRA", "traditional_ira");
    await plan("Other IRA", "traditional_ira");
    await plan("Sample Roth", "roth_ira");
    const rows = (await t.repos.ledger.listAccounts()).filter((a) => a.placeholder && a.parent_id);
    const choices = await Promise.all(
      rows.map(async (a) => {
        const d = (await t.repos.investmentAccounts.get(a.id))!;
        return { id: a.id, name: a.name, planType: d.retirement_type!, treatment: d.tax_treatment };
      }),
    );
    const first = choices.find((c) => c.name === "Sample IRA")!;
    render(
      <WithdrawalDialog
        repos={t.repos}
        accounts={choices}
        target={{ mode: "rollover", accountId: first.id }}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Rollover" });
    const to = within(dialog).getByLabelText("To account");
    const names = within(to as HTMLElement)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(names).toEqual(["Other IRA"]);
    expect(within(dialog).getByText(/does not count toward a limit/)).toBeTruthy();
  });
});

describe("AddBrokerageDialog", () => {
  it("names plan types, leaves out HSA and shows the tax treatment", async () => {
    const user = userEvent.setup();
    render(
      <AddBrokerageDialog
        repos={t.repos}
        initialKind="retirement"
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    const select = within(dialog).getByLabelText("Retirement type");
    const names = within(select)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(names).toContain("Roth 401(k)");
    expect(names).toContain("SIMPLE IRA");
    expect(names).not.toContain("HSA");
    expect(within(dialog).getByText(/Tax treatment: Tax-deferred/)).toBeTruthy();
    await user.selectOptions(select, "roth_ira");
    expect(within(dialog).getByText(/Tax treatment: Tax-free/)).toBeTruthy();
  });
});

describe("Retirement settings", () => {
  it("renders disabled without a book", () => {
    render(<RetirementSettingsCard repos={undefined} />);
    expect(screen.getByText(/Open a book/)).toBeTruthy();
  });

  it("edits a limit and the progress uses it; Add year copies rows", async () => {
    const user = userEvent.setup();
    await plan("Sample IRA", "traditional_ira");
    render(<RetirementSettingsCard repos={t.repos} />);
    const year = await screen.findByLabelText("Tax year");
    await waitFor(() => expect((year as HTMLSelectElement).value).not.toBe(""));
    await user.selectOptions(year, "2025");
    const amount = await screen.findByLabelText("IRA contributions amount");
    await waitFor(() => expect((amount as HTMLInputElement).value).not.toBe(""));
    await user.clear(amount);
    await user.type(amount, "1234.56");
    await user.click(screen.getByRole("button", { name: "Save IRA contributions" }));
    await waitFor(async () =>
      expect((await t.repos.contributionLimits.get(2025, "ira"))?.amount_cents).toBe(123_456),
    );
    const ira = (await contributionProgress(t.repos, 2025)).groups.find((g) => g.id === "ira");
    expect(ira?.baseLimitCents).toBe(123_456);
    expect(await screen.findByText("Edited")).toBeTruthy();

    await user.type(screen.getByLabelText("New year"), "2030");
    await user.click(screen.getByRole("button", { name: "Add year" }));
    await waitFor(async () => expect(await t.repos.contributionLimits.years()).toContain(2030));
    expect(await t.repos.contributionLimits.list(2030)).toHaveLength(
      (await t.repos.contributionLimits.list(2027)).length,
    );
  });

  it("saves the tax rate, birth year and HSA coverage; refuses too many decimals", async () => {
    const user = userEvent.setup();
    render(<RetirementSettingsCard repos={t.repos} />);
    const rate = await screen.findByLabelText(/^Assumed tax rate/);
    const year = (await screen.findByLabelText("Tax year")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).not.toBe(""));
    await user.type(rate, "22.125");
    await user.click(screen.getByRole("button", { name: "Save retirement settings" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/at most two decimals/);
    expect((await loadRetirementSettings(t.repos)).assumedTaxRateBp).toBeNull();

    await user.clear(rate);
    await user.type(rate, "22.5");
    await user.type(screen.getByLabelText(/^Birth year/), "1980");
    await user.selectOptions(screen.getByLabelText(/^HSA coverage/), "family");
    await user.click(screen.getByRole("button", { name: "Save retirement settings" }));
    await waitFor(async () => {
      const s = await loadRetirementSettings(t.repos);
      expect(s.assumedTaxRateBp).toBe(2250);
      expect(s.birthYear).toBe(1980);
      expect(s.hsaCoverage).toEqual({ [year.value]: "family" });
    });
  });
});

describe("F10 / F11 / F12 / F13 follow-ups", () => {
  it("F10: says '1 holding has no price' and 'N holdings have no price' at both spots", async () => {
    const ira = await plan("Sample IRA", "traditional_ira");
    const bank = await checking();
    await postTransaction(t.repos.ledger, {
      date: "2025-01-02",
      splits: [
        { account_id: bank.id, amount_cents: -100_000 },
        { account_id: ira.cash.id, amount_cents: 100_000 },
      ],
    });
    for (const [i, sym] of ["EXA", "EXB"].entries()) {
      const c = await t.repos.commodities.create({
        kind: "stock",
        name: `Example ${sym}`,
        symbol: sym,
      });
      const h = await addHolding(t.repos, ira.account.id, c.id);
      await recordBuy(t.repos, {
        holdingAccountId: h.id,
        date: `2025-01-0${i + 3}`,
        quantity: 1_000_000,
        costCents: 1_000,
      });
      if (i === 0) {
        cleanup();
        render(<RetirementPage {...pageProps()} />);
        await screen.findByText("1 holding has no price");
        expect(
          screen.getByText(/1 holding has no price and is left out of the values\./),
        ).toBeTruthy();
      }
    }
    cleanup();
    render(<RetirementPage {...pageProps()} />);
    await screen.findByText("2 holdings have no price");
    expect(
      screen.getByText(/2 holdings have no price and are left out of the values\./),
    ).toBeTruthy();
  });

  it("F11: changing the limits year keeps unsaved rate and birth-year edits", async () => {
    const user = userEvent.setup();
    render(<RetirementSettingsCard repos={t.repos} />);
    const rate = (await screen.findByLabelText(/^Assumed tax rate/)) as HTMLInputElement;
    const birth = screen.getByLabelText(/^Birth year/) as HTMLInputElement;
    const year = (await screen.findByLabelText("Tax year")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).not.toBe(""));
    await user.type(rate, "19.5");
    await user.type(birth, "1975");
    const other = [...year.options].map((o) => o.value).find((v) => v !== year.value)!;
    await user.selectOptions(year, other);
    await waitFor(() => expect(year.value).toBe(other));
    await screen.findByLabelText("IRA contributions amount");
    await waitFor(() => expect(year.value).toBe(other));
    expect(rate.value).toBe("19.5");
    expect(birth.value).toBe("1975");
  });

  it("maintenance F15: a different book (new repos) loads its own rate and birth year", async () => {
    await saveRetirementSettings(t.repos, {
      assumedTaxRateBp: 1950,
      birthYear: 1975,
      hsaCoverage: {},
    });
    const other = openTestDb();
    try {
      await saveRetirementSettings(other.repos, {
        assumedTaxRateBp: 2200,
        birthYear: 1988,
        hsaCoverage: {},
      });
      const view = render(<RetirementSettingsCard repos={t.repos} />);
      const rate = (await screen.findByLabelText(/^Assumed tax rate/)) as HTMLInputElement;
      const birth = screen.getByLabelText(/^Birth year/) as HTMLInputElement;
      await waitFor(() => expect(birth.value).toBe("1975"));
      expect(rate.value).toBe("19.5");
      view.rerender(<RetirementSettingsCard repos={other.repos} />);
      await waitFor(() => expect(birth.value).toBe("1988"));
      expect(rate.value).toBe("22");
    } finally {
      other.close();
    }
  });

  it("F12: a rollover save hands the core warnings to the page", async () => {
    const user = userEvent.setup();
    const a = await plan("Sample IRA", "traditional_ira");
    await plan("Other IRA", "traditional_ira");
    const choices = await Promise.all(
      (await t.repos.ledger.listAccounts())
        .filter((x) => x.placeholder && x.parent_id)
        .map(async (x) => {
          const d = (await t.repos.investmentAccounts.get(x.id))!;
          return {
            id: x.id,
            name: x.name,
            planType: d.retirement_type!,
            treatment: d.tax_treatment,
          };
        }),
    );
    rolloverStub.result = { warnings: ["Invented rollover warning."] };
    const onSaved = vi.fn();
    try {
      render(
        <WithdrawalDialog
          repos={t.repos}
          accounts={choices}
          target={{ mode: "rollover", accountId: a.account.id }}
          onClose={() => undefined}
          onSaved={onSaved}
        />,
      );
      const dialog = await screen.findByRole("dialog", { name: "Rollover" });
      await fill(user, dialog, /^Amount/, "10");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(onSaved).toHaveBeenCalledWith("Rollover recorded.", ["Invented rollover warning."]),
      );
    } finally {
      rolloverStub.result = null;
    }
  });

  it("F13: an HSA row says 'Catch-up if 55 or older'", async () => {
    await createBrokerageAccount(t.repos, { name: "Sample HSA", kind: "hsa" });
    render(<RetirementPage {...pageProps()} />);
    await screen.findByRole("table", { name: /Contribution progress/ });
    expect((await screen.findAllByText(/Catch-up if 55 or older/)).length).toBeGreaterThan(0);
  });

  it("F13: the page shows an edited limit", async () => {
    const year = Number(localToday().slice(0, 4));
    await plan("Sample IRA", "traditional_ira");
    await t.repos.contributionLimits.set(year, "ira", 123_456);
    render(<RetirementPage {...pageProps()} />);
    const progress = await screen.findByRole("table", { name: `Contribution progress ${year}` });
    const row = progress.querySelector('[data-group="ira"]') as HTMLElement;
    expect(within(row).getAllByText("$1,234.56").length).toBeGreaterThan(0);
  });

  it("F13: the tax-treatment card shows the exact amount per treatment", async () => {
    const bank = await checking();
    const accounts = [
      await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" }),
      await plan("Sample IRA", "traditional_ira"),
      await plan("Sample Roth", "roth_ira"),
    ];
    for (const [i, a] of accounts.entries()) {
      await postTransaction(t.repos.ledger, {
        date: "2025-01-02",
        splits: [
          { account_id: bank.id, amount_cents: -(i + 1) * 100_000 },
          { account_id: a.cash.id, amount_cents: (i + 1) * 100_000 },
        ],
      });
    }
    render(<RetirementPage {...pageProps()} />);
    const card = (await screen.findByRole("heading", { name: "By tax treatment" })).closest(
      "section",
    ) as HTMLElement;
    for (const [label, amount] of [
      ["Taxable", "$1,000.00"],
      ["Tax-deferred", "$2,000.00"],
      ["Tax-free", "$3,000.00"],
      ["Total", "$6,000.00"],
    ]) {
      const stat = within(card).getByText(label).parentElement as HTMLElement;
      expect(within(stat).getByText(amount)).toBeTruthy();
    }
  });
});

describe("percent helpers", () => {
  it("round half away from zero and cap the bar", () => {
    expect(wholePercent(10_050n)).toBe(101);
    expect(wholePercent(10_049n)).toBe(100);
    expect(wholePercent(-10_050n)).toBe(-101);
    expect(wholePercent(-10_049n)).toBe(-100);
    expect(barWidth(12_000n)).toBe(100);
    expect(barWidth(2_550n)).toBe(25.5);
  });
});

describe("Retirement accounts table (maintenance F14)", () => {
  it("maintenance F14: the value column says it includes cash", async () => {
    await plan("Sample IRA", "traditional_ira");
    render(<RetirementPage {...pageProps()} />);
    const table = await screen.findByRole("table", { name: "Retirement accounts" });
    expect(within(table).getByRole("columnheader", { name: "Value (incl. cash)" })).toBeTruthy();
    expect(within(table).queryByRole("columnheader", { name: "Value" })).toBeNull();
  });
});

describe("Retirement help text (RET-F14)", () => {
  it("scopes the year default and deadline warning to personal contributions and names Over limit a status", () => {
    const text = INVESTMENTS_TOPICS.flatMap((topic) => topic.body.map(blockText)).join("\n");
    expect(text).toContain("For personal contributions only");
    expect(text).toContain(
      "An employer contribution may also choose the year before, but it gets no default and no deadline warning",
    );
    expect(text).toContain("shows Over limit as its status");
  });
});
