// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Database, Repositories } from "../../src/core";
import { DEFAULT_ACCOUNT_VIEW_STATE } from "../../src/core/account-view-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "../support/typed-mock";
import {
  Dialog,
  InlineAlert,
  Toast,
  ToastRegion,
  TOAST_DURATION_MS,
  TOAST_LONG_DURATION_MS,
} from "../../src/components";

const reposStub: Repositories = {
  accounts: {} as Repositories["accounts"],
  agentQueries: {} as Repositories["agentQueries"],
  chat: { listConversations: vi.fn(async () => []) } as unknown as Repositories["chat"],
  changeSets: {} as Repositories["changeSets"],
  pdfLayouts: {} as Repositories["pdfLayouts"],
  taxLines: {
    list: vi.fn(async () => []),
    listMappings: vi.fn(async () => []),
  } as unknown as Repositories["taxLines"],
  accountViews: {
    list: vi.fn(async () => []),
    getState: vi.fn(async () => DEFAULT_ACCOUNT_VIEW_STATE),
    setState: vi.fn(async () => {}),
  } as unknown as Repositories["accountViews"],
  categories: {} as Repositories["categories"],
  importLog: {} as Repositories["importLog"],
  ledger: {
    listAccounts: vi.fn(async () => []),
    sumSplitsByAccount: vi.fn(async () => []),
    listReconcileSummaries: vi.fn(async () => []),
  } as unknown as Repositories["ledger"],
  payees: {
    list: vi.fn(async () => []),
  } as unknown as Repositories["payees"],
  payments: {
    list: vi.fn(async () => []),
  } as unknown as Repositories["payments"],
  recurringBills: {
    list: vi.fn(async () => []),
    listSuggestionDismissals: vi.fn(async () => []),
  } as unknown as Repositories["recurringBills"],
  statements: {
    latestStatementBalance: vi.fn(async () => null),
    listImports: vi.fn(async () => []),
  } as unknown as Repositories["statements"],
  batch: vi.fn(async () => []),
  withTransaction: async <T,>(work: (repos: Repositories) => Promise<T>) => work(reposStub),
} as unknown as Repositories;
const dbStub = {} as Database;
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos: reposStub }));

const persisted = {
  bookPath: "/tmp/fin-app/fin-app.db",
  bookMode: "local",
  defaultYear: null,
  backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
};
vi.mock("../../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persisted, backups: { ...persisted.backups } }),
  updateSettings: async () => ({ ...persisted }),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: async () => undefined,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: async () => {} }));
vi.mock("../../src/pages/DashboardPage", () => ({
  DashboardPage: () => (
    <section className="page">
      <h1>Dashboard</h1>
      <Toast message="Saved from a page" onDismiss={() => undefined} />
    </section>
  ),
}));

import App from "../../src/App";

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: false }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Toast", () => {
  it("renders in place with role=status and dismisses at 5000 ms, not before", () => {
    const onDismiss = vi.fn();
    render(<Toast message="Saved" onDismiss={onDismiss} />);
    expect(screen.getByRole("status").textContent).toBe("Saved");
    act(() => void vi.advanceTimersByTime(TOAST_DURATION_MS - 1));
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("holds while hovered, restarts on message change, clears on unmount", () => {
    const onDismiss = vi.fn();
    const { rerender, unmount } = render(<Toast message="A" onDismiss={onDismiss} />);
    fireEvent.mouseEnter(screen.getByRole("status"));
    act(() => void vi.advanceTimersByTime(20000));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.mouseLeave(screen.getByRole("status"));
    act(() => void vi.advanceTimersByTime(4000));
    rerender(<Toast message="B" onDismiss={onDismiss} />);
    act(() => void vi.advanceTimersByTime(4999));
    expect(onDismiss).not.toHaveBeenCalled();
    unmount();
    act(() => void vi.advanceTimersByTime(10000));
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("holds while focused and has a Dismiss button", () => {
    const onDismiss = vi.fn();
    render(<Toast message="A" onDismiss={onDismiss} />);
    const close = screen.getByRole("button", { name: "Dismiss" });
    fireEvent.focus(close);
    act(() => void vi.advanceTimersByTime(9000));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(close);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("the region shows at most 3 toasts, newest last, in an aria-live region without role=status", () => {
    const { container } = render(
      <ToastRegion>
        {["one", "two", "three", "four"].map((m) => (
          <Toast key={m} message={m} onDismiss={() => undefined} />
        ))}
      </ToastRegion>,
    );
    const region = container.querySelector("[aria-live='polite']") as HTMLElement;
    expect(region.getAttribute("role")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      Array.from(region.querySelectorAll(".ui-toast__message")).map((n) => n.textContent),
    ).toEqual(["two", "three", "four"]);
  });

  it("a region toast dismisses at 5000 ms", () => {
    const onDismiss = vi.fn();
    render(
      <ToastRegion>
        <Toast message="x" onDismiss={onDismiss} />
      </ToastRegion>,
    );
    act(() => void vi.advanceTimersByTime(4999));
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("Toast edge cases", () => {
  it("exports the long duration as 10000", () => {
    expect(TOAST_LONG_DURATION_MS).toBe(10000);
  });

  it("stays held while either hover or focus remains", () => {
    const onDismiss = vi.fn();
    render(<Toast message="A" onDismiss={onDismiss} />);
    const card = screen.getByRole("status");
    const close = screen.getByRole("button", { name: "Dismiss" });
    fireEvent.mouseEnter(card);
    fireEvent.focus(close);
    fireEvent.mouseLeave(card);
    act(() => void vi.advanceTimersByTime(20000));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.mouseEnter(card);
    fireEvent.blur(close);
    act(() => void vi.advanceTimersByTime(20000));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.mouseLeave(card);
    act(() => void vi.advanceTimersByTime(5000));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps the order when a toast re-renders with an inline action", () => {
    function Page({ n }: { n: number }) {
      return (
        <ToastRegion>
          <Toast
            message="first"
            onDismiss={() => undefined}
            action={{ label: `Undo ${n}`, onClick: () => undefined }}
          />
          <Toast message="second" onDismiss={() => undefined} />
        </ToastRegion>
      );
    }
    const { container, rerender } = render(<Page n={1} />);
    rerender(<Page n={2} />);
    const texts = () =>
      Array.from(container.querySelectorAll(".ui-toast__message")).map((n) => n.textContent);
    expect(texts()).toEqual(["first", "second"]);
  });

  it("keeps a hovered toast and counts it inside the cap of 3", () => {
    function Page({ extra }: { extra: boolean }) {
      return (
        <ToastRegion>
          <Toast message="one" onDismiss={() => undefined} />
          <Toast message="two" onDismiss={() => undefined} />
          <Toast message="three" onDismiss={() => undefined} />
          {extra ? <Toast message="four" onDismiss={() => undefined} /> : null}
        </ToastRegion>
      );
    }
    const { container, rerender } = render(<Page extra={false} />);
    const texts = () =>
      Array.from(container.querySelectorAll(".ui-toast__message")).map((n) => n.textContent);
    fireEvent.mouseEnter(container.querySelector(".ui-toast") as HTMLElement);
    rerender(<Page extra />);
    expect(texts()).toEqual(["one", "three", "four"]);
  });

  it("shows a toast inside a dialog in place, not in the corner region", () => {
    const { container } = render(
      <ToastRegion>
        <Dialog open title="T" onClose={() => undefined}>
          <Toast message="inside" onDismiss={() => undefined} />
        </Dialog>
      </ToastRegion>,
    );
    expect(container.querySelector(".ui-toast-region .ui-toast")).toBeNull();
    expect(document.querySelector("dialog .ui-toast")?.textContent).toBe("inside");
  });

  it("renders the action with the shared Button", () => {
    render(
      <Toast
        message="m"
        onDismiss={() => undefined}
        action={{ label: "Undo", onClick: () => undefined }}
      />,
    );
    expect(screen.getByRole("button", { name: "Undo" }).className).toContain("ui-button");
  });
});

describe("InlineAlert onDismiss", () => {
  it("shows a Dismiss button only when onDismiss is given", () => {
    const onDismiss = vi.fn();
    const { rerender } = render(<InlineAlert tone="error">Oops</InlineAlert>);
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    rerender(
      <InlineAlert tone="error" onDismiss={onDismiss}>
        Oops
      </InlineAlert>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("ToastRegion mounted in App", () => {
  beforeEach(() => vi.useRealTimers());

  it("shows a success message from a page in the corner region", async () => {
    const { container } = render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    const region = container.querySelector(".ui-toast-region") as HTMLElement;
    expect(region.getAttribute("aria-live")).toBe("polite");
    await vi.waitFor(() => expect(region.textContent).toBe("Saved from a page"));
  });
});
