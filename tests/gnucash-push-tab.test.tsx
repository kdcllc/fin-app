// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { localToday, sha256Hex, type GnucashBook, type PushPayload } from "../src/core";
import { XML_PUSH_MESSAGE } from "../src/pages/gnucash/PushTab";
import { refusalMessage, usePush } from "../src/pages/gnucash/use-push";
import { GnuCashSetupSection } from "../src/pages/gnucash/GnuCashSetupSection";
import { openTestDb, type TestDb } from "./support/test-db";

const fixture = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "./fixtures/gnucash/full-book-output.json"),
    "utf8",
  ),
) as GnucashBook;

const CHECKING = "a0000000000000000000000000000002";
const ELECTRIC = "a000000000000000000000000000000d";
const BOOK = "/tmp/invented-push-book.gnucash";

const loadStateMock = vi.fn();
const probeMock = vi.fn();
const listAccountsMock = vi.fn();
const readBookMock = vi.fn();
const pushMock = vi.fn();

vi.mock("../src/gnucash-book", () => ({
  gnucashReadBook: (p: string) => readBookMock(p),
  loadGnucashBookState: () => loadStateMock(),
  updateGnucashBookState: async (patch: unknown) => ({
    bookPath: BOOK,
    importAccountGuids: [],
    lastImportAt: null,
    ...(patch as object),
  }),
  gnucashProbeBook: (p: string) => probeMock(p),
  gnucashListAccounts: (p: string) => listAccountsMock(p),
}));
vi.mock("../src/gnucash-push", () => ({
  gnucashPushTransactions: (p: string, payload: PushPayload) => pushMock(p, payload),
}));

let t: TestDb;
let BOOK_HASH = "";
let ids: Record<string, number>;
let errorSpy: ReturnType<typeof vi.spyOn>;

async function mk(name: string, type: "ASSET" | "EXPENSE", guid: string) {
  const root = (await t.repos.ledger.getSystemAccount(
    type === "ASSET" ? "root_asset" : "root_expense",
  ))!;
  return (
    await t.repos.ledger.insertAccount({ name, type, parent_id: root.id, gnucash_guid: guid })
  ).id;
}

async function addTxn(date: string, cents: number): Promise<number> {
  return (
    await t.repos.ledger.insertTransaction({
      date,
      memo: `Invented ${date}`,
      source: "manual",
      check_number: null,
      splits: [
        { account_id: ids.Electric, amount_cents: cents },
        { account_id: ids.Checking, amount_cents: -cents },
      ],
    })
  ).id;
}

beforeEach(async () => {
  t = openTestDb();
  BOOK_HASH = await sha256Hex(new TextEncoder().encode(BOOK));
  ids = {
    Checking: await mk("Checking", "ASSET", CHECKING),
    Electric: await mk("Electric", "EXPENSE", ELECTRIC),
  };
  loadStateMock.mockResolvedValue({ bookPath: BOOK, importAccountGuids: [], lastImportAt: null });
  probeMock.mockResolvedValue({ status: "ok", schemaVersion: 21 });
  listAccountsMock.mockResolvedValue([]);
  readBookMock.mockResolvedValue(fixture);
  pushMock.mockReset();
  errorSpy = vi.spyOn(console, "error");
});

afterEach(() => {
  cleanup();
  t.close();
  vi.restoreAllMocks();
});

async function openPush(user: ReturnType<typeof userEvent.setup>) {
  render(<GnuCashSetupSection repos={t.repos} />);
  await user.click(await screen.findByRole("tab", { name: "Push" }));
  await screen.findByRole("button", { name: "Check" });
}

async function check(user: ReturnType<typeof userEvent.setup>, name = "Check") {
  await user.click(screen.getByRole("button", { name }));
}

function pushPayloadOk(payload: PushPayload) {
  return {
    backupPath: "/tmp/invented.fin-app-backup",
    verified: true,
    written: payload.transactions.map((x) => ({ localId: x.localId, txnGuid: x.txnGuid })),
  };
}

describe("Push tab", () => {
  it("lists a ready candidate ticked, counts it, and Check calls no push", async () => {
    const user = userEvent.setup();
    await addTxn(localToday(), 4858);
    await openPush(user);
    expect(readBookMock).not.toHaveBeenCalled();
    await check(user);
    const box = (await screen.findByRole("checkbox", {
      name: /Push Invented/,
    })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(screen.getByText("Ready")).toBeTruthy();
    expect(screen.getByText(/1 found: 1 ready/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Push 1 transaction" })).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat().join(" ")).not.toMatch(/Maximum update depth/);
  });

  it("disables Push with a reason when nothing is ticked", async () => {
    const user = userEvent.setup();
    await addTxn(localToday(), 4858);
    await openPush(user);
    await check(user);
    await user.click(await screen.findByRole("checkbox", { name: /Push Invented/ }));
    const button = screen.getByRole("button", { name: "Push" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Tick at least one transaction to push.")).toBeTruthy();
  });

  it("pushes after confirming, records the links, and a second check shows already pushed", async () => {
    const user = userEvent.setup();
    const id = await addTxn(localToday(), 4858);
    pushMock.mockImplementation(async (_p: string, payload: PushPayload) => pushPayloadOk(payload));
    await openPush(user);
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Push 1 transaction" }));
    await screen.findByText(
      "Close GnuCash first. fin-app backs up the book, then writes 1 transaction.",
    );
    await user.click(screen.getByRole("button", { name: "Push" }));
    await screen.findByText(/Wrote 1 transaction, verified/);
    expect(screen.getByText(/\/tmp\/invented\.fin-app-backup/)).toBeTruthy();
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect((await t.repos.gnucashPushes.linksFor([id], BOOK_HASH)).length).toBe(1);
    await check(user, "Check again");
    await screen.findByText("Skipped");
    expect(screen.getByText("already pushed")).toBeTruthy();
    const box = screen.getByRole("checkbox", { name: /Push Invented/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(true);
  });

  it("shows a locked refusal and records nothing", async () => {
    const user = userEvent.setup();
    const id = await addTxn(localToday(), 4858);
    pushMock.mockRejectedValue({ code: "locked", message: "lock file present" });
    await openPush(user);
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Push 1 transaction" }));
    await user.click(screen.getByRole("button", { name: "Push" }));
    await screen.findByText("GnuCash has the book open. Close it and try again.");
    expect((await t.repos.gnucashPushes.linksFor([id], BOOK_HASH)).length).toBe(0);
    expect(await t.repos.gnucashPushes.listPushes()).toHaveLength(0);
  });

  it("records the written links on verify_failed and shows the backup path", async () => {
    const user = userEvent.setup();
    const id = await addTxn(localToday(), 4858);
    pushMock.mockImplementation(async (_p: string, payload: PushPayload) => {
      throw {
        code: "verify_failed",
        message:
          "The book was replaced but verification failed (x); the backup is at /tmp/invented-b.fin-app-backup",
        written: payload.transactions.map((x) => ({ localId: x.localId, txnGuid: x.txnGuid })),
      };
    });
    await openPush(user);
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Push 1 transaction" }));
    await user.click(screen.getByRole("button", { name: "Push" }));
    await screen.findByText(/verification failed/);
    expect(screen.getByText(/Backup: \/tmp\/invented-b\.fin-app-backup/)).toBeTruthy();
    await waitFor(async () =>
      expect((await t.repos.gnucashPushes.linksFor([id], BOOK_HASH)).length).toBe(1),
    );
  });

  it("after a successful push, a recording failure clears the list, blocks Push and shows the backup path", async () => {
    const user = userEvent.setup();
    await addTxn(localToday(), 4858);
    pushMock.mockImplementation(async (_p: string, payload: PushPayload) => pushPayloadOk(payload));
    vi.spyOn(t.repos.gnucashPushes, "recordPush").mockRejectedValue(new Error("disk full"));
    await openPush(user);
    await check(user);
    await user.click(await screen.findByRole("button", { name: "Push 1 transaction" }));
    await user.click(screen.getByRole("button", { name: "Push" }));
    await screen.findByText(/The book was updated/);
    expect(screen.getByText(/\/tmp\/invented\.fin-app-backup\. Run Check/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Push \d+ transaction/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Push Invented/ })).toBeNull();
    expect(pushMock).toHaveBeenCalledTimes(1);
  });

  it("shows why an unknown-schema book cannot push instead of waiting forever", async () => {
    const user = userEvent.setup();
    probeMock.mockResolvedValue({ status: "unknown-schema", detail: "99" });
    render(<GnuCashSetupSection repos={t.repos} />);
    await user.click(await screen.findByRole("tab", { name: "Push" }));
    await screen.findByText(/unsupported schema \(99\)/);
    expect(screen.queryByText("Checking linked GnuCash book…")).toBeNull();
  });

  it("shows the XML message and no push controls for an XML book", async () => {
    const user = userEvent.setup();
    probeMock.mockResolvedValue({ status: "xml" });
    render(<GnuCashSetupSection repos={t.repos} />);
    await user.click(await screen.findByRole("tab", { name: "Push" }));
    await screen.findByText(XML_PUSH_MESSAGE);
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
  });
  it("leaves a possible duplicate unticked but tickable, after moving the date back", async () => {
    const user = userEvent.setup();
    await addTxn("2026-01-08", 4858);
    await openPush(user);
    const from = screen.getByRole("textbox", { name: "Push from" });
    await user.clear(from);
    await user.type(from, "2026-01-01");
    await user.tab();
    await check(user);
    const box = (await screen.findByRole("checkbox", {
      name: /Push Invented/,
    })) as HTMLInputElement;
    expect(screen.getByText("May already be in GnuCash")).toBeTruthy();
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Push" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("refusal messages (G9, G6)", () => {
  it("shows the open-and-close message for the writer's leftover-sidecar refusal", () => {
    // the exact text gnucash_writer.rs sends when a journal, WAL or shm file is left next to the book
    const fromWriter = "GnuCash may not have closed the book cleanly; open and close it in GnuCash";
    expect(refusalMessage({ code: "locked", message: fromWriter })).toMatch(
      /open and close it in GnuCash/,
    );
    expect(refusalMessage({ code: "locked", message: "Close GnuCash first" })).toBe(
      "GnuCash has the book open. Close it and try again.",
    );
  });

  it("ends the changed-during-push text with a period", () => {
    expect(refusalMessage({ code: "changed_during_push", message: "x" })).toMatch(/\.$/);
  });
});

describe("Push tab states (G6, G8, G15)", () => {
  it("re-checks when Push from changes after a check, and the probe refreshes after a push", async () => {
    const user = userEvent.setup();
    await addTxn("2026-01-08", 4858);
    await addTxn(localToday(), 1200);
    pushMock.mockImplementation(async (_p: string, payload: PushPayload) => pushPayloadOk(payload));
    await openPush(user);
    await check(user);
    await screen.findByText(/1 found: 1 ready/);
    expect(readBookMock).toHaveBeenCalledTimes(1);
    const from = screen.getByRole("textbox", { name: "Push from" });
    await user.clear(from);
    await user.type(from, "2026-01-01");
    await user.tab();
    await screen.findByText(/2 found/);
    expect(readBookMock.mock.calls.length).toBeGreaterThanOrEqual(2);

    const probesBefore = probeMock.mock.calls.length;
    await user.click(await screen.findByRole("button", { name: /^Push 1 transaction$/ }));
    await user.click(screen.getByRole("button", { name: "Push" }));
    await screen.findByText(/Wrote 1 transaction, verified/);
    await waitFor(() => expect(probeMock.mock.calls.length).toBeGreaterThan(probesBefore));
  });

  it("styles each status chip differently", async () => {
    const user = userEvent.setup();
    await addTxn(localToday(), 4858);
    await addTxn("2026-01-08", 4858);
    await openPush(user);
    const from = screen.getByRole("textbox", { name: "Push from" });
    await user.clear(from);
    await user.type(from, "2026-01-01");
    await user.tab();
    await check(user);
    const ready = await screen.findByText("Ready");
    const dup = screen.getByText("May already be in GnuCash");
    expect(ready.getAttribute("style")).toContain("--color-positive");
    expect(dup.getAttribute("style")).toContain("--color-warning");
    expect(ready.getAttribute("style")).not.toBe(dup.getAttribute("style"));
  });

  it("says the push was recorded when refreshing the book status fails afterwards", async () => {
    const id = await addTxn(localToday(), 4858);
    pushMock.mockImplementation(async (_p: string, payload: PushPayload) => pushPayloadOk(payload));
    const onPushed = vi.fn().mockRejectedValue(new Error("probe unavailable"));
    const { result } = renderHook(() => usePush({ repos: t.repos, bookPath: BOOK, onPushed }));
    await waitFor(() => expect(result.current.pushFrom).not.toBe(""));
    await act(async () => {
      await result.current.check();
    });
    await waitFor(() => expect(result.current.ticked.size).toBe(1));
    await act(async () => {
      await result.current.push();
    });
    expect(result.current.error).toMatch(/The push was recorded/);
    expect(result.current.error).not.toMatch(/could not finish recording/);
    expect(result.current.outcome).not.toBeNull();
    expect((await t.repos.gnucashPushes.linksFor([id], BOOK_HASH)).length).toBe(1);
  });

  it("shows the reason, not 'Push 0 transactions', when there is nothing to push", async () => {
    const user = userEvent.setup();
    await openPush(user);
    await check(user);
    await screen.findByText("There is nothing to push from this date.");
    expect(screen.queryByRole("button", { name: /Push 0/ })).toBeNull();
    const button = screen.getByRole("button", { name: "Push" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-describedby")).toBe("gnucash-push-reason");
  });

  it("tells the user Check works with GnuCash open and Push needs it closed", async () => {
    const user = userEvent.setup();
    await openPush(user);
    expect(screen.getByText(/GnuCash can stay open/)).toBeTruthy();
  });

  it("the XML message says how to convert the book and ends with a period", () => {
    expect(XML_PUSH_MESSAGE).toMatch(/Save As/);
    expect(XML_PUSH_MESSAGE).toMatch(/sqlite3/);
    expect(XML_PUSH_MESSAGE).toMatch(/\.$/);
  });
});
