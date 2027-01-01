// @vitest-environment jsdom
/**
 * Maintenance 0.36.1, task 04: UI follow-ups. Every test title carries the follow-up id it
 * guards (goal `maintenance-0.36.1`). Invented names and amounts only (CLAUDE.md rule 6).
 */
import React from "react";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  stageChangeSet,
  type ChangeItem,
  type LedgerAccount,
  type Repositories,
} from "../src/core";
import { ConfirmDialog, Spinner } from "../src/components";
import { EntityNewButton } from "../src/pages/entities/EntityNewButton";
import { StatementOverview } from "../src/pages/statements/StatementOverview";
import { ItemTable } from "../src/pages/proposals/ItemTable";
import { dependsOnRejected } from "../src/pages/proposals/chained";
import { parentOptionsFor } from "../src/pages/accounts/account-details-form";
import { resolveAccount, type AccountChoice } from "../src/pages/register/draft";
import { ChatMessages, type ChatMessagesProps } from "../src/pages/chat/ChatMessages";
import type { MessageView, ToolCallView } from "../src/pages/chat/chat-view";
import { TxfExportDialog } from "../src/pages/accounts/TxfExportDialog";
import type { PageId } from "../src/shell/pages";
import { BookReadOnlyContext } from "../src/book-access";
import { AccountChangesContext } from "../src/account-changes";
import type { LlmChatResult, LlmProvider, PdfPort, PdfTextDocument } from "../src/core";
import { AccountDetailsDialog } from "../src/pages/accounts/AccountDetailsDialog";
import { AccountsPage } from "../src/pages/AccountsPage";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { ImportPage } from "../src/pages/ImportPage";
import { StatementsPage } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  t.close();
});

// ---------------------------------------------------------------------------
// T@25: TXF dialog
// ---------------------------------------------------------------------------

async function seedTxfBook(): Promise<void> {
  const root = async (role: string) =>
    (await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [role]))[0]
      .id;
  const bank = (
    await t.db.execute(
      "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Sample Checking', 'ASSET', 'bank', ?)",
      [await root("root_asset")],
    )
  ).lastInsertId;
  const salary = (
    await t.db.execute(
      "INSERT INTO accounts (name, type, parent_id) VALUES ('Sample Salary', 'INCOME', ?)",
      [await root("root_income")],
    )
  ).lastInsertId;
  await t.db.execute(
    "INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (?, (SELECT id FROM tax_lines WHERE code = 'W2_WAGES'))",
    [salary],
  );
  for (const [date, cents] of [
    ["2025-01-10", -123400],
    ["2024-02-11", -50000],
  ] as const) {
    const tx = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", [date]);
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [tx.lastInsertId, salary, cents, tx.lastInsertId, bank, -cents],
    );
  }
}

describe("TXF export dialog (T@25)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T12:00:00") });
    await seedTxfBook();
  });

  it("T@25: a failed export's error clears when the year or the mode changes", async () => {
    const user = userEvent.setup();
    render(
      <TxfExportDialog
        repos={t.repos}
        onClose={() => {}}
        pickSavePath={vi.fn().mockResolvedValue("/tmp/out/x.txf")}
        writeFile={vi.fn().mockRejectedValue(new Error("disk full"))}
      />,
    );
    await screen.findByText("1 record");
    await user.click(screen.getByRole("button", { name: "Export" }));
    expect((await screen.findByRole("alert")).textContent).toContain("disk full");
    await user.selectOptions(screen.getByLabelText("Tax year"), "2024");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());

    await user.selectOptions(screen.getByLabelText("Tax year"), "2025");
    await screen.findByText("1 record");
    await user.click(screen.getByRole("button", { name: "Export" }));
    expect((await screen.findByRole("alert")).textContent).toContain("disk full");
    await user.click(screen.getByLabelText(/Detail/));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("T@25: the year and mode controls are disabled while the file is being written", async () => {
    const user = userEvent.setup();
    let finish: () => void = () => {};
    const writeFile = vi.fn(
      () =>
        new Promise<void>((done) => {
          finish = done;
        }),
    );
    render(
      <TxfExportDialog
        repos={t.repos}
        onClose={() => {}}
        pickSavePath={vi.fn().mockResolvedValue("/tmp/out/y.txf")}
        writeFile={writeFile}
      />,
    );
    await screen.findByText("1 record");
    await user.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(writeFile).toHaveBeenCalled());
    expect((screen.getByLabelText("Tax year") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Summary/) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Detail/) as HTMLInputElement).disabled).toBe(true);
    await act(async () => finish());
    await screen.findByText("Saved y.txf");
    expect((screen.getByLabelText("Tax year") as HTMLSelectElement).disabled).toBe(false);
    expect((screen.getByLabelText(/Detail/) as HTMLInputElement).disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// account-details small items
// ---------------------------------------------------------------------------

describe("Entities and account pickers (account-details)", () => {
  it("account-details F23: the New account button keeps its default tooltip on a writable book", () => {
    render(<EntityNewButton kind="account" onNew={() => {}} readOnly={false} />);
    expect(screen.getByRole("button", { name: "New account" }).getAttribute("title")).toBe(
      "New account",
    );
  });

  it("account-details F23: a read-only book shows the reason instead", () => {
    render(<EntityNewButton kind="account" onNew={() => {}} readOnly />);
    const button = screen.getByRole("button", { name: "New account" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toMatch(/read-only/i);
  });

  function account(over: Partial<LedgerAccount> & { id: number; name: string }): LedgerAccount {
    return {
      type: "ASSET",
      subtype: null,
      parent_id: 1,
      placeholder: false,
      system_role: null,
      last4: null,
      gnucash_guid: null,
      archived: false,
      ...over,
    };
  }

  it("account-details F16: a non-root placeholder folder is offered as a parent; archived is not", () => {
    const accounts = [
      account({ id: 1, name: "Assets", parent_id: null, placeholder: true }),
      account({ id: 2, name: "Sample Folder", placeholder: true }),
      account({ id: 3, name: "Sample Old Folder", placeholder: true, archived: true }),
      account({ id: 4, name: "Sample Savings" }),
    ];
    const names = parentOptionsFor(accounts, null, ["ASSET"]).map((a) => a.name);
    expect(names).toEqual(["Assets", "Sample Folder", "Sample Savings"]);
  });

  const choices: AccountChoice[] = [
    { id: 1, path: "Assets:Bank:Sample Checking", name: "Sample Checking", archived: false },
    { id: 2, path: "Expenses:Sample Food", name: "Sample Food", archived: false },
  ];

  it.each([
    ["Assets:Bank:Sample Checking"],
    ["Assets : Bank : Sample Checking"],
    ["assets: bank :sample checking"],
  ])("account-details F22: the register resolves the typed path %j", (text) => {
    expect(resolveAccount(text, choices)?.id).toBe(1);
  });

  it("account-details F22: the reported ' : ' form with spaced names resolves to the account", () => {
    const spaced: AccountChoice[] = [
      {
        id: 7,
        path: "Assets:Sample Bank:Sample Joint Checking",
        name: "Sample Joint Checking",
        archived: false,
      },
    ];
    expect(resolveAccount("Assets : Sample Bank : Sample Joint Checking", spaced)?.id).toBe(7);
  });

  it("account-details F22: a path that matches nothing still resolves to nothing", () => {
    expect(resolveAccount("Assets:Bank:Missing", choices)).toBeNull();
    expect(resolveAccount("Sample Food", choices)?.id).toBe(2);
  });

  it("account-details F18: the dark-theme border is not the faint #2f353f any more", () => {
    const tokens = readFileSync(resolve(__dirname, "../src/styles/tokens.css"), "utf8");
    const dark = [...tokens.matchAll(/--color-border:\s*(#[0-9a-f]{6});/gi)].map((m) => m[1]);
    expect(dark).toHaveLength(3);
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5]
        .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const surface = luminance("#1b1f26");
    // The two dark declarations (explicit dark theme, and the OS preference) differ from light.
    for (const hex of dark.slice(1)) {
      const ratio = (luminance(hex) + 0.05) / (surface + 0.05);
      expect(ratio).toBeGreaterThanOrEqual(1.8);
    }
  });
});

// ---------------------------------------------------------------------------
// llm-deferred: Spinner, Cancel, chained items
// ---------------------------------------------------------------------------

describe("Spinner and the reading status (llm-deferred F48 / F49)", () => {
  it("llm-deferred F48: a decorative Spinner is hidden from assistive technology", () => {
    const { container } = render(<Spinner decorative />);
    const spinner = container.querySelector(".ui-spinner") as HTMLElement;
    expect(spinner.getAttribute("aria-hidden")).toBe("true");
    expect(spinner.getAttribute("role")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("llm-deferred F48: the default Spinner still announces its label", () => {
    render(<Spinner label="Loading things" />);
    expect(screen.getByRole("status").textContent).toBe("Loading things");
  });

  function overview(onCancel?: () => void) {
    return render(
      <StatementOverview
        fileName="sample.pdf"
        changeDisabled={false}
        lineCount={null}
        period={null}
        openingCents={null}
        closingCents={null}
        balance={null}
        checkNote={null}
        attentionCount={0}
        warnings={[]}
        busy={{ text: "Reading the statement", elapsedSeconds: 3, onCancel }}
      />,
    );
  }

  it("llm-deferred F48: the reading status uses the shared decorative spinner", () => {
    const { container } = overview();
    const spinner = container.querySelector(".ui-spinner") as HTMLElement;
    expect(spinner.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Reading the statement");
  });

  it("llm-deferred F49: the Cancel button says what it cancels, and still cancels", async () => {
    const onCancel = vi.fn();
    overview(onCancel);
    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel reading statement" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });
});

function item(over: Partial<ChangeItem> & { id: number; seq: number }): ChangeItem {
  return {
    change_set_id: 1,
    kind: "recategorize_split",
    transaction_id: 10,
    split_index: 0,
    account_id: null,
    before: { account_id: 1 },
    after: { account_id: 2 },
    decision: "pending",
    applied: false,
    note: null,
    ...over,
  } as ChangeItem;
}

describe("Chained proposal items (llm-deferred F9)", () => {
  it("llm-deferred F9: an item after a rejected item on the same split depends on it", () => {
    const first = item({ id: 1, seq: 1, decision: "rejected" });
    const second = item({ id: 2, seq: 2, decision: "accepted" });
    expect(dependsOnRejected(second, [first, second])).toBe(true);
    expect(dependsOnRejected(first, [first, second])).toBe(false);
  });

  it("llm-deferred F9: items on another split or transaction, or an earlier accepted one, do not", () => {
    const rejected = item({ id: 1, seq: 1, decision: "rejected" });
    expect(
      dependsOnRejected(item({ id: 2, seq: 2, split_index: 1 }), [
        rejected,
        item({ id: 2, seq: 2, split_index: 1 }),
      ]),
    ).toBe(false);
    expect(
      dependsOnRejected(item({ id: 3, seq: 2, transaction_id: 11 }), [
        rejected,
        item({ id: 3, seq: 2, transaction_id: 11 }),
      ]),
    ).toBe(false);
    const accepted = item({ id: 4, seq: 1, decision: "accepted" });
    expect(dependsOnRejected(item({ id: 5, seq: 2 }), [accepted, item({ id: 5, seq: 2 })])).toBe(
      false,
    );
  });

  it("llm-deferred F9: an on-screen rejection counts before it is saved", () => {
    const a = item({ id: 1, seq: 1 });
    const b = item({ id: 2, seq: 2 });
    expect(dependsOnRejected(b, [a, b], (i) => (i.id === 1 ? "rejected" : i.decision))).toBe(true);
  });

  const names = { accounts: new Map(), payees: new Map(), taxLines: new Map() };

  it("llm-deferred F9: the stale row says it depends on a rejected change, not just that it changed", () => {
    const first = item({ id: 1, seq: 1, decision: "rejected" });
    const second = item({ id: 2, seq: 2, decision: "accepted" });
    render(<ItemTable items={[first, second]} names={names} staleIds={[2]} />);
    expect(screen.getByText(/depends on a rejected change/)).toBeTruthy();
    expect(screen.queryByText(/changed since it was proposed/)).toBeNull();
  });

  it("llm-deferred F9: a stale row with no rejected predecessor keeps the changed-since text", () => {
    const only = item({ id: 2, seq: 1, decision: "accepted" });
    render(<ItemTable items={[only]} names={names} staleIds={[2]} />);
    expect(screen.getByText(/changed since it was proposed/)).toBeTruthy();
    expect(screen.queryByText(/depends on a rejected change/)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T@28: the chat card title is the stored one
// ---------------------------------------------------------------------------

describe("Chat proposal card title (T@28)", () => {
  function stagedCall(changeSetId: number, rawTitle: string): ToolCallView {
    return {
      id: null,
      actionStatus: null,
      actionResultJson: null,
      name: "propose_recategorize_splits",
      args: { title: rawTitle },
      ok: true,
      resultJson: JSON.stringify({
        ok: true,
        data: { change_set_id: changeSetId, item_count: 1, items: [] },
      }),
      transactionIds: [],
    };
  }

  function message(call: ToolCallView): MessageView {
    return {
      key: "m1",
      role: "assistant",
      content: "Done.",
      recordId: null,
      figureCheckOk: null,
      unmatched: [],
      toolCalls: [call],
    };
  }

  function props(messages: MessageView[], onOpenProposals?: (id: number) => void) {
    return {
      repos: t.repos,
      modules: [],
      messages,
      pending: null,
      welcome: null,
      chatKey: "k",
      resumeKey: 0,
      handlers: { today: "2026-12-01", onChange: () => {} },
      onOpenProposals,
      onOpenHelp: () => {},
      logRef: { current: null },
    } as unknown as ChatMessagesProps;
  }

  it("T@28: the card shows the title stored with the set, not the text the model sent", async () => {
    const asset = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    const bank = await t.repos.ledger.insertAccount({
      name: "Sample Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    });
    const other = await t.repos.ledger.insertAccount({
      name: "Sample Savings",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    });
    const tx = await t.repos.ledger.insertTransaction({
      date: "2026-01-05",
      memo: "one",
      splits: [
        { account_id: bank.id, amount_cents: -500 },
        { account_id: other.id, amount_cents: 500 },
      ],
    });
    const set = await stageChangeSet(t.repos, {
      title: "Tidy up memos",
      origin: "agent",
      conversation_id: null,
      items: [
        {
          kind: "edit_transaction_memo",
          transaction_id: tx.id,
          split_index: null,
          account_id: null,
          before: { memo: "one" },
          after: { memo: "ONE" },
        },
      ],
    });
    render(<ChatMessages {...props([message(stagedCall(set.id, "<b>RAW</b> model text"))])} />);
    expect(await screen.findByRole("heading", { name: "Tidy up memos" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /RAW/ })).toBeNull();
    expect(document.querySelector('[aria-label^="Proposal: "]')?.getAttribute("aria-label")).toBe(
      "Proposal: Tidy up memos",
    );
  });

  it("T@28: until the stored title is read, or when it cannot be, the card says Proposed changes", async () => {
    render(<ChatMessages {...props([message(stagedCall(9999, "model text"))])} />);
    expect(await screen.findByRole("heading", { name: "Proposed changes" })).toBeTruthy();
    expect(screen.queryByText("model text")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// llm-deferred F50 / F51: keep-alive
// ---------------------------------------------------------------------------

function Counter({ label }: { label: string }) {
  const [n, setN] = React.useState(0);
  const [open, setOpen] = React.useState(false);
  return (
    <section className="chat-page">
      <h1>{label}</h1>
      <button onClick={() => setN(n + 1)}>count {n}</button>
      <button onClick={() => setOpen(true)}>ask</button>
      <ConfirmDialog
        open={open}
        title="Sure?"
        message="Sure?"
        onConfirm={() => setOpen(false)}
        onCancel={() => setOpen(false)}
      />
    </section>
  );
}

vi.mock("../src/pages/ChatPage", () => ({
  ChatPage: ({ onOpenProposals }: { onOpenProposals?: (id: number) => void }) => (
    <>
      <Counter label="Ask" />
      <button onClick={() => onOpenProposals?.(7)}>open proposals 7</button>
    </>
  ),
}));
vi.mock("../src/pages/ProposalsPage", () => ({
  ProposalsPage: ({ focusChangeSetId }: { focusChangeSetId?: number | null }) => (
    <p data-testid="proposals-focus">{String(focusChangeSetId ?? null)}</p>
  ),
}));
vi.mock("../src/pages/SettingsPage", () => ({
  SettingsPage: ({ onBookMovedToShared }: { onBookMovedToShared?: () => void }) => (
    <button onClick={() => onBookMovedToShared?.()}>copy book to shared folder</button>
  ),
}));
/** Holds `commitStatementImport` until released (llm-deferred F52). */
const commitGate = vi.hoisted(() => ({ wait: null as Promise<void> | null }));
/** The account `suggestAccountForPdf` answers with (null: the real lookup). */
const pdfSuggest = vi.hoisted(() => ({ id: null as number | null }));
vi.mock("../src/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core")>();
  return {
    ...actual,
    commitStatementImport: (async (...args: Parameters<typeof actual.commitStatementImport>) => {
      if (commitGate.wait !== null) await commitGate.wait;
      return actual.commitStatementImport(...args);
    }) as typeof actual.commitStatementImport,
    suggestAccountForPdf: (async (...args: Parameters<typeof actual.suggestAccountForPdf>) =>
      pdfSuggest.id ?? actual.suggestAccountForPdf(...args)) as typeof actual.suggestAccountForPdf,
  };
});
vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));
const appMocks = vi.hoisted(() => ({
  repos: {
    chat: { listConversations: async () => [] },
    ledger: { listAccounts: async () => [] },
  },
  settings: {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  } as Record<string, unknown>,
}));
vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: async () => ({ db: {}, repos: appMocks.repos }),
}));
vi.mock("../src/backup", () => ({
  runScheduledBackupIfDue: async () => ({ status: "skipped", reason: "disabled" }),
}));
vi.mock("../src/updater", () => ({
  checkForUpdate: async () => ({ status: "up-to-date" }),
}));
vi.mock("../src/statement-archive-renames", () => ({
  startStatementArchiveRenames: () => ({}),
}));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ ...appMocks.settings }),
  updateSettings: async (patch: Record<string, unknown>) => ({ ...appMocks.settings, ...patch }),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: async () => undefined,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null, save: async () => null }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("../src/pages/DashboardPage", async () => {
  const { useBookReadOnly } = await import("../src/book-access");
  return {
    DashboardPage: () => (
      <section>
        <h1>Dashboard</h1>
        <p data-testid="read-only-probe">{useBookReadOnly() ? "read-only" : "writable"}</p>
      </section>
    ),
  };
});

import { KeepAlivePinnedPages } from "../src/App";

describe("Kept-alive pages (llm-deferred F50 / F51)", () => {
  const props = (pageId: PageId, repos: Repositories) =>
    ({
      pageId,
      repos,
      db: {},
      settings: {},
      appBusy: false,
      onBusyChange: () => {},
      onSettingsUpdate: async () => {},
      onOpenRegister: () => {},
      onReconcile: () => {},
      onOpenProposals: () => {},
      focusChangeSetId: null,
    }) as unknown as React.ComponentProps<typeof KeepAlivePinnedPages>;

  it("llm-deferred F50: switching to another book (new repos) while Ask is visible starts it fresh", async () => {
    const book1 = {} as unknown as Repositories;
    const book2 = {} as unknown as Repositories;
    const user = userEvent.setup();
    const view = render(<KeepAlivePinnedPages {...props("ask", book1)} />);
    await user.click(screen.getByRole("button", { name: "count 0" }));
    expect(screen.getByRole("button", { name: "count 1" })).toBeTruthy();
    view.rerender(<KeepAlivePinnedPages {...props("ask", book2)} />);
    expect(screen.getByRole("button", { name: "count 0" })).toBeTruthy();
  });

  it("llm-deferred F50: the same book keeps the page's state while another page is shown", async () => {
    const book = {} as unknown as Repositories;
    const user = userEvent.setup();
    const view = render(<KeepAlivePinnedPages {...props("ask", book)} />);
    await user.click(screen.getByRole("button", { name: "count 0" }));
    view.rerender(<KeepAlivePinnedPages {...props("dashboard", book)} />);
    view.rerender(<KeepAlivePinnedPages {...props("ask", book)} />);
    expect(screen.getByRole("button", { name: "count 1" })).toBeTruthy();
  });

  it("llm-deferred F51: a ConfirmDialog stays inside its kept-alive wrapper (no portal), so hiding the page hides it", async () => {
    const book = {} as unknown as Repositories;
    const user = userEvent.setup();
    const view = render(<KeepAlivePinnedPages {...props("ask", book)} />);
    await user.click(screen.getByRole("button", { name: "ask" }));
    const dialog = document.querySelector("dialog") as HTMLElement;
    expect(dialog).not.toBeNull();
    const wrapper = dialog.closest("[data-keep-alive]") as HTMLElement;
    expect(wrapper).not.toBeNull();
    view.rerender(<KeepAlivePinnedPages {...props("dashboard", book)} />);
    expect(wrapper.hasAttribute("hidden")).toBe(true);
    expect(within(wrapper).queryByText("Dashboard")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// App shell: T@28 focus request, account-details F11
// ---------------------------------------------------------------------------

describe("App shell", () => {
  async function renderApp() {
    const App = (await import("../src/App")).default;
    return render(<App />);
  }

  it("T@28: the Review focus request is dropped once Proposals is left, so the menu opens it plain", async () => {
    const user = userEvent.setup();
    await renderApp();
    await user.click(await screen.findByRole("button", { name: "Ask" }));
    await user.click(await screen.findByRole("button", { name: "open proposals 7" }));
    expect((await screen.findByTestId("proposals-focus")).textContent).toBe("7");
    const nav = screen.getByRole("navigation", { name: "Main" });
    await user.click(within(nav).getByRole("button", { name: "Dashboard" }));
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(within(nav).getByRole("button", { name: "Proposals" }));
    expect((await screen.findByTestId("proposals-focus")).textContent).toBe("null");
  });

  it("account-details F11: once the book is copied to the shared folder, the open book turns read-only", async () => {
    const user = userEvent.setup();
    await renderApp();
    expect((await screen.findByTestId("read-only-probe")).textContent).toBe("writable");
    const nav = screen.getByRole("navigation", { name: "Main" });
    await user.click(within(nav).getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: "copy book to shared folder" }));
    await user.click(within(nav).getByRole("button", { name: "Dashboard" }));
    await waitFor(() =>
      expect(screen.getByTestId("read-only-probe").textContent).toBe("read-only"),
    );
  });
});

// ---------------------------------------------------------------------------
// account-details: dialog (F6, F24), Accounts (F21), Entities (F8, F19), open pages (F17)
// ---------------------------------------------------------------------------

async function sysAccount(role: "root_asset" | "root_liability") {
  const found = await t.repos.ledger.getSystemAccount(role);
  if (found === null) throw new Error(`missing ${role}`);
  return found;
}

describe("Account details dialog (account-details F6 / F24)", () => {
  let checking: LedgerAccount;
  beforeEach(async () => {
    checking = await t.repos.ledger.insertAccount({
      name: "Sample Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await sysAccount("root_asset")).id,
    });
  });

  function ui(readOnly: boolean) {
    return (
      <BookReadOnlyContext.Provider value={readOnly}>
        <AccountDetailsDialog
          repos={t.repos}
          target={{ mode: "edit", accountId: checking.id }}
          onClose={() => {}}
          onSaved={() => {}}
        />
      </BookReadOnlyContext.Provider>
    );
  }

  it("account-details F6: the read-only focus rescue works on its own dialog, not the first one on the page", async () => {
    // Another account-details dialog is already in the document (it is first in tree order).
    const decoy = document.createElement("dialog");
    decoy.className = "account-details-dialog";
    decoy.setAttribute("open", "");
    decoy.innerHTML = '<div class="ui-dialog__footer"><button>Decoy action</button></div>';
    document.body.prepend(decoy);
    try {
      const view = render(ui(false));
      await screen.findByRole("form", { name: "Account form" });
      // The dialog puts focus on its first field once loaded; only then move it to Save.
      await waitFor(() => expect(document.activeElement?.tagName).toBe("INPUT"));
      screen.getByRole("button", { name: "Save changes" }).focus();
      view.rerender(ui(true));
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" })),
      );
      expect(decoy.contains(document.activeElement)).toBe(false);
    } finally {
      decoy.remove();
    }
  });

  it("account-details F24: Keep editing brings the read-only line into view when the book turned read-only meanwhile", async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const user = userEvent.setup();
      const view = render(ui(false));
      await screen.findByRole("form", { name: "Account form" });
      await user.type(screen.getByLabelText("Bank name"), "Sample Bank");
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await screen.findByRole("heading", { name: "Discard changes?" });
      view.rerender(ui(true));
      await screen.findByText("This book is read-only, so details can't be changed.");
      scrollIntoView.mockClear();
      await user.click(screen.getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
      const target = scrollIntoView.mock.contexts[0] as HTMLElement;
      expect(target.hasAttribute("data-read-only-note")).toBe(true);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});

describe("Accounts page Reconcile (account-details F21)", () => {
  it("account-details F21: Reconcile is disabled, with the reason, on a read-only book", async () => {
    await t.repos.ledger.insertAccount({
      name: "Sample Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await sysAccount("root_asset")).id,
    });
    render(
      <BookReadOnlyContext.Provider value>
        <AccountsPage repos={t.repos} onOpenRegister={() => {}} onReconcile={() => {}} />
      </BookReadOnlyContext.Provider>,
    );
    await screen.findByRole("treegrid");
    // A reconcilable account is selected, so only the read-only book can be what disables it.
    const row = (await screen.findByRole("button", { name: "Sample Checking" })).closest(
      '[role="row"]',
    ) as HTMLElement;
    await userEvent.setup().click(within(row).getAllByRole("gridcell")[1]);
    const reconcile = within(screen.getByRole("toolbar", { name: "Account actions" })).getByRole(
      "button",
      { name: "Reconcile" },
    ) as HTMLButtonElement;
    expect(reconcile.disabled).toBe(true);
    expect(reconcile.getAttribute("title")).toBe("This book is read-only.");
  });
});

describe("Entities page (account-details F8 / F19)", () => {
  async function ready() {
    await screen.findAllByRole("button", { name: "New payee" });
    await waitFor(() => expect(screen.queryByText(/Loading/)).toBeNull());
  }

  it("account-details F8: opening a payee or account dialog clears the earlier status message", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await ready();
    await user.click(screen.getAllByRole("button", { name: "New payee" })[0]);
    const dialog = screen.getByRole("dialog", { name: "New payee" });
    await user.type(within(dialog).getByLabelText("Name"), "Sample Water Co");
    await user.click(within(dialog).getByRole("button", { name: "Create payee" }));
    await screen.findByText("Payee created.");
    await user.click(screen.getAllByRole("button", { name: "New payee" })[0]);
    await screen.findByRole("dialog", { name: "New payee" });
    expect(screen.queryByText("Payee created.")).toBeNull();
  });

  it("account-details F8: the category dialog clears it too", async () => {
    const user = userEvent.setup();
    render(<EntityManagementPage repos={t.repos} />);
    await ready();
    await user.click(screen.getAllByRole("button", { name: "New payee" })[0]);
    const dialog = screen.getByRole("dialog", { name: "New payee" });
    await user.type(within(dialog).getByLabelText("Name"), "Sample Gas Co");
    await user.click(within(dialog).getByRole("button", { name: "Create payee" }));
    await screen.findByText("Payee created.");
    await user.click(screen.getByRole("tab", { name: /Categories/ }));
    await user.click(screen.getAllByRole("button", { name: "New category" })[0]);
    await screen.findByRole("dialog", { name: "New category" });
    expect(screen.queryByText("Payee created.")).toBeNull();
  });

  function withChanges(version: number) {
    return (
      <AccountChangesContext.Provider value={{ version, notify: () => {} }}>
        <EntityManagementPage repos={t.repos} />
      </AccountChangesContext.Provider>
    );
  }

  it("account-details F19: a failed background reload shows a quiet notice, and the next good one clears it", async () => {
    const view = render(withChanges(0));
    await ready();
    expect(screen.queryByText(/couldn't be refreshed/)).toBeNull();
    const spy = vi.spyOn(t.repos.payees, "list").mockRejectedValue(new Error("busy"));
    view.rerender(withChanges(1));
    expect(await screen.findByText(/couldn't be refreshed and may be out of date/)).toBeTruthy();
    // The page keeps what it had: the New payee button is still there.
    expect(screen.getAllByRole("button", { name: "New payee" }).length).toBeGreaterThan(0);
    spy.mockRestore();
    view.rerender(withChanges(2));
    await waitFor(() => expect(screen.queryByText(/couldn't be refreshed/)).toBeNull());
  });
});

describe("Open pages follow account changes (account-details F17 / llm-deferred F52)", () => {
  it("account-details F17: the Import page loads its account list again when an account changes", async () => {
    const spy = vi.spyOn(t.repos.ledger, "listAccounts");
    const tree = (version: number) => (
      <AccountChangesContext.Provider value={{ version, notify: () => {} }}>
        <ImportPage repos={t.repos} />
      </AccountChangesContext.Provider>
    );
    const view = render(tree(0));
    await screen.findByRole("heading", { name: "Import" });
    const before = spy.mock.calls.length;
    view.rerender(tree(1));
    await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before));
  });

  it("account-details F17: the Statements page loads its account list again when an account changes", async () => {
    const spy = vi.spyOn(t.repos.ledger, "listAccounts");
    const tree = (version: number) => (
      <AccountChangesContext.Provider value={{ version, notify: () => {} }}>
        <StatementsPage repos={t.repos} />
      </AccountChangesContext.Provider>
    );
    const view = render(tree(0));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await act(async () => {});
    const before = spy.mock.calls.length;
    view.rerender(tree(1));
    await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before));
  });
});

// ---------------------------------------------------------------------------
// T@28 / llm-deferred F9: the real Proposals page
// ---------------------------------------------------------------------------

describe("Proposals page (T@28, llm-deferred F9)", () => {
  let bank: number;
  let food: number;
  let tx1: number;

  beforeEach(async () => {
    const asset = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    const expense = (await t.repos.ledger.getSystemAccount("root_expense"))!;
    bank = (
      await t.repos.ledger.insertAccount({
        name: "Sample Bank",
        type: "ASSET",
        subtype: "bank",
        parent_id: asset.id,
      })
    ).id;
    food = (
      await t.repos.ledger.insertAccount({
        name: "Sample Food",
        type: "EXPENSE",
        parent_id: expense.id,
      })
    ).id;
    tx1 = (
      await t.repos.ledger.insertTransaction({
        date: "2026-01-05",
        memo: "one",
        splits: [
          { account_id: bank, amount_cents: -500 },
          { account_id: food, amount_cents: 500 },
        ],
      })
    ).id;
  });

  async function actualPage() {
    return (await vi.importActual<typeof import("../src/pages/ProposalsPage")>(
      "../src/pages/ProposalsPage",
    )) as typeof import("../src/pages/ProposalsPage");
  }

  function memoItem(before: string, after: string) {
    return {
      kind: "edit_transaction_memo" as const,
      transaction_id: tx1,
      split_index: null,
      account_id: null,
      before: { memo: before },
      after: { memo: after },
    };
  }

  async function stage(title: string, items = [memoItem("one", "ONE")]) {
    return stageChangeSet(t.repos, { title, origin: "agent", conversation_id: null, items });
  }

  it("T@28: the list is newest first and a later set is the one opened first", async () => {
    await stage("Older set");
    await stage("Newer set");
    const { ProposalsPage } = await actualPage();
    render(<ProposalsPage repos={t.repos} />);
    const table = await screen.findByRole("table", { name: "Proposals" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows[0].textContent).toContain("Newer set");
    expect(rows[1].textContent).toContain("Older set");
    expect(screen.getByRole("heading", { name: "Newer set" })).toBeTruthy();
  });

  it("T@28: Review opens the requested set, scrolls it into view and focuses it", async () => {
    const older = await stage("Older set");
    await stage("Newer set");
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const { ProposalsPage } = await actualPage();
      render(<ProposalsPage repos={t.repos} focusChangeSetId={older.id} />);
      expect(await screen.findByRole("heading", { name: "Older set" })).toBeTruthy();
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
      const target = scrollIntoView.mock.contexts[0] as HTMLElement;
      expect(target.contains(screen.getByRole("heading", { name: "Older set" }))).toBe(true);
      expect(document.activeElement).toBe(target);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("T@28: two Commit clicks before the page re-renders commit the set once", async () => {
    await stage("Tidy memos");
    const { ProposalsPage } = await actualPage();
    const user = userEvent.setup();
    render(<ProposalsPage repos={t.repos} />);
    await screen.findByRole("heading", { name: "Tidy memos" });
    await user.click(screen.getByRole("button", { name: "Accept all" }));
    const commit = screen.getByRole("button", { name: "Commit accepted" });
    const spy = vi.spyOn(t.repos, "withTransaction");
    await act(async () => {
      commit.click();
      commit.click();
    });
    await screen.findByText("Applied 1 change");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    spy.mockRestore();
  });

  it("llm-deferred F9: rejecting the earlier of two chained rows explains why the later one is stale", async () => {
    const set = await stage("Chained memos", [memoItem("one", "ONE"), memoItem("ONE", "Third")]);
    const { ProposalsPage } = await actualPage();
    const user = userEvent.setup();
    render(<ProposalsPage repos={t.repos} />);
    await screen.findByRole("heading", { name: "Chained memos" });
    await user.click(screen.getByRole("button", { name: "Reject row 1: Edit transaction memo" }));
    await user.click(screen.getByRole("button", { name: "Accept row 2: Edit transaction memo" }));
    await user.click(screen.getByRole("button", { name: "Commit accepted" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("listitem").textContent).toBe(
      "Row 2: Edit transaction memo — depends on a rejected change",
    );
    expect((await t.repos.changeSets.get(set.id))?.status).toBe("staged");
  });
});

// ---------------------------------------------------------------------------
// llm-deferred: Statements page (F20, F39, F40, F52)
// ---------------------------------------------------------------------------

describe("Statements page PDF path (llm-deferred F20 / F39 / F40 / F52)", () => {
  const FIXTURES = resolve(__dirname, "fixtures/statements");
  const PDF_DOC = JSON.parse(
    readFileSync(resolve(FIXTURES, "pdf/bank-columns.runs.json"), "utf8"),
  ) as PdfTextDocument;
  let nextPath: string | null = null;
  let checking: LedgerAccount;
  let extract: (path: string) => Promise<PdfTextDocument>;

  const port: PdfPort = {
    extractText: (path) => extract(path),
    renderPage: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    ocrPage: async () => ({ runs: [] }) as never,
    ocrStatus: async () => ({ installed: false, dir: "/models", models: [] }),
  };

  beforeEach(async () => {
    nextPath = null;
    commitGate.wait = null;
    extract = async () => PDF_DOC;
    checking = await t.repos.ledger.insertAccount({
      name: "Checking Q",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await sysAccount("root_asset")).id,
    });
  });

  function page(active = true) {
    return (
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => nextPath}
        readFile={async (path) => new Uint8Array(readFileSync(path))}
        pdfPort={port}
        llm={null}
        active={active}
      />
    );
  }

  async function choose(user: ReturnType<typeof userEvent.setup>, path: string) {
    nextPath = path;
    await user.click(screen.getByRole("button", { name: /Choose statement file|Change file/ }));
  }

  it("llm-deferred F20: the import records the content hash of the PDF that was read", async () => {
    const user = userEvent.setup();
    render(page());
    await choose(user, "/fx/bank-columns.pdf");
    await screen.findByText("14 transactions · Balances match");
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 14 transactions" }));
    await screen.findByText(/^Imported 14, linked 0/);
    const rows = await t.db.select<{ content_hash: string }>(
      "SELECT content_hash FROM statement_imports",
    );
    expect(rows).toEqual([{ content_hash: PDF_DOC.sha256 }]);
  });

  it("llm-deferred F39: choosing a PDF shows it is being read and drops the earlier OFX file's rows", async () => {
    const user = userEvent.setup();
    render(page());
    await choose(user, join(FIXTURES, "ofx/checking-v1.ofx"));
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });

    let release: (d: PdfTextDocument) => void = () => {};
    extract = () =>
      new Promise<PdfTextDocument>((done) => {
        release = done;
      });
    await choose(user, "/fx/bank-columns.pdf");
    // Reading: the status says so, and nothing of the OFX file is left beside it.
    expect((await screen.findByRole("status")).textContent).toMatch(/Opening the PDF/);
    expect(screen.queryByRole("button", { name: /^Import \d+ transactions?$/ })).toBeNull();
    expect(screen.queryByLabelText("Import into")).toBeNull();
    await act(async () => release(PDF_DOC));
    await screen.findByText("14 transactions · Balances match");
  });

  it("llm-deferred F39: a PDF that cannot be opened shows its error with nothing of the earlier file", async () => {
    const user = userEvent.setup();
    render(page());
    await choose(user, join(FIXTURES, "ofx/checking-v1.ofx"));
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    extract = async () => {
      throw new Error("The PDF is damaged");
    };
    await choose(user, "/fx/broken.pdf");
    expect(await screen.findByText(/The PDF is damaged/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Import \d+ transactions?$/ })).toBeNull();
    expect(screen.queryByText("Checking Q")).toBeNull();
  });

  it("llm-deferred F40: a blank account the user chose is kept when the PDF is read again", async () => {
    const user = userEvent.setup();
    pdfSuggest.id = checking.id;
    try {
      render(page());
      await choose(user, "/fx/bank-columns.pdf");
      const select = (await screen.findByLabelText("Import into")) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe(String(checking.id)));
      await user.selectOptions(select, "");
      expect(select.value).toBe("");
      await user.click(screen.getAllByRole("button", { name: "Read again" })[0]);
      await act(async () => {});
      await waitFor(() => expect(screen.queryByText("Opening the PDF…")).toBeNull());
      await act(async () => {});
      expect((screen.getByLabelText("Import into") as HTMLSelectElement).value).toBe("");
    } finally {
      pdfSuggest.id = null;
    }
  });

  it("llm-deferred F49: a vision reply that arrives after Cancel is dropped; the earlier result stays and the read shows cancelled", async () => {
    const user = userEvent.setup();
    let reply: (r: LlmChatResult) => void = () => {};
    const cancelledIds: string[] = [];
    let chats = 0;
    const provider: LlmProvider = {
      async chat() {
        chats += 1;
        return new Promise<LlmChatResult>((done) => {
          reply = done;
        });
      },
      async cancel(id: string) {
        cancelledIds.push(id);
        // Deliberately does not release the pending chat: its reply comes later.
      },
    } as LlmProvider;
    const withLlm = (
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => nextPath}
        readFile={async (path) => new Uint8Array(readFileSync(path))}
        pdfPort={port}
        llm={{ provider, model: "m", capabilities: ["vision"] }}
        active
      />
    );
    render(withLlm);
    await choose(user, "/fx/bank-columns.pdf");
    await screen.findByText("14 transactions · Balances match");
    await user.click(screen.getAllByRole("button", { name: "Read again" })[0]);
    await waitFor(() => expect(chats).toBe(1));
    await user.click(await screen.findByRole("button", { name: "Cancel reading statement" }));
    expect(cancelledIds.length).toBeGreaterThan(0);
    // The model's reply (a different, valid statement) now arrives after Cancel.
    await act(async () =>
      reply({
        message: {
          role: "assistant",
          content: JSON.stringify({
            period_start: "2024-02-01",
            period_end: "2024-02-29",
            opening_balance: "10.00",
            closing_balance: "7.00",
            statement_kind: "bank",
            lines: [{ date: "2024-02-03", description: "Invented Cafe", amount: "-3.00" }],
          }),
        },
        cancelled: false,
      }),
    );
    await act(async () => {});
    expect(await screen.findByText(/Reading was cancelled/)).toBeTruthy();
    // The earlier result is still there; the late reply was not applied.
    expect(screen.getByText("14 transactions · Balances match")).toBeTruthy();
    expect(screen.queryByText(/Invented Cafe/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel reading statement" })).toBeNull();
  });

  it("llm-deferred F52: coming back to the page during an import commit reloads after it, not during", async () => {
    const user = userEvent.setup();
    const view = render(page());
    await choose(user, "/fx/bank-columns.pdf");
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    const importButton = await screen.findByRole("button", { name: "Import 14 transactions" });
    let open: () => void = () => {};
    commitGate.wait = new Promise<void>((done) => {
      open = done;
    });
    await user.click(importButton);
    await screen.findByText("Importing statement");
    const spy = vi.spyOn(t.repos.ledger, "listAccounts");
    view.rerender(page(false));
    view.rerender(page(true));
    await act(async () => {});
    expect(spy).not.toHaveBeenCalled();
    await act(async () => open());
    await screen.findByText(/^Imported 14, linked 0/);
    await waitFor(() => expect(spy).toHaveBeenCalled());
  });
});
