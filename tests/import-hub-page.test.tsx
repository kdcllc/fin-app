// @vitest-environment jsdom
/**
 * The one Import page (goal one-import-screen, task 04): Choose file, detection with Not right?,
 * one step bar driven by the embedded importer, the importer of the detected kind, and the
 * statement import history. The importers and the history are stubs that record their props.
 * Every path and file below is invented.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  IMPORT_PICKER_EXTENSIONS,
  type Database,
  type ImportDetector,
  type ImportFileSniff,
  type Repositories,
} from "../src/core";
import type { ModuleImporter } from "../src/modules/types";
import type { EmbeddedImporterProps } from "../src/pages/import-hub/embedded";

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
const seen = vi.hoisted(() => ({
  props: {} as Record<string, Record<string, unknown>>,
  mounts: {} as Record<string, number>,
  historyKeys: [] as number[],
}));

vi.mock("@tauri-apps/plugin-dialog", () => dialog);

/** When set, the installed-modules check reports this state instead of the real one. */
const installedGate = vi.hoisted(() => ({
  state: null as { installedIds: ReadonlySet<string>; loaded: boolean } | null,
  listeners: new Set<() => void>(),
  set(state: { installedIds: ReadonlySet<string>; loaded: boolean } | null) {
    this.state = state;
    for (const listener of [...this.listeners]) listener();
  },
}));
vi.mock("../src/modules/use-installed-modules", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/use-installed-modules")>();
  return {
    ...actual,
    useInstalledModules: (...args: Parameters<typeof actual.useInstalledModules>) => {
      const real = actual.useInstalledModules(...args);
      const [, bump] = React.useReducer((n: number) => n + 1, 0);
      React.useEffect(() => {
        installedGate.listeners.add(bump);
        return () => {
          installedGate.listeners.delete(bump);
        };
      }, []);
      return installedGate.state === null ? real : { ...real, ...installedGate.state };
    },
  };
});
vi.mock("../src/modules/investments/InvestmentImportReview", () => ({
  InvestmentImportReview: () => <section aria-label="Investments review" />,
}));

function importerStub(name: string) {
  return function Stub(props: Record<string, unknown>) {
    const embedded = (props.embedded ?? props) as EmbeddedImporterProps;
    seen.props[name] = props;
    React.useEffect(() => {
      seen.mounts[name] = (seen.mounts[name] ?? 0) + 1;
    }, []);
    return (
      <section aria-label={`${name} importer`}>
        <p>{`${name} reads ${embedded.paths.join(", ")}`}</p>
        <button type="button" onClick={() => embedded.onStageChange("review")}>
          Report review
        </button>
        <button type="button" onClick={() => embedded.onStageChange("done")}>
          Report done
        </button>
        <button type="button" onClick={() => embedded.onBusyChange?.(true)}>
          Start busy
        </button>
        <button type="button" onClick={() => embedded.onBusyChange?.(false)}>
          Stop busy
        </button>
      </section>
    );
  };
}

vi.mock("../src/pages/StatementsPage", () => ({ StatementsPage: importerStub("Statement") }));
vi.mock("../src/pages/ImportPage", () => ({ ImportPage: importerStub("Workbook") }));
vi.mock("../src/pages/QuickBooksPage", () => ({ QuickBooksPage: importerStub("QuickBooks") }));
vi.mock("../src/pages/gnucash/GnuCashImportPanel", () => ({
  GnuCashImportPanel: importerStub("GnuCash"),
}));
vi.mock("../src/pages/statements/StatementImportHistory", () => ({
  StatementImportHistory: (props: { refreshKey?: number }) => {
    seen.historyKeys.push(props.refreshKey ?? 0);
    return (
      <section aria-label="Import history">{`history round ${props.refreshKey ?? 0}`}</section>
    );
  },
}));

import { ImportHubPage } from "../src/pages/import-hub/ImportHubPage";
import { useImportHub } from "../src/pages/import-hub/use-import-hub";
import {
  StatementOverview,
  type StatementOverviewProps,
} from "../src/pages/statements/StatementOverview";

const repos = { marker: "repos" } as unknown as Repositories;
const db = { marker: "db" } as unknown as Database;
const SQLITE_HEAD = new TextEncoder().encode("SQLite format 3\0invented");

/** Invented sniff results by file name. */
async function fakeSniff(path: string): Promise<ImportFileSniff> {
  if (path.endsWith(".gnucash")) {
    return { name: path, headBytes: SQLITE_HEAD, quickbooksDetected: null, textHead: null };
  }
  if (path.endsWith("journal.csv")) {
    return { name: path, headBytes: null, quickbooksDetected: "journal", textHead: null };
  }
  return { name: path, headBytes: null, quickbooksDetected: null, textHead: null };
}

beforeEach(() => {
  dialog.open.mockReset();
  for (const key of Object.keys(seen.props)) delete seen.props[key];
  for (const key of Object.keys(seen.mounts)) delete seen.mounts[key];
  seen.historyKeys.length = 0;
  installedGate.set(null);
});

afterEach(cleanup);

function renderHub(
  picks: string[][],
  extra: Partial<React.ComponentProps<typeof ImportHubPage>> = {},
) {
  const queue = [...picks];
  const sniff = vi.fn(fakeSniff);
  const onBusyChange = vi.fn();
  render(
    <ImportHubPage
      repos={repos}
      db={db}
      onBusyChange={onBusyChange}
      pickPaths={async () => queue.shift() ?? null}
      sniff={sniff}
      {...extra}
    />,
  );
  return { user: userEvent.setup(), sniff, onBusyChange };
}

function currentStep(): string {
  const steps = within(screen.getByRole("navigation", { name: "Import progress" }));
  const current = steps.getAllByRole("listitem").filter((li) => li.getAttribute("aria-current"));
  expect(current).toHaveLength(1);
  return current[0].textContent ?? "";
}

describe("Import page", () => {
  it("shows the header, the help link and the first step before a file is chosen", () => {
    renderHub([]);
    expect(screen.getByRole("heading", { level: 1, name: "Import" })).toBeTruthy();
    expect(
      screen.getByText(
        "Choose a file. fin-app works out what it is and shows you everything before it's saved.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Help: Importing your data" })).toBeTruthy();
    expect(currentStep()).toBe("1Choose file");
    expect(screen.queryByRole("region", { name: /importer$/ })).toBeNull();
    expect(screen.getByRole("region", { name: "Import history" })).toBeTruthy();
  });

  it("a PDF is a bank statement and mounts the statement importer", async () => {
    const { user, sniff } = renderHub([["/invented/march.pdf"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(await screen.findByText("Bank statement · PDF · march.pdf")).toBeTruthy();
    expect(sniff).toHaveBeenCalledWith("/invented/march.pdf");
    expect(screen.getByText("Statement reads /invented/march.pdf")).toBeTruthy();
    expect((seen.props.Statement.embedded as EmbeddedImporterProps).paths).toEqual([
      "/invented/march.pdf",
    ]);
    expect(seen.props.Statement.repos).toBe(repos);
    expect(screen.queryByRole("button", { name: /Not right\?/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose another file" })).toBeTruthy();
    expect(currentStep()).toBe("2Check");
  });

  it("a QuickBooks journal CSV offers Bank statement under Not right? and re-mounts with the same path", async () => {
    const { user } = renderHub([["/invented/journal.csv"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(await screen.findByText("QuickBooks export · CSV · journal.csv")).toBeTruthy();
    expect(seen.mounts.QuickBooks).toBe(1);

    await user.click(screen.getByRole("button", { name: /Not right\?/ }));
    const menu = screen.getByRole("menu", { name: "Not right?" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Bank statement"]);
    await user.click(within(menu).getByRole("menuitem", { name: "Bank statement" }));

    expect(screen.getByText("Bank statement · CSV · journal.csv")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "QuickBooks importer" })).toBeNull();
    expect(screen.getByText("Statement reads /invented/journal.csv")).toBeTruthy();
    expect(seen.mounts.Statement).toBe(1);

    await user.click(screen.getByRole("button", { name: /Not right\?/ }));
    expect(
      within(screen.getByRole("menu", { name: "Not right?" }))
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["QuickBooks export"]);
  });

  it("several QuickBooks files are read together", async () => {
    const { user } = renderHub([["/invented/journal.csv", "/invented/lists.iif"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(await screen.findByText("QuickBooks export · 2 files")).toBeTruthy();
    expect((seen.props.QuickBooks.embedded as EmbeddedImporterProps).paths).toEqual([
      "/invented/journal.csv",
      "/invented/lists.iif",
    ]);
  });

  it("two PDFs ask for one file at a time and mount no importer", async () => {
    const { user } = renderHub([["/invented/a.pdf", "/invented/b.pdf"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(
      await screen.findByText(
        "Choose one file at a time. Only QuickBooks exports can be picked together.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("region", { name: /importer$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Not right\?/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose another file" })).toBeTruthy();
    expect(currentStep()).toBe("1Choose file");
  });

  it("an .exe shows why it cannot be imported and mounts no importer", async () => {
    const { user } = renderHub([["/invented/setup.exe"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(await screen.findByText(/^fin-app can't import \.exe files\./)).toBeTruthy();
    expect(screen.queryByRole("region", { name: /importer$/ })).toBeNull();
  });

  it("a .gnucash book mounts the GnuCash panel with the book and the page opener", async () => {
    const onOpenPage = vi.fn();
    const { user } = renderHub([["/invented/ledger.gnucash"]], { onOpenPage });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(await screen.findByText("GnuCash book · SQLite · ledger.gnucash")).toBeTruthy();
    expect(seen.props.GnuCash.paths).toEqual(["/invented/ledger.gnucash"]);
    expect(seen.props.GnuCash.db).toBe(db);
    expect(seen.props.GnuCash.onOpenPage).toBe(onOpenPage);
  });

  it("an Excel workbook mounts the workbook importer", async () => {
    const { user } = renderHub([["/invented/bills.xlsx"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(
      await screen.findByText("Excel bills workbook · Excel workbook · bills.xlsx"),
    ).toBeTruthy();
    expect(seen.mounts.Workbook).toBe(1);
  });

  it("the importer's stage moves the step bar, and Done refreshes the history", async () => {
    const { user } = renderHub([["/invented/march.ofx"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("Bank statement · OFX · march.ofx");
    const before = seen.historyKeys[seen.historyKeys.length - 1];

    await user.click(screen.getByRole("button", { name: "Report review" }));
    expect(currentStep()).toBe("3Review");
    expect(seen.historyKeys[seen.historyKeys.length - 1]).toBe(before);

    await user.click(screen.getByRole("button", { name: "Report done" }));
    expect(currentStep()).toBe("4Done");
    expect(seen.historyKeys[seen.historyKeys.length - 1]).toBe(before + 1);
  });

  it("a blocked statement at Review shows no step past Review, its own message under the bar", async () => {
    const { user } = renderHub([["/invented/scan.pdf"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("Bank statement · PDF · scan.pdf");
    await user.click(screen.getByRole("button", { name: "Report review" }));
    const items = within(screen.getByRole("navigation", { name: "Import progress" })).getAllByRole(
      "listitem",
    );
    expect(items[2].getAttribute("aria-current")).toBe("step");
    expect(items[3].textContent).toBe("4Done");
    const bar = screen.getByRole("navigation", { name: "Import progress" });
    const importer = screen.getByRole("region", { name: "Statement importer" });
    expect(bar.compareDocumentPosition(importer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("holds Choose another file and Not right? while the importer is busy, and says why", async () => {
    const { user, onBusyChange } = renderHub([["/invented/journal.csv"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("QuickBooks export · CSV · journal.csv");

    await user.click(screen.getByRole("button", { name: "Start busy" }));
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    const another = screen.getByRole("button", {
      name: "Choose another file",
    }) as HTMLButtonElement;
    const notRight = screen.getByRole("button", { name: /Not right\?/ }) as HTMLButtonElement;
    expect(another.disabled).toBe(true);
    expect(notRight.disabled).toBe(true);
    const reason = "Wait until the import that is running finishes.";
    for (const button of [another, notRight]) {
      const id = button.getAttribute("aria-describedby");
      expect(id).not.toBeNull();
      expect(document.getElementById(id ?? "")?.textContent).toBe(reason);
    }

    await user.click(screen.getByRole("button", { name: "Stop busy" }));
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(
      (screen.getByRole("button", { name: "Choose another file" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(screen.queryByText(reason)).toBeNull();
  });

  it("Choose another file starts again with a fresh importer", async () => {
    const { user } = renderHub([["/invented/march.pdf"], ["/invented/april.pdf"]]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("Bank statement · PDF · march.pdf");
    await user.click(screen.getByRole("button", { name: "Report review" }));
    await user.click(screen.getByRole("button", { name: "Choose another file" }));
    expect(await screen.findByText("Bank statement · PDF · april.pdf")).toBeTruthy();
    expect(seen.mounts.Statement).toBe(2);
    expect(currentStep()).toBe("2Check");
  });

  it("a cancelled picker changes nothing", async () => {
    const { user, sniff } = renderHub([]);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(sniff).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Choose file" })).toBeTruthy();
  });

  it("opens the Tauri picker for several files with every import extension", async () => {
    dialog.open.mockResolvedValue(null);
    render(<ImportHubPage repos={repos} db={db} sniff={fakeSniff} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    expect(dialog.open).toHaveBeenCalledTimes(1);
    const options = dialog.open.mock.calls[0][0] as {
      multiple: boolean;
      filters: Array<{ extensions: string[] }>;
    };
    expect(options.multiple).toBe(true);
    expect(options.filters).toHaveLength(1);
    expect(options.filters[0].extensions).toEqual([...IMPORT_PICKER_EXTENSIONS]);
  });

  it("passes injection props through to the embedded importer", async () => {
    const readFile = vi.fn();
    const { user } = renderHub([["/invented/march.pdf"]], { statementsProps: { readFile } });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("Bank statement · PDF · march.pdf");
    expect(seen.props.Statement.readFile).toBe(readFile);
  });
});

describe("module importers on the Import page", () => {
  const sample: ModuleImporter = {
    id: "sample-mod",
    label: "Sample module",
    detect: (s) =>
      s.name.endsWith("sample.ofx")
        ? "primary"
        : s.name.endsWith(".gnucash")
          ? "alternative"
          : null,
    Review: (props) => (
      <section aria-label="Sample review">
        <p>{`reads ${props.paths.join(", ")}`}</p>
        <button type="button" onClick={() => props.onStage("review")}>
          Module to review
        </button>
        <button type="button" onClick={() => props.onDone("done")}>
          Module done
        </button>
        <button type="button" onClick={() => props.onOpenPage("sample-page")}>
          Module open page
        </button>
      </section>
    ),
  };

  it("a primary module importer is the detected kind and the core kind moves under Not right?", async () => {
    const onOpenPage = vi.fn();
    const { user } = renderHub([["/samples/sample.ofx"]], {
      moduleImporters: [sample],
      onOpenPage,
    });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("Sample module · OFX · sample.ofx");
    expect(screen.getByRole("region", { name: "Sample review" })).toBeTruthy();
    expect(currentStep()).toBe("2Check");
    await user.click(screen.getByRole("button", { name: "Module to review" }));
    expect(currentStep()).toBe("3Review");
    await user.click(screen.getByRole("button", { name: "Module open page" }));
    expect(onOpenPage).toHaveBeenCalledWith("sample-page");
    await user.click(screen.getByRole("button", { name: "Module done" }));
    expect(currentStep()).toBe("4Done");
    await user.click(screen.getByRole("button", { name: "Not right?" }));
    await user.click(await screen.findByRole("menuitem", { name: "Bank statement" }));
    expect(await screen.findByRole("region", { name: "Statement importer" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Sample review" })).toBeNull();
  });

  it("an alternative module importer is offered under Not right? by its own label", async () => {
    const { user } = renderHub([["/samples/book.gnucash"]], { moduleImporters: [sample] });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByRole("region", { name: "GnuCash importer" });
    await user.click(screen.getByRole("button", { name: "Not right?" }));
    await user.click(await screen.findByRole("menuitem", { name: "Sample module" }));
    expect(await screen.findByRole("region", { name: "Sample review" })).toBeTruthy();
  });

  it("with no module importers a file the module would claim is a plain statement", async () => {
    const { user } = renderHub([["/samples/sample.ofx"]], { moduleImporters: [] });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("Bank statement · OFX · sample.ofx");
    expect(screen.queryByRole("region", { name: "Sample review" })).toBeNull();
  });
});

describe("statement overview on the Import page", () => {
  const base: StatementOverviewProps = {
    fileName: "invented.ofx",
    changeDisabled: false,
    lineCount: 3,
    period: null,
    openingCents: null,
    closingCents: null,
    balance: null,
    attentionCount: 0,
    warnings: [],
    busy: null,
  };

  it("shows Change file… only when the host gives it a handler", async () => {
    const onChangeFile = vi.fn();
    const view = render(<StatementOverview {...base} onChangeFile={onChangeFile} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Change file…" }));
    expect(onChangeFile).toHaveBeenCalledTimes(1);
    view.rerender(<StatementOverview {...base} />);
    expect(screen.getByText("invented.ofx")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change file…" })).toBeNull();
  });
});

describe("Import page hub (stable-0-58 task 07)", () => {
  it("E16: a file chosen before the installed modules load waits for them, so the module importer is not skipped", async () => {
    const claim: ImportDetector = {
      id: "sample-mod",
      label: "Sample module",
      detect: () => "primary",
    };
    const sniff = vi.fn(fakeSniff);
    const { result, rerender } = renderHook(
      (props: { detectors: readonly ImportDetector[]; detectorsReady: boolean }) =>
        useImportHub({ pickPaths: async () => ["/invented/trades.ofx"], sniff, ...props }),
      { initialProps: { detectors: [] as readonly ImportDetector[], detectorsReady: false } },
    );
    await act(async () => {
      void result.current.choose();
    });
    await waitFor(() => expect(sniff).toHaveBeenCalledTimes(1));
    // Still waiting: nothing was decided with an empty list of importers.
    expect(result.current.detection).toBeNull();
    expect(result.current.reading).toBe(true);

    rerender({ detectors: [claim], detectorsReady: true });
    await waitFor(() => expect(result.current.moduleId).toBe("sample-mod"));
    expect(result.current.kind).toBe("module");
    expect(result.current.reading).toBe(false);
  });

  it("E16: the page holds a file until the installed-modules check resolves, then picks the module importer", async () => {
    installedGate.set({ installedIds: new Set(), loaded: false });
    const sniff = async (path: string): Promise<ImportFileSniff> => ({
      name: path,
      headBytes: null,
      quickbooksDetected: null,
      textHead: "Symbol,Quantity,Action\nAAA,1,Buy\n",
    });
    const { user } = renderHub([["/invented/trades.csv"]], { sniff });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    // The check is still pending: nothing is decided, and the core kind is not chosen.
    await waitFor(() => expect(screen.getAllByText("Reading the file…").length).toBeGreaterThan(0));
    expect(screen.queryByText(/Bank statement/)).toBeNull();
    expect(screen.queryByRole("region", { name: "Statement importer" })).toBeNull();

    act(() => installedGate.set({ installedIds: new Set(["investments"]), loaded: true }));
    expect(await screen.findByRole("region", { name: "Investments review" })).toBeTruthy();
    expect(screen.getByText(/^Investments · CSV · trades\.csv/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Statement importer" })).toBeNull();
  });

  it("E16: with the modules already loaded a file is detected at once", async () => {
    const sniff = vi.fn(fakeSniff);
    const { result } = renderHook(() =>
      useImportHub({ pickPaths: async () => ["/invented/march.pdf"], sniff, detectors: [] }),
    );
    await act(async () => {
      await result.current.choose();
    });
    expect(result.current.kind).toBe("statement");
  });

  const sampleModule: ModuleImporter = {
    id: "busy-mod",
    label: "Busy module",
    detect: (s) => (s.name.endsWith("busy.ofx") ? "primary" : null),
    Review: (props) => (
      <section aria-label="Busy review">
        <p>{props.busy === true ? "review locked" : "review open"}</p>
        <button type="button" onClick={() => props.onBusyChange?.(true)}>
          Module start commit
        </button>
        <button type="button" onClick={() => props.onBusyChange?.(false)}>
          Module end commit
        </button>
      </section>
    ),
  };

  it("E18: a module's commit locks its review through busy and holds Choose another file", async () => {
    const { user, onBusyChange } = renderHub([["/samples/busy.ofx"]], {
      moduleImporters: [sampleModule],
    });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("review open");
    await user.click(screen.getByRole("button", { name: "Module start commit" }));
    expect(screen.getByText("review locked")).toBeTruthy();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    expect(
      (screen.getByRole("button", { name: "Choose another file" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Module end commit" }));
    expect(screen.getByText("review open")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Choose another file" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  /** Repos with one bank account for the statement card. */
  const accountRepos = {
    marker: "repos",
    ledger: {
      listAccounts: async () => [
        {
          id: 7,
          name: "Sample Checking",
          type: "ASSET",
          subtype: "bank",
          placeholder: false,
          archived: false,
          system_role: null,
        },
      ],
    },
  } as unknown as Repositories;

  it("SL-F19: the generic Choose file does not pass the statement card's account; Import transactions does", async () => {
    const { user } = renderHub([["/invented/march.pdf"], ["/invented/april.pdf"]], {
      repos: accountRepos,
    });
    await user.selectOptions(await screen.findByLabelText("Account"), "Sample Checking");
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    await screen.findByText("Bank statement · PDF · march.pdf");
    expect(seen.props.Statement.initialAccountId).toBeUndefined();

    cleanup();
    for (const key of Object.keys(seen.props)) delete seen.props[key];
    const again = renderHub([["/invented/april.pdf"]], { repos: accountRepos });
    await again.user.selectOptions(await screen.findByLabelText("Account"), "Sample Checking");
    await again.user.click(screen.getByRole("button", { name: "Import transactions" }));
    await screen.findByText("Bank statement · PDF · april.pdf");
    expect(seen.props.Statement.initialAccountId).toBe(7);
  });

  it("S7: the statement card names the formats per button, with no TXT on Import transactions", () => {
    renderHub([]);
    const text = screen.getByText(/Import transactions reads/).textContent ?? "";
    expect(text).toContain("Import transactions reads PDF, OFX, QFX or CSV.");
    expect(text).toContain("Store statement only keeps PDF, OFX, QFX, CSV or TXT.");
  });
});
