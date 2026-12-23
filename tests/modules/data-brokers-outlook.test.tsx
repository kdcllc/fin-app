// @vitest-environment jsdom
// The data-brokers Outlook panel: Send as, Test connection and the test email. Invented values only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => structuredClone(h.store.get(k)),
      set: async (k: string, v: unknown) => void h.store.set(k, structuredClone(v)),
      save: async () => undefined,
    };
  }),
}));
vi.mock("../../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/sample/fin-app.db" }),
}));

import { DataBrokersOutlook } from "../../src/modules/data-brokers/DataBrokersOutlook";

const KEY = "/books/sample/fin-app.db::module:data-brokers";
const CLIENT = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const CONN = "cmodule0123456789";

function calls(cmd: string) {
  return h.invoke.mock.calls.filter(([c]) => c === cmd);
}
function savedSendAs(): string | undefined {
  const o = h.store.get("outlook") as { connections: Record<string, { sendAs?: string }> };
  return o.connections[KEY].sendAs;
}

beforeEach(() => {
  h.store.clear();
  h.store.set("outlook", {
    clientId: CLIENT,
    connections: { [KEY]: { connectionId: CONN, address: "pat@outlook.test", name: null } },
  });
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd) => {
    if (cmd === "outlook_has_sign_in") return true;
    if (cmd === "outlook_check_connection") return { address: "pat@outlook.test", name: null };
    return undefined;
  });
});
afterEach(cleanup);

describe("DataBrokersOutlook send as and tests", () => {
  it("saves an alias, shows letters going from it, and clears it on blank", async () => {
    const user = userEvent.setup();
    render(<DataBrokersOutlook onState={() => undefined} />);
    const field = await screen.findByLabelText("Send as (alias)");
    await user.type(field, "letters-alias@outlook.test");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Emails will be sent as letters-alias@outlook.test.");
    expect(savedSendAs()).toBe("letters-alias@outlook.test");
    expect(
      await screen.findByText("letters-alias@outlook.test", { selector: "strong" }),
    ).toBeTruthy();
    await user.clear(screen.getByLabelText("Send as (alias)"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Send as cleared.");
    expect(savedSendAs()).toBeUndefined();
  });

  it("Test connection reads the profile and sends nothing", async () => {
    const user = userEvent.setup();
    render(<DataBrokersOutlook onState={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Test connection" }));
    await screen.findByText("Signed in as pat@outlook.test.");
    expect(calls("outlook_check_connection")[0][1]).toEqual({
      clientId: CLIENT,
      connectionId: CONN,
    });
    expect(calls("outlook_send")).toHaveLength(0);
  });

  it("Send test email goes from the alias to the signed-in address", async () => {
    const o = h.store.get("outlook") as { connections: Record<string, object> };
    o.connections[KEY] = { ...o.connections[KEY], sendAs: "letters-alias@outlook.test" };
    const user = userEvent.setup();
    render(<DataBrokersOutlook onState={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "Send test email" }));
    await screen.findByText(
      "Test email sent from letters-alias@outlook.test to pat@outlook.test. Check that the message shows letters-alias@outlook.test as the sender.",
    );
    expect(calls("outlook_send")[0][1]).toMatchObject({
      message: { to: ["pat@outlook.test"], sendAs: "letters-alias@outlook.test" },
    });
  });

  it("Send test email goes to another address when one is typed, and refuses a bad one", async () => {
    const user = userEvent.setup();
    render(<DataBrokersOutlook onState={() => undefined} />);
    const to = await screen.findByLabelText("Send test email to");
    await user.type(to, "not an address");
    await user.click(screen.getByRole("button", { name: "Send test email" }));
    expect(
      await screen.findByText("Enter one email address, like someone@example.com."),
    ).toBeTruthy();
    expect(calls("outlook_send")).toHaveLength(0);

    await user.clear(to);
    await user.type(to, "other-box@example.test");
    await user.click(screen.getByRole("button", { name: "Send test email" }));
    await screen.findByText(
      "Test email sent from pat@outlook.test to other-box@example.test. Check that inbox.",
    );
    expect(calls("outlook_send")[0][1]).toMatchObject({
      message: { to: ["other-box@example.test"] },
    });
  });
});
