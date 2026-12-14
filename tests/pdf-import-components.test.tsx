// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AccountStatement,
  PdfGateResult,
  PdfImportRun,
  PdfPageSummaryRow,
  PdfReviewReadiness,
  PdfSetupMessage,
} from "../src/core";
import { PdfImportPanel } from "../src/pages/statements/pdf-import/PdfImportPanel";
import { PdfPageSummary } from "../src/pages/statements/pdf-import/PdfPageSummary";
import { PdfSetupHelp } from "../src/pages/statements/pdf-import/PdfSetupHelp";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const STATEMENT: AccountStatement = {
  key: null,
  currency: "USD",
  period_start: "2026-11-01",
  period_end: "2026-11-30",
  opening_balance: { amount_cents: 200000, date: "2026-11-01" },
  ledger_balance: { amount_cents: 408000, date: "2026-11-30" },
  lines: [
    {
      line_key: "a",
      date: "2026-11-02",
      amount_cents: 208000,
      payee: "Deposit",
      memo: null,
      check_number: null,
      raw: "Deposit 2080.00",
    },
  ],
  unparsed: [],
};

const GATE: PdfGateResult = {
  ok: false,
  checks: [
    { id: "balance_equation", ok: true, detail: "2000.00 + 2080.00 = 4080.00" },
    { id: "coverage", ok: false, detail: "1 item not read" },
  ],
};

const PAGES: PdfPageSummaryRow[] = [
  { page: 1, lines: 1, unread: 0, kind_label: "bank", kind_mismatch: false },
  { page: 2, lines: 0, unread: 0, kind_label: "bank", kind_mismatch: false },
  { page: 4, lines: 3, unread: 1, kind_label: "card", kind_mismatch: true },
];

function makeRun(overrides: Partial<PdfImportRun> = {}): PdfImportRun {
  return {
    outcome: {
      status: "gate_failed",
      statement: STATEMENT,
      layout: null,
      fingerprint: "fp",
      content_hash: "hash",
      method: "vision",
      gate: GATE,
      unparsed: [],
      message: "The statement did not pass every check.",
    },
    vision: null,
    kind: "bank",
    page_summary: null,
    steps: [],
    ...overrides,
  };
}

type PanelProps = React.ComponentProps<typeof PdfImportPanel>;

function renderPanel(props: Partial<PanelProps> = {}) {
  const onReadAgain = vi.fn();
  const view = render(
    <PdfImportPanel
      run={makeRun()}
      methodLabel="Vision"
      readiness={{ level: "ready" }}
      busy={false}
      error={null}
      canReadAgain
      onReadAgain={onReadAgain}
      {...props}
    />,
  );
  return { ...view, onReadAgain };
}

function button(name: string): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

describe("PdfImportPanel readiness line", () => {
  it("says all checks passed when ready", () => {
    renderPanel({ readiness: { level: "ready" } });
    expect(screen.getByText("All checks passed.")).toBeTruthy();
  });

  it("lists warnings under the review-and-import line", () => {
    renderPanel({
      readiness: { level: "warnings", warnings: ["Coverage: 1 item not read", "Period unknown"] },
    });
    const line = screen.getByText("You can review and import. Check these first:");
    const block = line.parentElement as HTMLElement;
    expect(within(block).getByText("Coverage: 1 item not read")).toBeTruthy();
    expect(within(block).getByText("Period unknown")).toBeTruthy();
    expect(screen.queryByText("All checks passed.")).toBeNull();
  });

  it("asks for a line-by-line check when confirmation is needed", () => {
    renderPanel({
      readiness: { level: "needs_confirmation", reasons: ["The balance equation failed"] },
    });
    const line = screen.getByText(
      "Some checks failed or a balance is missing, so check each line against your statement before importing.",
    );
    expect(
      within(line.parentElement as HTMLElement).getByText("The balance equation failed"),
    ).toBeTruthy();
  });

  it("shows the reason when blocked", () => {
    renderPanel({ run: null, readiness: { level: "blocked", reason: "No statement was read." } });
    expect(screen.getByText("No statement was read.")).toBeTruthy();
    expect(screen.queryByText("All checks passed.")).toBeNull();
  });

  it("renders model text as plain text, never HTML", () => {
    const readiness: PdfReviewReadiness = {
      level: "warnings",
      warnings: ["<b>bold</b> <img src=x onerror=alert(1)>"],
    };
    const { container } = renderPanel({
      readiness,
      error: "<i>bad</i>",
      run: makeRun({
        outcome: {
          ...makeRun().outcome,
          gate: { ok: false, checks: [{ id: "coverage", ok: false, detail: "<em>x</em>" }] },
        } as PdfImportRun["outcome"],
      }),
    });
    expect(container.querySelector("b, img, i, em")).toBeNull();
    expect(screen.getByText("<b>bold</b> <img src=x onerror=alert(1)>")).toBeTruthy();
    expect(screen.getByText("<i>bad</i>")).toBeTruthy();
  });
});

describe("PdfImportPanel content", () => {
  it("shows method, checks with hidden Passed/Failed, period, balances and lines", () => {
    renderPanel();
    expect(screen.getByText("Vision")).toBeTruthy();
    const checks = screen.getByRole("list", { name: "Balance checks" });
    const items = within(checks).getAllByRole("listitem");
    expect(items[0].textContent).toBe("✓Passed Balance equation: 2000.00 + 2080.00 = 4080.00");
    expect(items[1].textContent).toBe("✗Failed Coverage: 1 item not read");
    expect(screen.getByText("2026-11-01 – 2026-11-30")).toBeTruthy();
    expect(screen.getByText("Opening balance").nextElementSibling?.textContent).toMatch(
      /2,000\.00/,
    );
    expect(screen.getByText("Closing balance").nextElementSibling?.textContent).toMatch(
      /4,080\.00/,
    );
    expect(screen.getByText("Parsed lines").nextElementSibling?.textContent).toBe("1");
  });

  it("shows the page summary only when the run has one", () => {
    renderPanel();
    expect(screen.queryByRole("table", { name: "Lines per page" })).toBeNull();
    cleanup();
    renderPanel({ run: makeRun({ page_summary: PAGES }) });
    expect(screen.getByRole("table", { name: "Lines per page" })).toBeTruthy();
  });

  it("renders setup help, the error alert and the save-layout checkbox when given", () => {
    const onChange = vi.fn();
    renderPanel({
      setupHelp: <p>Setup help here</p>,
      error: "Reading failed",
      saveLayout: { checked: false, onChange },
    });
    expect(screen.getByText("Setup help here")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Reading failed");
    fireEvent.click(screen.getByLabelText("Save this layout for future statements"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("shows spinner status and elapsed time while busy", () => {
    vi.useFakeTimers();
    renderPanel({ busy: true, statusText: "Reading page 2 of 5" });
    expect(screen.getByRole("status").textContent).toBe("Reading page 2 of 5");
    expect(screen.getByText(/· 0:00/)).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect(screen.getByText(/· 1:05/)).toBeTruthy();
  });
});

describe("PdfImportPanel actions", () => {
  it("enables Read again when idle and allowed, and calls onReadAgain", () => {
    const { onReadAgain } = renderPanel();
    expect(button("Read again").disabled).toBe(false);
    fireEvent.click(button("Read again"));
    expect(onReadAgain).toHaveBeenCalledTimes(1);
  });

  it("disables Read again while busy", () => {
    renderPanel({ busy: true });
    expect(button("Read again").disabled).toBe(true);
  });

  it("disables Read again when it cannot read again", () => {
    renderPanel({ canReadAgain: false });
    expect(button("Read again").disabled).toBe(true);
  });

  it("shows Cancel only while busy and only when onCancel is given", () => {
    const onCancel = vi.fn();
    renderPanel({ busy: false, onCancel });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    cleanup();
    renderPanel({ busy: true });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    cleanup();
    renderPanel({ busy: true, onCancel });
    fireEvent.click(button("Cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("never shows the old retry labels", () => {
    const states: Array<Partial<PanelProps>> = [
      {},
      { busy: true, onCancel: () => undefined },
      { run: null, readiness: { level: "blocked", reason: "Nothing read." } },
      { readiness: { level: "needs_confirmation", reasons: ["Balance missing"] } },
      { run: makeRun({ page_summary: PAGES }), error: "Failed" },
    ];
    for (const state of states) {
      renderPanel(state);
      expect(document.body.textContent).not.toMatch(
        /Try OCR|Learn layout with AI|Try vision model/,
      );
      cleanup();
    }
  });
});

const MESSAGE: PdfSetupMessage = {
  title: "The chosen model is not installed",
  body: "Install it with Ollama, then check again.",
  command: "ollama pull qwen3.5:9b",
  open_settings: true,
};

function renderHelp(props: Partial<React.ComponentProps<typeof PdfSetupHelp>> = {}) {
  const onCheckAgain = vi.fn();
  render(
    <PdfSetupHelp message={MESSAGE} onCheckAgain={onCheckAgain} checking={false} {...props} />,
  );
  return { onCheckAgain };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("PdfSetupHelp", () => {
  it("shows title, body and the command in a code block", () => {
    renderHelp();
    expect(screen.getByText(MESSAGE.title)).toBeTruthy();
    expect(screen.getByText(MESSAGE.body)).toBeTruthy();
    expect(screen.getByText(MESSAGE.command as string).tagName).toBe("CODE");
  });

  it("copies the command and shows Copied for a moment", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderHelp();
    fireEvent.click(button("Copy"));
    await flush();
    expect(writeText).toHaveBeenCalledWith("ollama pull qwen3.5:9b");
    expect(screen.getByText("Copied")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByText("Copied")).toBeNull();
  });

  it("shows Copy failed when the clipboard rejects, without throwing", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderHelp();
    fireEvent.click(button("Copy"));
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Copy failed")).toBeTruthy();
    expect(screen.queryByText("Copied")).toBeNull();
  });

  it("shows Copy failed when there is no clipboard at all", async () => {
    vi.stubGlobal("navigator", {});
    renderHelp();
    fireEvent.click(button("Copy"));
    await flush();
    expect(screen.getByText("Copy failed")).toBeTruthy();
  });

  it("hides the command row when there is no command", () => {
    renderHelp({ message: { ...MESSAGE, command: null } });
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("shows Open AI settings only when the message asks and a handler is given", () => {
    const onOpenSettings = vi.fn();
    renderHelp({ onOpenSettings });
    fireEvent.click(button("Open AI settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    cleanup();
    renderHelp();
    expect(screen.queryByRole("button", { name: "Open AI settings" })).toBeNull();
    cleanup();
    renderHelp({ onOpenSettings, message: { ...MESSAGE, open_settings: false } });
    expect(screen.queryByRole("button", { name: "Open AI settings" })).toBeNull();
  });

  it("calls onCheckAgain, and disables Check again while checking", () => {
    const { onCheckAgain } = renderHelp();
    fireEvent.click(button("Check again"));
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
    cleanup();
    renderHelp({ checking: true });
    expect(button("Check again").disabled).toBe(true);
  });
});

describe("PdfPageSummary", () => {
  it("lists pages with Page, Lines, Not read and Label columns", () => {
    render(<PdfPageSummary rows={PAGES} kind="bank" />);
    const table = screen.getByRole("table", { name: "Lines per page" });
    expect(screen.getByRole("heading", { name: "Lines per page" })).toBeTruthy();
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual(["Page", "Lines", "Not read", "Label"]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual(["1", "2", "4"]);
  });

  it("marks a page with nothing read, and only that page", () => {
    render(<PdfPageSummary rows={PAGES} kind="bank" />);
    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows[1].textContent).toContain("nothing read");
    expect(rows[0].textContent).not.toContain("nothing read");
    expect(rows[2].textContent).not.toContain("nothing read");
  });

  it("does not mark a page with only unread items as nothing read", () => {
    render(
      <PdfPageSummary
        rows={[{ page: 3, lines: 0, unread: 2, kind_label: "bank", kind_mismatch: false }]}
        kind="bank"
      />,
    );
    expect(screen.queryByText("nothing read")).toBeNull();
  });

  it("shows a label mismatch as labelled <label>, read as <kind>", () => {
    render(<PdfPageSummary rows={PAGES} kind="bank" />);
    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    const labels = rows.map((r) => within(r).getAllByRole("cell")[3].textContent);
    expect(labels[0]).toBe("bank");
    expect(labels[2]).toBe("labelled card, read as bank");
  });
});
