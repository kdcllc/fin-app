// @vitest-environment jsdom
/**
 * Statement library entry points (goal statement-library, task 04): the Imports hub statement card,
 * Reconcile's Attach statement, the Dashboard Statements card, Ask citations and the non-PDF view.
 * Every name, path and amount below is invented.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerAccount as Account } from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
const lib = vi.hoisted(() => ({
  storeStatementFile: vi.fn(),
  revealStatementFile: vi.fn(),
}));
const render_ = vi.hoisted(() => ({ renderPage: vi.fn() }));
const seen = vi.hoisted(() => ({ statementProps: {} as Record<string, unknown> }));

const ask = vi.hoisted(() => ({
  provider: null as unknown,
  settings: null as unknown,
}));

vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0.9.1",
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [
    {
      name: "qwen3.5:9b",
      digest: "d",
      sizeBytes: 6e9,
      capabilities: ["completion", "tools"],
      contextLength: null,
      parameterSize: "9B",
      quantization: "Q4_K_M",
      family: null,
      license: null,
      remote: false,
    },
  ],
  hardwareProfile: async () => ({
    os: "linux",
    arch: "x86_64",
    cpuModel: "Test CPU",
    physicalCores: 8,
    logicalCores: 16,
    totalRamBytes: 62 * 2 ** 30,
    cpuFeatures: [],
    gpus: [],
    primaryGpu: null,
  }),
  createOllamaProvider: () => ask.provider,
  createOllamaEmbedPort: () => ({ embed: async () => [[1, 0]] }),
  createReadonlySqlPort: () => null,
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: async () => ask.settings };
});
vi.mock("../src/statement-library", () => ({
  storeStatementFile: lib.storeStatementFile,
  revealStatementFile: lib.revealStatementFile,
  guessMonthForFile: vi.fn(),
  backfillImportedStatements: vi.fn(),
  indexPendingStatements: vi.fn(),
}));
vi.mock("../src/pdf-file", () => ({ tauriPdfPort: { renderPage: render_.renderPage } }));
vi.mock("../src/pages/StatementsPage", () => ({
  StatementsPage: (props: Record<string, unknown>) => {
    seen.statementProps = props;
    return <section aria-label="Statement importer" />;
  },
}));
vi.mock("../src/pages/ImportPage", () => ({ ImportPage: () => null }));
vi.mock("../src/pages/QuickBooksPage", () => ({ QuickBooksPage: () => null }));
vi.mock("../src/pages/gnucash/GnuCashImportPanel", () => ({ GnuCashImportPanel: () => null }));
vi.mock("../src/pages/statements/StatementImportHistory", () => ({
  StatementImportHistory: () => null,
}));
vi.mock("../src/pages/statement-library/AccountStatementsPanel", () => ({
  AccountStatementsPanel: (props: { account: { id: number; name: string } }) => (
    <section aria-label="Statements panel">{`Panel ${props.account.name} ${props.account.id}`}</section>
  ),
}));

import { ChatPage } from "../src/pages/ChatPage";
import { forgetChat } from "../src/pages/chat-session";
import { ImportHubPage } from "../src/pages/import-hub/ImportHubPage";
import { AttachStatement } from "../src/pages/import-hub/AttachStatement";
import { StatementFileViewer } from "../src/pages/import-hub/StatementFileViewer";
import { StatementsCard } from "../src/pages/dashboard/StatementsCard";
import { buildStatementRows } from "../src/pages/dashboard/statement-rows";
import { renderChatText } from "../src/pages/chat-render";
import { StatementCitationContext } from "../src/pages/import-hub/statement-citation-context";
import type { Database, ImportFileSniff } from "../src/core";

let t: TestDb;
let checking: Account;
const db = {} as unknown as Database;

async function sniff(path: string): Promise<ImportFileSniff> {
  return { name: path, headBytes: null, quickbooksDetected: null, textHead: null };
}

async function addFile(accountId: number, month: string | null, name: string, sha: string) {
  return (
    await t.repos.statementLibrary.add({
      accountId,
      periodMonth: month,
      archivedPath: `/invented/archive/${name}`,
      sha256: sha.repeat(64).slice(0, 64),
      originalName: name,
      source: "upload",
    })
  ).file;
}

beforeEach(async () => {
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  checking = await t.repos.ledger.insertAccount({
    name: "Checking Zed",
    type: "ASSET",
    subtype: "bank",
    parent_id: root!.id,
  });
  dialog.open.mockReset();
  lib.storeStatementFile.mockReset();
  render_.renderPage.mockReset();
  seen.statementProps = {};
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderHub(extra: Partial<React.ComponentProps<typeof ImportHubPage>> = {}) {
  render(
    <ImportHubPage
      repos={t.repos}
      db={db}
      pickPaths={async () => ["/invented/march.pdf"]}
      sniff={sniff}
      {...extra}
    />,
  );
  return userEvent.setup();
}

describe("Imports hub statement card", () => {
  it("leads with the statement card and disables its actions until an account is picked", async () => {
    renderHub();
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings[0]).toBe("Bank or card statement");
    expect(headings[1]).toBe("Other imports (spreadsheets, QuickBooks, GnuCash)");
    const importBtn = screen.getByRole("button", { name: "Import transactions" });
    expect((importBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Pick the account the statement belongs to first.")).toBeTruthy();
  });

  it("Import transactions runs the statement importer with the account preselected", async () => {
    const user = renderHub();
    await user.selectOptions(await screen.findByLabelText("Account"), String(checking.id));
    await user.click(screen.getByRole("button", { name: "Import transactions" }));
    expect(await screen.findByRole("region", { name: "Statement importer" })).toBeTruthy();
    expect(seen.statementProps.initialAccountId).toBe(checking.id);
  });

  it("Store statement only opens the account's statements panel", async () => {
    const user = renderHub();
    await user.selectOptions(await screen.findByLabelText("Account"), String(checking.id));
    await user.click(screen.getByRole("button", { name: "Store statement only" }));
    expect(await screen.findByText(`Panel Checking Zed ${checking.id}`)).toBeTruthy();
  });

  it("the statementAccountId param preselects the account", async () => {
    renderHub({ params: { statementAccountId: checking.id } });
    const select = (await screen.findByLabelText("Account")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe(String(checking.id)));
  });
});

describe("Reconcile Attach statement", () => {
  it("stores the file with the statement month and the balance in cents", async () => {
    lib.storeStatementFile.mockResolvedValue({ file: {}, deduplicated: false });
    const user = userEvent.setup();
    render(
      <AttachStatement
        repos={t.repos}
        account={{ id: checking.id, name: "Checking Zed" }}
        statementDate="2026-03-31"
        endingBalanceCents={123456}
        pickFile={async () => "/invented/mar.pdf"}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Attach statement" }));
    await waitFor(() => expect(lib.storeStatementFile).toHaveBeenCalledTimes(1));
    expect(lib.storeStatementFile.mock.calls[0][0]).toMatchObject({
      accountId: checking.id,
      sourcePath: "/invented/mar.pdf",
      month: "2026-03",
      endingBalanceCents: 123456,
    });
  });

  it("shows Statement on file for a month that has a stored file, and View opens it", async () => {
    await addFile(checking.id, "2026-03", "mar.ofx", "a");
    const user = userEvent.setup();
    render(
      <AttachStatement
        repos={t.repos}
        account={{ id: checking.id, name: "Checking Zed" }}
        statementDate="2026-03-15"
        endingBalanceCents={null}
        pickFile={async () => null}
      />,
    );
    expect(await screen.findByText("Statement on file")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "View" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    cleanup();
    render(
      <AttachStatement
        repos={t.repos}
        account={{ id: checking.id, name: "Checking Zed" }}
        statementDate="2026-04-15"
        endingBalanceCents={null}
      />,
    );
    await screen.findByRole("button", { name: "Attach statement" });
    expect(screen.queryByText("Statement on file")).toBeNull();
  });
});

describe("Dashboard Statements card", () => {
  it("counts the missing months of the last three completed ones", () => {
    const files = [
      { accountId: 1, periodMonth: "2026-05" },
      { accountId: 1, periodMonth: "2026-03" },
      { accountId: 2, periodMonth: "2026-05" },
      { accountId: 2, periodMonth: "2026-04" },
      { accountId: 2, periodMonth: "2026-03" },
    ] as never[];
    const rows = buildStatementRows(
      files,
      new Map([
        [1, "Beta"],
        [2, "Alpha"],
      ]),
      new Date(2026, 5, 10),
    );
    expect(rows).toEqual([
      { accountId: 2, name: "Alpha", latestMonth: "2026-05", missing: 0 },
      { accountId: 1, name: "Beta", latestMonth: "2026-05", missing: 1 },
    ]);
  });

  it("lists accounts with the latest month and missing count, and explains the empty state", async () => {
    const onUpload = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(
      <StatementsCard repos={t.repos} onUpload={onUpload} today={new Date(2026, 5, 10)} />,
    );
    expect(await screen.findByText("No statements stored yet")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Upload statements" }));
    expect(onUpload).toHaveBeenCalled();
    unmount();

    await addFile(checking.id, "2026-05", "may.pdf", "b");
    render(<StatementsCard repos={t.repos} today={new Date(2026, 5, 10)} />);
    const row = (await screen.findByText("Latest May 2026")).closest("li") as HTMLElement;
    expect(within(row).getByText("2 of last 3 months missing")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Open statements of Checking Zed" }));
    expect(await screen.findByText(`Panel Checking Zed ${checking.id}`)).toBeTruthy();
  });
});

describe("Dashboard Statements card accounts", () => {
  it("SL-F19: lists bank and card accounts only, not a file filed under an expense account", async () => {
    const expenseRoot = await t.repos.ledger.getSystemAccount("root_expense");
    const misc = await t.repos.ledger.insertAccount({
      name: "Misc Spending",
      type: "EXPENSE",
      parent_id: expenseRoot!.id,
    });
    await addFile(checking.id, "2026-05", "may.pdf", "b");
    await addFile(misc.id, "2026-05", "odd.pdf", "c");
    render(<StatementsCard repos={t.repos} today={new Date(2026, 5, 10)} />);
    const list = await screen.findByRole("list", { name: "Accounts with stored statements" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(
      within(list).getByRole("button", { name: "Open statements of Checking Zed" }),
    ).toBeTruthy();
    expect(within(list).queryByText("Misc Spending")).toBeNull();
  });

  it("buildStatementRows keeps only the accounts of `only`", () => {
    const files = [
      { accountId: 1, periodMonth: "2026-05" },
      { accountId: 2, periodMonth: "2026-05" },
    ] as never[];
    const rows = buildStatementRows(
      files,
      new Map([
        [1, "Beta"],
        [2, "Alpha"],
      ]),
      new Date(2026, 5, 10),
      new Set([1]),
    );
    expect(rows.map((r) => r.accountId)).toEqual([1]);
  });
});

describe("Ask citations", () => {
  it("renders a citation as a button that opens the preview at the cited page", async () => {
    const file = await addFile(checking.id, "2026-02", "feb.pdf", "c");
    render_.renderPage.mockResolvedValue(new Uint8Array([1]));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:invented");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const lookup = { get: (id: number) => t.repos.statementLibrary.get(id) };
    const user = userEvent.setup();
    render(
      <StatementCitationContext.Provider value={lookup}>
        {renderChatText(`See [statement:${file.id}#p3] and [statement:9999#p1].`)}
      </StatementCitationContext.Provider>,
    );
    const button = await screen.findByRole("button", { name: "Open feb.pdf, page 3" });
    expect(button.textContent).toBe("feb.pdf, p. 3");
    expect(await screen.findByText("(statement not found)")).toBeTruthy();
    await user.click(button);
    await waitFor(() =>
      expect(render_.renderPage).toHaveBeenCalledWith("/invented/archive/feb.pdf", 2, 110),
    );
  });

  it("leaves the token as text without a provider and never renders HTML", () => {
    const { container } = render(<div>{renderChatText("Look [statement:1#p2] <b>x</b>")}</div>);
    expect(container.textContent).toBe("Look [statement:1#p2] <b>x</b>");
    expect(container.querySelector("b")).toBeNull();
  });
});

describe("non-PDF statement files", () => {
  it("shows text in a pre and never renders a PDF page", async () => {
    const readFile = vi.fn(async () => new TextEncoder().encode("<b>OFXHEADER:100</b> invented"));
    render(
      <StatementFileViewer
        path="/invented/archive/mar.ofx"
        onClose={() => {}}
        readFile={readFile}
      />,
    );
    const pre = await screen.findByLabelText("Statement file text");
    expect(pre.tagName).toBe("PRE");
    expect(pre.textContent).toBe("<b>OFXHEADER:100</b> invented");
    expect(pre.querySelector("b")).toBeNull();
    expect(render_.renderPage).not.toHaveBeenCalled();
  });
});

describe("Ask statement search tool", () => {
  async function toolNames(embedModel: string | null): Promise<string[]> {
    forgetChat();
    const requests: { tools?: { name: string }[]; messages: { content: string }[] }[] = [];
    ask.provider = {
      chat: async (req: (typeof requests)[number]) => {
        requests.push(req);
        return { message: { role: "assistant", content: "Done." }, cancelled: false };
      },
      cancel: async () => {},
    };
    ask.settings = {
      baseUrl: "http://127.0.0.1:11434",
      primaryModel: "qwen3.5:9b",
      numCtx: 16384,
      sqlToolEnabled: false,
      embedModel,
    };
    const user = userEvent.setup();
    render(<ChatPage repos={t.repos} />);
    const input = (await screen.findByRole("textbox", {
      name: "Your question",
    })) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await user.type(input, "Hello there");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Done.");
    const req = requests[0];
    const names = (req.tools ?? []).map((x) => x.name);
    if (embedModel !== null) expect(req.messages[0].content).toContain("search_statements");
    return names;
  }

  it("offers search_statements only when an embed model is set", async () => {
    expect(await toolNames("nomic-embed-text")).toContain("search_statements");
    cleanup();
    expect(await toolNames(null)).not.toContain("search_statements");
  });
});
