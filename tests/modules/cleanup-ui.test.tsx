// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  bookPath: "/books/sample/fin-app.db",
  pick: vi.fn(),
  readExport: vi.fn(),
  openUrl: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.pick }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl, revealItemInDir: vi.fn() }));
vi.mock("../../src/settings", () => ({
  loadSettings: async () => ({ bookPath: h.bookPath, backups: { retention: 5 } }),
  updateSettings: async () => ({}),
}));
vi.mock("../../src/backup", () => ({
  backupNow: vi.fn(),
  runScheduledBackupIfDue: vi.fn(),
  listBackups: async () => [],
  restoreBackup: vi.fn(),
}));
vi.mock("../../src/updater", () => ({
  checkForUpdate: async () => ({ status: "up-to-date" }),
  downloadAndInstall: vi.fn(),
  getAppVersion: async () => "0.1.1",
  relaunch: vi.fn(),
}));
vi.mock("../../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: false,
    version: null,
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "unknown",
    error: null,
  }),
  llmListModels: async () => [],
  llmLoadedModels: async () => [],
  hardwareProfile: async () => null,
}));
vi.mock("../../src/ai-settings", () => ({
  DEFAULT_AI_SETTINGS: {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  },
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  }),
  saveAiSettings: async () => {},
  validateAiSettings: () => ({ ok: true }),
}));
vi.mock("../../src/modules/data-brokers/ipc", () => ({
  readExport: h.readExport,
  tavilyKeyStatus: vi.fn(async () => ({ stored: false })),
  tavilySetKey: vi.fn(),
  tavilyClearKey: vi.fn(),
  tavilySearch: vi.fn(),
}));
vi.mock("../../src/outlook", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/outlook")>();
  return {
    ...real,
    loadOutlookSettings: async () => ({ clientId: null, connections: {} }),
  };
});
// A module page that throws while rendering (A8).
vi.mock("../../src/modules/data-brokers/RepliesPage", () => ({
  RepliesPage: () => {
    throw new Error("page exploded");
  },
}));

import {
  addHolding,
  createBrokerageAccount,
  getModuleSchemaVersion,
  setModuleInstalled,
} from "../../src/core";
import { KeepAlivePinnedPages } from "../../src/App";
import { EmailReviewDialog } from "../../src/components/EmailReviewDialog";
import { MAIL_PROGRAM_ERROR_TEXT } from "../../src/components/error-text";
import { DataBrokersSettingsPage } from "../../src/modules/data-brokers/DataBrokersSettingsPage";
import { FamilyPage } from "../../src/modules/data-brokers/FamilyPage";
import { errorText, importErrorText } from "../../src/modules/data-brokers/labels";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { notifyModulesChanged, useInstalledModules } from "../../src/modules/use-installed-modules";
import { SettingsPage } from "../../src/pages/SettingsPage";
import { RegisterPage } from "../../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people, books and paths only (CLAUDE.md rule 6).
let t: TestDb;
beforeEach(() => {
  t = openTestDb();
  h.bookPath = "/books/sample/fin-app.db";
  h.pick.mockReset();
  h.readExport.mockReset();
  h.openUrl.mockReset();
});
afterEach(() => {
  cleanup();
  t.close();
  vi.restoreAllMocks();
});

const pageProps = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

describe("A3 the empty holding register hint", () => {
  async function emptyHolding() {
    const b = await createBrokerageAccount(t.repos, {
      name: "Sample Brokerage",
      kind: "brokerage",
    });
    const c = await t.repos.commodities.create({
      kind: "stock",
      name: "Example Corp",
      symbol: "EXA",
    });
    return addHolding(t.repos, b.account.id, c.id);
  }

  it("names Investments > Portfolio only when Investments is installed", async () => {
    const holding = await emptyHolding();
    await setModuleInstalled(t.repos.bookSettings, "investments", true);
    render(<RegisterPage repos={t.repos} initialAccountId={holding.id} />);
    expect(await screen.findByText(/recorded from Investments › Portfolio/)).toBeTruthy();
  });

  it("gives a neutral hint when Investments is not installed", async () => {
    const holding = await emptyHolding();
    await setModuleInstalled(t.repos.bookSettings, "investments", false);
    render(<RegisterPage repos={t.repos} initialAccountId={holding.id} />);
    expect(
      await screen.findByText("Install Investments on Settings → Modules to manage holdings."),
    ).toBeTruthy();
    expect(screen.queryByText(/Investments › Portfolio/)).toBeNull();
  });
});

/** The shell's own installed-modules hook, as App mounts it beside the open page. */
function ShellHook({ repos }: { repos: TestDb["repos"] }) {
  useInstalledModules(repos);
  return null;
}

describe("A6 one install is one module re-check", () => {
  it("re-checks once per mounted hook after an Install, through SettingsPage as App wires it", async () => {
    const book = openTestDb({ newBook: true });
    try {
      const version = vi.spyOn(book.repos.moduleSchema, "version");
      const user = userEvent.setup();
      const settings = {
        bookPath: "/tmp/fin-app/fin-app.db",
        bookMode: "local" as const,
        lastSharedPath: null,
        defaultYear: null,
        backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
      };
      render(
        <>
          <ShellHook repos={book.repos} />
          <SettingsPage
            settings={settings}
            onUpdate={async () => {}}
            repos={book.repos}
            onModuleChanged={notifyModulesChanged}
            params={{ settingsTab: "settings-modules" }}
          />
        </>,
      );
      await waitFor(() =>
        expect(
          document.querySelector('[data-module="investments"] .modules-status'),
        ).not.toBeNull(),
      );
      await waitFor(() => expect(version).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 50));
      version.mockClear();

      const row = document.querySelector<HTMLElement>('[data-module="investments"]') as HTMLElement;
      await user.click(within(row).getByRole("button", { name: "Install" }));
      await screen.findByText("Investments installed.");
      await waitFor(() => expect(within(row).getByRole("status").textContent).toBe("Installed"));
      await new Promise((r) => setTimeout(r, 50));
      // Three hook instances are mounted (the shell's, SettingsPage's own and the Modules list's);
      // each re-checks the module once. Before the fix SettingsPage's wrapper re-checked again,
      // giving five.
      expect(version.mock.calls.filter((c) => c[0] === "investments")).toHaveLength(3);
    } finally {
      book.close();
    }
  });
});

describe("A8 a module page that throws", () => {
  it("shows a recoverable message instead of taking down the shell", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <KeepAlivePinnedPages
        {...({
          pageId: "data-brokers-replies",
          repos: t.repos,
          db: {},
          settings: {},
          appBusy: false,
          onBusyChange: () => {},
          onSettingsUpdate: async () => {},
          onOpenRegister: () => {},
          onReconcile: () => {},
          onOpenProposals: () => {},
          focusChangeSetId: null,
        } as unknown as React.ComponentProps<typeof KeepAlivePinnedPages>)}
      />,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/This page failed to display/);
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/page exploded/)).toBeNull();
  });
});

describe("A9 Privacy settings waits for the Data brokers card", () => {
  it("shows Sightings and Delete all only after the card loaded", async () => {
    render(<DataBrokersSettingsPage {...pageProps()} />);
    expect(screen.queryByRole("button", { name: /Delete all/ })).toBeNull();
    expect(
      await screen.findByRole("button", { name: /Delete all Data brokers data/ }),
    ).toBeTruthy();
    expect(screen.getByText(/Sightings \(optional\)/)).toBeTruthy();
  });

  it("shows only the card's error when it fails to load", async () => {
    const failing = {
      ...t.repos,
      privacySettings: {
        ...t.repos.privacySettings,
        get: async () => {
          throw new Error("settings unreadable");
        },
      },
    };
    render(<DataBrokersSettingsPage {...pageProps()} repos={failing as typeof t.repos} />);
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: /Delete all/ })).toBeNull();
    expect(screen.queryByText(/Sightings \(optional\)/)).toBeNull();
  });
});

describe("C5 cloud-synced book warning on Letters", () => {
  it("warns when the book path looks cloud-synced", async () => {
    h.bookPath = "/home/pat/Dropbox/books/fin-app.db";
    render(<LettersPage {...pageProps()} />);
    expect(await screen.findByText(/looks cloud-synced/)).toBeTruthy();
  });

  it("does not warn for an ordinary folder", async () => {
    render(<LettersPage {...pageProps()} />);
    await screen.findByRole("button", { name: "Send" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/looks cloud-synced/)).toBeNull();
  });
});

describe("C15 error text never shows raw messages", () => {
  const raw = "SQLITE_CONSTRAINT: UNIQUE failed: privacy_members.id at /home/pat/book.db";

  it("maps unknown errors to the generic sentence and keeps known codes", () => {
    expect(errorText(new Error(raw))).toBe("Something went wrong. Try again.");
    expect(importErrorText(new Error(raw))).toBe("Something went wrong. Try again.");
    expect(errorText(new Error("no_consent"))).toMatch(/this person is skipped/);
    expect(importErrorText(new Error("missing_choice"))).toMatch(/Choose keep, replace or add/);
  });

  it("the email dialog explains the failure when the mail program cannot open", async () => {
    h.openUrl.mockRejectedValue(new Error(raw));
    const user = userEvent.setup();
    render(
      <EmailReviewDialog
        open
        title="Send reminder"
        draft={{ to: ["pat@example.test"], cc: [], subject: "Hello", body: "Text" }}
        account={null}
        clientId={null}
        attachments={[]}
        readOnly={false}
        toMailto={() => "mailto:pat@example.test"}
        record={async () => {}}
        onSettled={() => {}}
        onClose={() => {}}
        onShowFile={async () => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Open in mail program" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(MAIL_PROGRAM_ERROR_TEXT);
    expect(screen.queryByText(/SQLITE/)).toBeNull();
  });
});

describe("D4 import conflicts that may be namesakes", () => {
  it("says a name-only match may be a different person", async () => {
    // Existing member without a birth year: matched by name alone.
    await t.repos.privacyMembers.create({ full_name: "Alex Testperson", consent: "self" });
    h.pick.mockResolvedValue("/exports/sample");
    h.readExport.mockResolvedValue({
      files: [
        {
          path: "testfam.yaml",
          text: [
            "id: testfam",
            "residence_state: OR",
            "members:",
            "  - id: alex-t",
            "    full_name: Alex Testperson",
            "    birth_year: 1980",
            "    consent: self",
            "",
          ].join("\n"),
        },
      ],
      skipped: [],
    });
    const user = userEvent.setup();
    render(<FamilyPage {...pageProps()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    await screen.findByText(/Already in the book/);
    expect(screen.getByText("Possibly a different person with the same name")).toBeTruthy();
  });

  it("shows no note when name and birth year both match", async () => {
    await t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      birth_year: 1980,
      consent: "self",
    });
    h.pick.mockResolvedValue("/exports/sample");
    h.readExport.mockResolvedValue({
      files: [
        {
          path: "testfam.yaml",
          text: [
            "id: testfam",
            "residence_state: OR",
            "members:",
            "  - id: alex-t",
            "    full_name: Alex Testperson",
            "    birth_year: 1980",
            "    consent: self",
            "",
          ].join("\n"),
        },
      ],
      skipped: [],
    });
    const user = userEvent.setup();
    render(<FamilyPage {...pageProps()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    await screen.findByText(/Already in the book/);
    expect(screen.queryByText(/Possibly a different person/)).toBeNull();
  });
});

describe("B3 module schema version errors", () => {
  it("is null for a missing table and rethrows any other database error", async () => {
    const missing = {
      ...t.db,
      select: async () => {
        throw new Error("no such table: module_schema");
      },
    };
    expect(await getModuleSchemaVersion(missing, "investments")).toBeNull();
    const locked = {
      ...t.db,
      select: async () => {
        throw new Error("database is locked");
      },
    };
    await expect(getModuleSchemaVersion(locked, "investments")).rejects.toThrow(/locked/);
  });
});
