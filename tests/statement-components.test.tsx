// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LedgerAccount,
  Payee,
  StatementImportPlan,
  StatementLine,
  StatementPlanLine,
  UnparsedLine,
} from "../src/core";
import { StatementLinesTable } from "../src/pages/statements/StatementLinesTable";
import { StatementOverview } from "../src/pages/statements/StatementOverview";
import { UnreadLines } from "../src/pages/statements/UnreadLines";

afterEach(cleanup);

function line(key: string, patch: Partial<StatementLine> = {}): StatementLine {
  return {
    line_key: key,
    date: "2024-01-05",
    amount_cents: -4567,
    payee: "Corner Grocer",
    memo: null,
    check_number: null,
    raw: key,
    ...patch,
  };
}

function planLine(key: string, patch: Partial<StatementPlanLine> = {}): StatementPlanLine {
  return {
    ...line(key),
    status: "new",
    match: null,
    payee_id: null,
    payee_match: { kind: "none", payee_id: null, name: null, candidates: [] },
    suggestion: { account_id: 9, source: "uncategorized" },
    ...patch,
  };
}

function plan(lines: StatementPlanLine[]): StatementImportPlan {
  return {
    account_id: 1,
    format: "ofx",
    source_file: "a.ofx",
    content_hash: "h",
    statement_key: null,
    csv_profile: null,
    period_start: null,
    period_end: null,
    ledger_balance: null,
    lines,
    unparsed: [],
  };
}

const overviewBase = {
  fileName: "jan.ofx",
  onChangeFile: () => {},
  changeDisabled: false,
  lineCount: 1,
  period: null,
  openingCents: null,
  closingCents: null,
  balance: null,
  attentionCount: 0,
  warnings: [] as string[],
  busy: null,
};

describe("StatementOverview", () => {
  it("says '1 transaction' for one line and 'N transactions' otherwise", () => {
    const { rerender } = render(<StatementOverview {...overviewBase} lineCount={1} />);
    expect(screen.getByText("1 transaction")).toBeTruthy();
    rerender(<StatementOverview {...overviewBase} lineCount={3} />);
    expect(screen.getByText("3 transactions")).toBeTruthy();
    rerender(<StatementOverview {...overviewBase} lineCount={0} />);
    expect(screen.getByText("0 transactions")).toBeTruthy();
  });

  it("shows no headline while nothing is read", () => {
    render(<StatementOverview {...overviewBase} lineCount={null} />);
    expect(screen.queryByText(/transaction/)).toBeNull();
  });

  it("shows the balance verdict with a check mark only when everything is clean", () => {
    const { rerender, container } = render(
      <StatementOverview {...overviewBase} lineCount={2} balance="match" />,
    );
    expect(screen.getByText(/2 transactions · Balances match/).textContent).toContain("✓");
    expect(container.querySelector(".statements-overview__headline--ok")).not.toBeNull();

    rerender(<StatementOverview {...overviewBase} lineCount={2} balance="mismatch" />);
    const head = screen.getByText(/Balances don't match/);
    expect(head.textContent).not.toContain("✓");
    expect(head.className).toContain("--warn");

    rerender(<StatementOverview {...overviewBase} lineCount={2} balance="unknown" />);
    expect(screen.getByText(/Balances not found/).className).toContain("--warn");
  });

  it("drops the check mark when a matching balance has a warning or unread lines", () => {
    const { rerender } = render(
      <StatementOverview {...overviewBase} balance="match" warnings={["Period: starts late"]} />,
    );
    expect(screen.getByText(/Balances match/).textContent).not.toContain("✓");
    expect(screen.getByText("Check these before importing")).toBeTruthy();
    expect(screen.getByText("Period: starts late")).toBeTruthy();
    rerender(<StatementOverview {...overviewBase} balance="match" attentionCount={1} />);
    expect(screen.getByText(/Balances match/).textContent).not.toContain("✓");
  });

  it("omits balance text and uses the neutral style when the format has no balance check", () => {
    const { container } = render(<StatementOverview {...overviewBase} balance={null} />);
    expect(screen.getByText("1 transaction").textContent).not.toContain("Balances");
    expect(container.querySelector(".statements-overview__headline--neutral")).not.toBeNull();
  });

  it("shows opening and closing balances, or only the one that exists", () => {
    const { rerender, container } = render(
      <StatementOverview
        {...overviewBase}
        period={{ start: "2024-01-01", end: "2024-01-31" }}
        openingCents={100000}
        closingCents={224433}
      />,
    );
    const facts = container.querySelector(".statements-overview__facts") as HTMLElement;
    expect(facts.textContent).toContain("2024-01-01 – 2024-01-31");
    expect(facts.textContent).toContain("$1,000.00");
    expect(facts.textContent).toContain("$2,244.33");
    expect(facts.textContent).toContain("→");

    // Closing without an opening balance: no arrow and no opening label.
    rerender(<StatementOverview {...overviewBase} openingCents={null} closingCents={224433} />);
    const closingOnly = container.querySelector(".statements-overview__facts") as HTMLElement;
    expect(closingOnly.textContent).toContain("$2,244.33");
    expect(closingOnly.textContent).not.toContain("→");
    expect(closingOnly.textContent).not.toContain("Opening balance");
    expect(closingOnly.textContent).toContain("Closing balance");
  });

  it("shows no facts line when there is no period and no balance", () => {
    const { container } = render(<StatementOverview {...overviewBase} />);
    expect(container.querySelector(".statements-overview__facts")).toBeNull();
  });

  it("renders children when idle but not while busy", () => {
    const { rerender } = render(
      <StatementOverview {...overviewBase}>
        <p>child content</p>
      </StatementOverview>,
    );
    expect(screen.getByText("child content")).toBeTruthy();

    const onCancel = vi.fn();
    rerender(
      <StatementOverview
        {...overviewBase}
        busy={{ text: "Reading page 2", elapsedSeconds: 65, onCancel }}
      >
        <p>child content</p>
      </StatementOverview>,
    );
    expect(screen.queryByText("child content")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Reading page 2");
    expect(screen.getByText("1:05")).toBeTruthy();
    expect(screen.queryByText(/transaction/)).toBeNull();
    screen.getByRole("button", { name: "Cancel reading statement" }).click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("offers no Cancel when the busy read cannot be cancelled, and disables Change file", () => {
    render(
      <StatementOverview
        {...overviewBase}
        changeDisabled
        busy={{ text: "Reading", elapsedSeconds: 0 }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Cancel reading statement" })).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Change file…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("0:00")).toBeTruthy();
  });

  it("calls onChangeFile from the Change file button", () => {
    const onChangeFile = vi.fn();
    render(<StatementOverview {...overviewBase} onChangeFile={onChangeFile} />);
    screen.getByRole("button", { name: "Change file…" }).click();
    expect(onChangeFile).toHaveBeenCalledTimes(1);
  });
});

describe("UnreadLines", () => {
  const rows: UnparsedLine[] = [
    { raw: "raw one", reason: "bad date", location: "row 2" },
    { raw: "raw two", reason: "bad amount", location: "row 3" },
  ];

  it("renders nothing when both lists are empty", () => {
    const { container } = render(
      <UnreadLines attention={[]} other={[]} attentionTitle="T" showReason />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("shows attention rows in the open with the title, location, raw text and reason", () => {
    render(<UnreadLines attention={rows} other={[]} attentionTitle="Could not read" showReason />);
    expect(screen.getByRole("heading", { name: "Could not read" })).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("row 2")).toBeTruthy();
    expect(screen.getByText("raw one")).toBeTruthy();
    expect(screen.getByText("bad date")).toBeTruthy();
    expect(document.querySelector("details")).toBeNull();
  });

  it("hides the reasons when showReason is false", () => {
    render(<UnreadLines attention={rows} other={[]} attentionTitle="T" showReason={false} />);
    expect(screen.getByText("raw one")).toBeTruthy();
    expect(screen.queryByText("bad date")).toBeNull();
  });

  it("puts other text in a closed details with its count and no reasons", () => {
    render(<UnreadLines attention={[]} other={rows} attentionTitle="T" showReason />);
    const details = document.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(within(details).getByText("Other text in this file (2)")).toBeTruthy();
    expect(
      within(details).getByText("Nothing here will be imported.", { exact: false }),
    ).toBeTruthy();
    expect(within(details).queryByText("bad date")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("renders both blocks together", () => {
    render(
      <UnreadLines
        attention={[rows[0] as UnparsedLine]}
        other={[rows[1] as UnparsedLine]}
        attentionTitle="Attn"
        showReason
      />,
    );
    expect(screen.getByRole("heading", { name: "Attn" })).toBeTruthy();
    expect(screen.getByText("Other text in this file (1)")).toBeTruthy();
  });
});

describe("StatementLinesTable", () => {
  const noop = () => {};
  const rest = {
    directions: {},
    payees: [],
    disabled: false,
    onPayee: noop,
    onCategory: noop,
    onAction: noop,
    onDirection: noop,
    onApplySimilar: noop,
  };
  const account = (id: number, name: string, patch: Partial<LedgerAccount> = {}) =>
    ({
      id,
      name,
      type: "EXPENSE",
      parent_id: null,
      placeholder: false,
      archived: false,
      ...patch,
    }) as unknown as LedgerAccount;

  it("previews Date, Payee and Amount only, one row per line", () => {
    render(
      <StatementLinesTable
        statementLines={[line("a"), line("b", { payee: null, amount_cents: 250000 })]}
        plan={null}
        choices={{}}
        accounts={[]}
        {...rest}
      />,
    );
    const headers = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).toEqual(["Date", "Payee", "Amount"]);
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("-$45.67")).toBeTruthy();
    expect(screen.getByText("$2,500.00")).toBeTruthy();
  });

  it("previews duplicate FITIDs as separate rows without key warnings, then switches statement", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const props = { ...rest, plan: null, choices: {}, accounts: [] };
    const { rerender } = render(
      <StatementLinesTable
        {...props}
        statementLines={[line("dup", { payee: "First" }), line("dup", { payee: "Second" })]}
      />,
    );
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("First")).toBeTruthy();
    expect(screen.getByText("Second")).toBeTruthy();

    rerender(<StatementLinesTable {...props} statementLines={[line("dup", { payee: "Other" })]} />);
    expect(screen.getAllByRole("row")).toHaveLength(2);
    expect(screen.getByText("Other")).toBeTruthy();
    expect(screen.queryByText("First")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("shows Check and Memo columns only when some line has them", () => {
    const common = { ...rest, choices: {}, accounts: [] };
    const plain = plan([planLine("a")]);
    const { rerender } = render(
      <StatementLinesTable {...common} statementLines={plain.lines} plan={plain} />,
    );
    let headers = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).not.toContain("Check");
    expect(headers).not.toContain("Memo");

    const rich = plan([planLine("a", { check_number: "1001" }), planLine("b", { memo: "Lunch" })]);
    rerender(<StatementLinesTable {...common} statementLines={rich.lines} plan={rich} />);
    headers = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).toContain("Check");
    expect(headers).toContain("Memo");
    expect(screen.getByText("1001")).toBeTruthy();
    expect(screen.getByText("Lunch")).toBeTruthy();
  });

  it("makes already-imported lines read-only and hands edits of new lines to onPayee", () => {
    const onPayee = vi.fn();
    const p = plan([planLine("n"), planLine("old", { status: "already_imported" })]);
    render(
      <StatementLinesTable
        statementLines={p.lines}
        plan={p}
        choices={{ n: { action: "import", counterpart: "9", payee: "Corner" } }}
        accounts={[]}
        {...rest}
        onPayee={onPayee}
      />,
    );
    expect(screen.getByText("Already imported")).toBeTruthy();
    expect(screen.queryByLabelText("Payee for line 2")).toBeNull();
    expect(screen.queryByLabelText("Action for line 2")).toBeNull();
    const payee = screen.getByLabelText("Payee for line 1") as HTMLInputElement;
    expect(payee.value).toBe("Corner");
    fireEvent.change(payee, { target: { value: "Edited" } });
    expect(onPayee).toHaveBeenCalledWith("n", "Edited");
    expect(screen.getAllByRole("button", { name: /^Switch line/ })).toHaveLength(1);
  });

  describe("plan columns", () => {
    const common = rest;
    const headersOf = () => screen.getAllByRole("columnheader").map((h) => h.textContent);

    it("shows Status only when some line is not new, and names the last column Category", () => {
      const fresh = plan([planLine("a")]);
      const { rerender } = render(
        <StatementLinesTable
          {...common}
          statementLines={fresh.lines}
          plan={fresh}
          choices={{ a: { action: "import", counterpart: "9", payee: "x" } }}
          accounts={[]}
        />,
      );
      expect(headersOf()).toEqual(["Date", "Payee", "Amount", "Action", "Category"]);
      expect(screen.getByLabelText("Category for line 1")).toBeTruthy();

      const mixed = plan([planLine("a"), planLine("b", { status: "match" })]);
      rerender(
        <StatementLinesTable
          {...common}
          statementLines={mixed.lines}
          plan={mixed}
          choices={{}}
          accounts={[]}
        />,
      );
      expect(headersOf()).toEqual(["Date", "Payee", "Amount", "Status", "Action", "Category"]);
      expect(screen.getByText("Matches existing")).toBeTruthy();
    });

    const accountsList = [
      account(9, "UNCATEGORIZED Expense"),
      account(10, "Uncategorized"),
      account(11, "Groceries"),
    ];

    function renderHint(source: "uncategorized" | "payee_default", counterpart: string) {
      const p = plan([planLine("a", { suggestion: { account_id: Number(counterpart), source } })]);
      render(
        <StatementLinesTable
          {...common}
          statementLines={p.lines}
          plan={p}
          choices={{ a: { action: "import", counterpart, payee: "x" } }}
          accounts={accountsList}
        />,
      );
    }

    it("hides the (uncategorized) hint on an account named Uncategorized, any case", () => {
      renderHint("uncategorized", "9");
      expect(screen.queryByText("(uncategorized)")).toBeNull();
    });

    it("keeps the (uncategorized) hint on other accounts and the other hints everywhere", () => {
      renderHint("uncategorized", "11");
      expect(screen.getByText("(uncategorized)")).toBeTruthy();
      cleanup();
      renderHint("payee_default", "10");
      expect(screen.getByText("(payee default)")).toBeTruthy();
    });

    it("puts the full payee in the payee input title", () => {
      const p = plan([planLine("a", { payee: "INVENTED.COM*REF12345678901234567890" })]);
      render(
        <StatementLinesTable
          {...common}
          statementLines={p.lines}
          plan={p}
          choices={{
            a: {
              action: "import",
              counterpart: "9",
              payee: "INVENTED.COM*REF12345678901234567890",
            },
          }}
          accounts={accountsList}
        />,
      );
      expect(screen.getByLabelText("Payee for line 1").getAttribute("title")).toBe(
        "INVENTED.COM*REF12345678901234567890",
      );
    });

    it("tells two categories with the same name apart and marks only the chosen one", async () => {
      const user = userEvent.setup();
      const onCategory = vi.fn();
      const p = plan([planLine("a", { suggestion: { account_id: 99, source: "uncategorized" } })]);
      render(
        <StatementLinesTable
          {...common}
          statementLines={p.lines}
          plan={p}
          onCategory={onCategory}
          choices={{ a: { action: "import", counterpart: "23", payee: "x" } }}
          accounts={[
            account(20, "Costs", { placeholder: true }),
            account(21, "Boat", { parent_id: 20 }),
            account(22, "Cabin", { parent_id: 20 }),
            account(23, "Repairs", { parent_id: 21 }),
            account(24, "Repairs", { parent_id: 22 }),
          ]}
        />,
      );
      const field = screen.getByLabelText("Category for line 1") as HTMLInputElement;
      expect(field.value).toBe("Repairs");
      expect(field.title).toBe("Costs : Boat : Repairs");
      expect(screen.getByText("Costs : Boat")).toBeTruthy();
      await user.click(field);
      const options = screen.getAllByRole("option", { name: /^Repairs/ });
      expect(options.map((o) => o.textContent)).toEqual([
        "RepairsCosts : Boat",
        "RepairsCosts : Cabin",
      ]);
      expect(options.map((o) => o.getAttribute("data-current"))).toEqual(["true", null]);
      // The shared name typed in full does not pick one.
      await user.clear(field);
      await user.type(field, "Repairs");
      await user.tab();
      expect(onCategory).not.toHaveBeenCalled();
      await user.click(field);
      await user.click(screen.getAllByRole("option", { name: /^Repairs/ })[1]);
      expect(onCategory).toHaveBeenCalledWith("a", 24);
    });

    it("labels how the payee was found and keeps the statement text visible", () => {
      const match = (kind: "strong" | "remembered" | "exact", name: string) => ({
        payee_match: { kind, payee_id: 1, name, candidates: [] },
      });
      const p = plan([
        planLine("a", { payee: "MAPLE DELI 77", ...match("strong", "Maple Deli") }),
        planLine("b", { payee: "MPL 4", ...match("remembered", "Maple Deli") }),
        planLine("c", { payee: "Maple Deli", ...match("exact", "Maple Deli") }),
        planLine("d", { payee: "Unknown Kiosk" }),
      ]);
      const payee = (name: string) => ({
        action: "import" as const,
        counterpart: "9",
        payee: name,
      });
      render(
        <StatementLinesTable
          {...common}
          statementLines={p.lines}
          plan={p}
          payees={[{ id: 1, name: "Maple Deli" } as Payee]}
          accounts={accountsList}
          choices={{
            a: payee("Maple Deli"),
            b: payee("Maple Deli"),
            c: payee("Maple Deli"),
            d: payee("Unknown Kiosk"),
          }}
        />,
      );
      const notes = [1, 2, 3, 4].map((n) => {
        const id = screen.getByLabelText(`Payee for line ${n}`).getAttribute("aria-describedby");
        return id === null ? null : document.getElementById(id)?.textContent;
      });
      expect(notes).toEqual([
        "MatchedStatement: MAPLE DELI 77",
        "RememberedStatement: MPL 4",
        null,
        "New payee",
      ]);
    });

    it("searches payees by name only", async () => {
      const user = userEvent.setup();
      const p = plan([
        planLine("a", {
          payee_match: {
            kind: "none",
            payee_id: null,
            name: null,
            candidates: [{ payee_id: 3, name: "Gusto Grill", score: 0.5 }],
          },
        }),
      ]);
      function Harness() {
        const [payee, setPayee] = React.useState("");
        return (
          <StatementLinesTable
            {...common}
            statementLines={p.lines}
            plan={p}
            payees={["Maple Deli", "Paysley Florist", "Gusto Grill"].map(
              (name, i) => ({ id: i + 1, name }) as Payee,
            )}
            accounts={accountsList}
            choices={{ a: { action: "import", counterpart: "9", payee } }}
            onPayee={(_key, text) => setPayee(text)}
          />
        );
      }
      render(<Harness />);
      const field = screen.getByLabelText("Payee for line 1");
      const options = () =>
        within(screen.getByRole("listbox"))
          .queryAllByRole("option")
          .map((o) => o.textContent);
      await user.type(field, "pay");
      expect(options()).toEqual(["Paysley Florist", "Create “pay”"]);
      await user.clear(field);
      await user.type(field, "suggest");
      expect(options()).toEqual(["Create “suggest”"]);
    });

    it("builds the category list once, not once per line", () => {
      const list = [...accountsList];
      const filter = vi.spyOn(list, "filter");
      const p = plan(Array.from({ length: 200 }, (_, i) => planLine(`k${i}`)));
      const choices = Object.fromEntries(
        p.lines.map((l) => [
          l.line_key,
          { action: "import" as const, counterpart: "9", payee: "x" },
        ]),
      );
      const props = { ...common, statementLines: p.lines, plan: p, accounts: list };
      const { rerender } = render(<StatementLinesTable {...props} choices={choices} />);
      expect(screen.getAllByLabelText(/^Category for line/)).toHaveLength(200);
      const calls = filter.mock.calls.length;
      // One pass per account type.
      expect(calls).toBeLessThanOrEqual(5);
      rerender(
        <StatementLinesTable
          {...props}
          choices={{ ...choices, k0: { ...choices.k0, payee: "y" } }}
        />,
      );
      expect(filter.mock.calls.length).toBe(calls);
    });

    it("puts the full account name in the select title", () => {
      renderHint("uncategorized", "11");
      expect(screen.getByLabelText("Category for line 1").getAttribute("title")).toBe("Groceries");
    });
  });
});
