import { describe, expect, it } from "vitest";
import {
  PINNED_TAB_ID,
  initialTabState,
  pageTabId,
  reconcileTabId,
  registerTabId,
  tabReducer,
  type TabAction,
  type TabState,
} from "../../src/shell/tab-model";

function run(actions: TabAction[], from: TabState = initialTabState()): TabState {
  return actions.reduce(tabReducer, from);
}

const ids = (s: TabState) => s.tabs.map((t) => t.id);

describe("tab model", () => {
  it("starts with only the pinned dashboard tab active", () => {
    const s = initialTabState();
    expect(s.activeId).toBe(PINNED_TAB_ID);
    expect(s.tabs).toEqual([{ id: PINNED_TAB_ID, kind: "page", pageId: "dashboard" }]);
  });

  it("selectPage changes the pinned tab's page and activates it", () => {
    const s = run([
      { type: "openRegister", accountId: 5 },
      { type: "selectPage", pageId: "reports" },
    ]);
    expect(s.activeId).toBe(PINNED_TAB_ID);
    expect(s.tabs[0].pageId).toBe("reports");
    expect(ids(s)).toEqual([PINNED_TAB_ID, registerTabId(5)]);
  });

  it("openPageTab adds a labelled page tab once per key and updates it when reopened", () => {
    const open = (label: string): TabAction => ({
      type: "openPageTab",
      pageId: "invoices",
      key: "7",
      label,
      params: { invoiceId: 7 },
    });
    const s = run([
      open("Draft invoice"),
      { type: "select", id: PINNED_TAB_ID },
      open("Invoice 12"),
    ]);
    expect(ids(s)).toEqual([PINNED_TAB_ID, pageTabId("invoices", "7")]);
    expect(s.activeId).toBe(pageTabId("invoices", "7"));
    expect(s.tabs[1]).toEqual({
      id: "pageTab:invoices:7",
      kind: "pageTab",
      pageId: "invoices",
      label: "Invoice 12",
      params: { invoiceId: 7 },
    });
    const closed = run([{ type: "close", id: pageTabId("invoices", "7") }], s);
    expect(ids(closed)).toEqual([PINNED_TAB_ID]);
  });

  it("openRegister appends a register tab and activates it", () => {
    const s = run([{ type: "openRegister", accountId: 5 }]);
    expect(s.tabs[1]).toEqual({ id: "register:5", kind: "register", accountId: 5 });
    expect(s.activeId).toBe("register:5");
  });

  it("openRegister de-duplicates per account and re-focuses the existing tab", () => {
    const s = run([
      { type: "openRegister", accountId: 5 },
      { type: "openRegister", accountId: 6 },
      { type: "openRegister", accountId: 5 },
    ]);
    expect(ids(s)).toEqual([PINNED_TAB_ID, "register:5", "register:6"]);
    expect(s.activeId).toBe("register:5");
  });

  it("openReconcile appends and de-duplicates per account, separately from register tabs", () => {
    const s = run([
      { type: "openRegister", accountId: 5 },
      { type: "openReconcile", accountId: 5 },
      { type: "openReconcile", accountId: 5 },
    ]);
    expect(ids(s)).toEqual([PINNED_TAB_ID, "register:5", reconcileTabId(5)]);
    expect(s.tabs[2]).toEqual({ id: "reconcile:5", kind: "reconcile", accountId: 5 });
    expect(s.activeId).toBe("reconcile:5");
  });

  it("closing the active tab activates the tab to its left", () => {
    const s = run([
      { type: "openRegister", accountId: 1 },
      { type: "openRegister", accountId: 2 },
      { type: "openRegister", accountId: 3 },
      { type: "select", id: "register:2" },
      { type: "close", id: "register:2" },
    ]);
    expect(ids(s)).toEqual([PINNED_TAB_ID, "register:1", "register:3"]);
    expect(s.activeId).toBe("register:1");
  });

  it("closing the first closable tab falls back to the pinned tab", () => {
    const s = run([
      { type: "openRegister", accountId: 1 },
      { type: "close", id: "register:1" },
    ]);
    expect(ids(s)).toEqual([PINNED_TAB_ID]);
    expect(s.activeId).toBe(PINNED_TAB_ID);
  });

  it("closing an inactive tab keeps the active tab", () => {
    const s = run([
      { type: "openRegister", accountId: 1 },
      { type: "openRegister", accountId: 2 },
      { type: "close", id: "register:1" },
    ]);
    expect(ids(s)).toEqual([PINNED_TAB_ID, "register:2"]);
    expect(s.activeId).toBe("register:2");
  });

  it("the pinned tab cannot be closed, by id or as the active tab", () => {
    const start = initialTabState();
    expect(tabReducer(start, { type: "close", id: PINNED_TAB_ID })).toBe(start);
    expect(tabReducer(start, { type: "closeActive" })).toBe(start);
  });

  it("closing an unknown id is a no-op", () => {
    const start = run([{ type: "openRegister", accountId: 1 }]);
    expect(tabReducer(start, { type: "close", id: "register:99" })).toBe(start);
  });

  it("closeActive closes the active closable tab", () => {
    const s = run([{ type: "openReconcile", accountId: 4 }, { type: "closeActive" }]);
    expect(ids(s)).toEqual([PINNED_TAB_ID]);
    expect(s.activeId).toBe(PINNED_TAB_ID);
  });

  it("select activates an existing tab and ignores unknown ids", () => {
    const start = run([{ type: "openRegister", accountId: 1 }]);
    expect(tabReducer(start, { type: "select", id: PINNED_TAB_ID }).activeId).toBe(PINNED_TAB_ID);
    expect(tabReducer(start, { type: "select", id: "nope" })).toBe(start);
  });

  it("cycle moves forward and backward and wraps around", () => {
    const start = run([
      { type: "openRegister", accountId: 1 },
      { type: "openRegister", accountId: 2 },
    ]);
    expect(start.activeId).toBe("register:2");
    expect(tabReducer(start, { type: "cycle", delta: 1 }).activeId).toBe(PINNED_TAB_ID);
    const atPinned = tabReducer(start, { type: "cycle", delta: 1 });
    expect(tabReducer(atPinned, { type: "cycle", delta: -1 }).activeId).toBe("register:2");
    expect(tabReducer(start, { type: "cycle", delta: -1 }).activeId).toBe("register:1");
  });

  it("cycle on a single tab stays put", () => {
    expect(tabReducer(initialTabState(), { type: "cycle", delta: 1 }).activeId).toBe(PINNED_TAB_ID);
  });
  describe("openRegister with a transaction to focus", () => {
    it("a new tab gets focus with seq 1", () => {
      const s = run([{ type: "openRegister", accountId: 5, transactionId: 40 }]);
      expect(s.tabs[1]).toEqual({
        id: "register:5",
        kind: "register",
        accountId: 5,
        focus: { transactionId: 40, seq: 1 },
      });
      expect(s.activeId).toBe("register:5");
    });

    it("an existing tab without focus gets seq 1 and is activated, not duplicated", () => {
      const s = run([
        { type: "openRegister", accountId: 5 },
        { type: "openRegister", accountId: 6 },
        { type: "openRegister", accountId: 5, transactionId: 41 },
      ]);
      expect(ids(s)).toEqual([PINNED_TAB_ID, "register:5", "register:6"]);
      expect(s.activeId).toBe("register:5");
      expect(s.tabs[1].focus).toEqual({ transactionId: 41, seq: 1 });
      expect(s.tabs[2].focus).toBeUndefined();
    });

    it("each request bumps seq, even for the same transaction", () => {
      const s = run([
        { type: "openRegister", accountId: 5, transactionId: 40 },
        { type: "openRegister", accountId: 5, transactionId: 40 },
        { type: "openRegister", accountId: 5, transactionId: 42 },
      ]);
      expect(s.tabs[1].focus).toEqual({ transactionId: 42, seq: 3 });
    });

    it("openRegister without a transaction keeps an existing tab's focus", () => {
      const s = run([
        { type: "openRegister", accountId: 5, transactionId: 40 },
        { type: "selectPage", pageId: "search" },
        { type: "openRegister", accountId: 5 },
      ]);
      expect(s.activeId).toBe("register:5");
      expect(s.tabs[1].focus).toEqual({ transactionId: 40, seq: 1 });
    });

    it("a plain openRegister on a new tab sets no focus", () => {
      const s = run([{ type: "openRegister", accountId: 7 }]);
      expect(s.tabs[1]).not.toHaveProperty("focus");
    });
  });
});
