// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OutlookConnection } from "../src/modules/business/pages/settings/OutlookConnection";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
  failSet: false,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => structuredClone(h.store.get(k)),
      set: async (k: string, v: unknown) => {
        if (h.failSet) throw new Error("disk full");
        h.store.set(k, structuredClone(v));
      },
      save: async () => undefined,
    };
  }),
}));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/fin-app.db" }),
}));

const ID = "11111111-2222-3333-4444-555555555555";
const OTHER_ID = "99999999-2222-3333-4444-555555555555";
const OLD = "c0123456789abcdef";

function seed(connections: Record<string, unknown> = {}, clientId: string | null = ID) {
  h.store.set("outlook", { clientId, connections });
}

function conn(address: string, id = OLD) {
  return { connectionId: id, address, name: null };
}

function calls(cmd: string) {
  return h.invoke.mock.calls.filter(([c]) => c === cmd);
}

function stored(): {
  clientId: string | null;
  connections: Record<string, { connectionId: string; address: string }>;
} {
  return h.store.get("outlook") as never;
}

/** `outlook_connect` waits until the test settles it. */
function holdConnect() {
  const gate: {
    resolve: (a: { address: string; name: null }) => void;
    reject: (e: unknown) => void;
  } = {
    resolve: () => {},
    reject: () => {},
  };
  h.invoke.mockImplementation(async (cmd) => {
    if (cmd === "outlook_connect") {
      return new Promise((res, rej) => {
        gate.resolve = res as never;
        gate.reject = rej;
      });
    }
    if (cmd === "outlook_has_sign_in") return true;
    return undefined;
  });
  return gate;
}

beforeEach(() => {
  h.store.clear();
  h.failSet = false;
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd) => (cmd === "outlook_has_sign_in" ? true : undefined));
});

afterEach(cleanup);

describe("Outlook connection (Email tab)", () => {
  it("not connected: Connect is off with a reason until a valid ID is saved", async () => {
    seed({}, null);
    const user = userEvent.setup();
    render(<OutlookConnection businessId={1} />);
    const connect = await screen.findByRole("button", { name: "Connect Outlook…" });
    expect((connect as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Enter a valid application \(client\) ID/)).toBeTruthy();
    expect(screen.getByText(/Not a secret/)).toBeTruthy();
    await user.type(screen.getByLabelText("Application (client) ID"), "not-a-guid");
    await user.click(screen.getByRole("button", { name: "Save ID" }));
    expect(await screen.findByText(/looks like 11111111/)).toBeTruthy();
    expect(stored().clientId).toBeNull();
    await user.clear(screen.getByLabelText("Application (client) ID"));
    await user.type(screen.getByLabelText("Application (client) ID"), ID);
    await user.click(screen.getByRole("button", { name: "Save ID" }));
    await screen.findByText("Application ID saved.");
    expect(stored().clientId).toBe(ID);
    expect(
      (screen.getByRole("button", { name: "Connect Outlook…" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("connects, waits with a Cancel, and saves the account at once", async () => {
    seed();
    const gate = holdConnect();
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Connect Outlook…" }));
    expect(await screen.findByText("Finish signing in in your browser")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    const args = calls("outlook_connect")[0][1] as { clientId: string; connectionId: string };
    expect(args.clientId).toBe(ID);
    gate.resolve({ address: "me@mine.example.com", name: null });
    expect(await screen.findByText("me@mine.example.com")).toBeTruthy();
    expect(stored().connections["/books/fin-app.db::7"]).toMatchObject({
      address: "me@mine.example.com",
      connectionId: args.connectionId,
    });
    expect(calls("outlook_disconnect")).toHaveLength(0);
    expect(screen.getByText(/every computer that opens this book can send/)).toBeTruthy();
  });

  it("Cancel stops the wait without an error", async () => {
    seed();
    const gate = holdConnect();
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Connect Outlook…" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(calls("outlook_cancel_connect")).toHaveLength(1);
    gate.reject({ code: "cancelled", message: "x" });
    await screen.findByRole("button", { name: "Connect Outlook…" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stored().connections).toEqual({});
  });

  it("leaving while waiting cancels, and a late sign-in is removed, not saved", async () => {
    seed();
    const gate = holdConnect();
    const user = userEvent.setup();
    const view = render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Connect Outlook…" }));
    await screen.findByText("Finish signing in in your browser");
    view.unmount();
    expect(calls("outlook_cancel_connect")).toHaveLength(1);
    gate.resolve({ address: "late@mine.example.com", name: null });
    await waitFor(() => expect(calls("outlook_disconnect")).toHaveLength(1));
    const newId = (calls("outlook_connect")[0][1] as { connectionId: string }).connectionId;
    expect(calls("outlook_disconnect")[0][1]).toEqual({ connectionId: newId });
    expect(stored().connections).toEqual({});
  });

  it("Connect another account removes the old sign-in only after the save succeeded", async () => {
    seed({ "/books/fin-app.db::7": conn("old@mine.example.com") });
    const gate = holdConnect();
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Connect another account" }));
    await screen.findByText("Finish signing in in your browser");
    expect(calls("outlook_disconnect")).toHaveLength(0);
    gate.resolve({ address: "new@mine.example.com", name: null });
    await screen.findByText("new@mine.example.com");
    expect(calls("outlook_disconnect")).toEqual([["outlook_disconnect", { connectionId: OLD }]]);
    expect(stored().connections["/books/fin-app.db::7"].address).toBe("new@mine.example.com");
  });

  it("a failed save removes the new sign-in and keeps the old account", async () => {
    seed({ "/books/fin-app.db::7": conn("old@mine.example.com") });
    const gate = holdConnect();
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Connect another account" }));
    await screen.findByText("Finish signing in in your browser");
    h.failSet = true;
    gate.resolve({ address: "new@mine.example.com", name: null });
    await screen.findByText(/could not be saved/);
    const newId = (calls("outlook_connect")[0][1] as { connectionId: string }).connectionId;
    expect(calls("outlook_disconnect")).toEqual([["outlook_disconnect", { connectionId: newId }]]);
    expect(stored().connections["/books/fin-app.db::7"].address).toBe("old@mine.example.com");
  });

  it("Disconnect asks first, then forgets the account and its sign-in", async () => {
    seed({ "/books/fin-app.db::7": conn("old@mine.example.com") });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Disconnect" }));
    const dlg = within(await screen.findByRole("dialog"));
    await user.click(dlg.getByRole("button", { name: "Keep connected" }));
    expect(calls("outlook_disconnect")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }),
    );
    await screen.findByRole("button", { name: "Connect Outlook…" });
    expect(stored().connections).toEqual({});
    expect(calls("outlook_disconnect")).toEqual([["outlook_disconnect", { connectionId: OLD }]]);
  });

  it("two businesses keep different accounts", async () => {
    seed({
      "/books/fin-app.db::1": conn("one@mine.example.com", "c1111111111111111"),
      "/books/fin-app.db::2": conn("two@mine.example.com", "c2222222222222222"),
    });
    const first = render(<OutlookConnection businessId={1} />);
    expect(await screen.findByText("one@mine.example.com")).toBeTruthy();
    first.unmount();
    render(<OutlookConnection businessId={2} />);
    expect(await screen.findByText("two@mine.example.com")).toBeTruthy();
    expect(screen.queryByText("one@mine.example.com")).toBeNull();
  });

  it("a missing sign-in in the password store is reported with Connect again", async () => {
    seed({ "/books/fin-app.db::7": conn("old@mine.example.com") });
    h.invoke.mockImplementation(async (cmd) => (cmd === "outlook_has_sign_in" ? false : undefined));
    render(<OutlookConnection businessId={7} />);
    expect(await screen.findByText(/password store has no sign-in/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect again" })).toBeTruthy();
  });

  it("Send test email sends a short message to the connected address", async () => {
    seed({ "/books/fin-app.db::7": conn("owner@mine.example.com") });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Send test email" }));
    await screen.findByText(
      "Test email sent from owner@mine.example.com to owner@mine.example.com. Check that inbox.",
    );
    const sent = calls("outlook_send");
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).toMatchObject({
      clientId: ID,
      connectionId: OLD,
      message: { to: ["owner@mine.example.com"], cc: [], attachments: [] },
    });
  });

  it("Send test email names the problem when it fails", async () => {
    seed({ "/books/fin-app.db::7": conn("owner@mine.example.com") });
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "outlook_has_sign_in") return true;
      if (cmd === "outlook_send") return Promise.reject({ code: "sign_in_expired", message: "x" });
      return undefined;
    });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Send test email" }));
    expect(await screen.findByText(/^Test email not sent: /)).toBeTruthy();
    expect(screen.queryByText(/Test email sent/)).toBeNull();
  });

  it("saves a Send as alias, shows it in the Connected line, and a blank clears it", async () => {
    seed({ "/books/fin-app.db::7": conn("owner@mine.example.com") });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    const field = await screen.findByLabelText("Send as (alias)");
    expect(screen.getByText(/Blank sends as owner@mine.example.com\./)).toBeTruthy();
    await user.type(field, "alias@outlook.test");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Emails will be sent as alias@outlook.test.");
    expect((stored().connections["/books/fin-app.db::7"] as { sendAs?: string }).sendAs).toBe(
      "alias@outlook.test",
    );
    expect(await screen.findByText("alias@outlook.test", { selector: "strong" })).toBeTruthy();
    await user.clear(field);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Send as cleared.");
    expect(
      (stored().connections["/books/fin-app.db::7"] as { sendAs?: string }).sendAs,
    ).toBeUndefined();
  });

  it("refuses an alias that is not one address and saves nothing", async () => {
    seed({ "/books/fin-app.db::7": conn("owner@mine.example.com") });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.type(await screen.findByLabelText("Send as (alias)"), "two@a.test, b@c.test");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Enter one email address/)).toBeTruthy();
    expect(
      (stored().connections["/books/fin-app.db::7"] as { sendAs?: string }).sendAs,
    ).toBeUndefined();
  });

  it("Send test email goes out from the alias and says what to check", async () => {
    seed({
      "/books/fin-app.db::7": { ...conn("owner@mine.example.com"), sendAs: "alias@outlook.test" },
    });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Send test email" }));
    await screen.findByText(
      "Test email sent from alias@outlook.test to owner@mine.example.com. Check that the message shows alias@outlook.test as the sender.",
    );
    expect(calls("outlook_send")[0][1]).toMatchObject({
      message: { to: ["owner@mine.example.com"], sendAs: "alias@outlook.test" },
    });
  });

  it("Test connection checks the sign-in without sending and reports the account", async () => {
    seed({ "/books/fin-app.db::7": conn("owner@mine.example.com") });
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "outlook_has_sign_in") return true;
      if (cmd === "outlook_check_connection")
        return { address: "primary@outlook.test", name: null };
      return undefined;
    });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Test connection" }));
    await screen.findByText("Signed in as primary@outlook.test.");
    expect(calls("outlook_check_connection")[0][1]).toEqual({ clientId: ID, connectionId: OLD });
    expect(calls("outlook_send")).toHaveLength(0);
  });

  it("Test connection names the problem when the sign-in has expired", async () => {
    seed({ "/books/fin-app.db::7": conn("owner@mine.example.com") });
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "outlook_has_sign_in") return true;
      if (cmd === "outlook_check_connection")
        return Promise.reject({ code: "sign_in_expired", message: "x" });
      return undefined;
    });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/^Connection test failed: /)).toBeTruthy();
  });

  it("admin_approval explains the one-time approval", async () => {
    seed();
    const gate = holdConnect();
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    await user.click(await screen.findByRole("button", { name: "Connect Outlook…" }));
    await screen.findByText("Finish signing in in your browser");
    gate.reject({ code: "admin_approval", message: "x" });
    expect(
      await screen.findByText(/administrator of your organization must approve fin-app once/),
    ).toBeTruthy();
  });

  it("changing the ID offers to remove the sign-ins made with the old one", async () => {
    seed({ "/books/fin-app.db::7": conn("old@mine.example.com") });
    const user = userEvent.setup();
    render(<OutlookConnection businessId={7} />);
    const field = await screen.findByLabelText("Application (client) ID");
    await user.clear(field);
    await user.type(field, OTHER_ID);
    await user.click(screen.getByRole("button", { name: "Save ID" }));
    const dlg = within(await screen.findByRole("dialog"));
    expect(dlg.getByText(/must connect again/)).toBeTruthy();
    await user.click(dlg.getByRole("button", { name: "Change and remove sign-ins" }));
    await screen.findByText(/old sign-ins were removed/);
    expect(stored().clientId).toBe(OTHER_ID);
    expect(stored().connections).toEqual({});
    expect(calls("outlook_disconnect")).toEqual([["outlook_disconnect", { connectionId: OLD }]]);
  });

  it("an unsaved business cannot connect", async () => {
    seed();
    render(<OutlookConnection businessId={null} />);
    expect(await screen.findByText(/Save the business first/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Connect Outlook…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
