// Outlook shared through the book: the repository against a real migrated test book, and the
// `src/outlook.ts` mirror with the Rust commands and settings.json mocked. All values are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
const mem = vi.hoisted(() => ({ data: new Map<string, unknown>() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => {
        const v = mem.data.get(k);
        return v === undefined ? undefined : structuredClone(v);
      },
      set: async (k: string, v: unknown) => void mem.data.set(k, structuredClone(v)),
      delete: async (k: string) => void mem.data.delete(k),
      save: async () => undefined,
    };
  }),
}));

import {
  loadOutlookSettings,
  outlookHasSignIn,
  outlookKey,
  outlookModuleKey,
  outlookListMessages,
  outlookSend,
  saveOutlookConnection,
  sendAsFor,
  setOutlookBook,
  setOutlookClientId,
  setOutlookSendAs,
} from "../src/outlook";
import { openTestDb, type TestDb } from "./support/test-db";

const BOOK = "/books/sample/fin-app.db";
const CLIENT = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const CONN = "c0123456789abcdef";
const MSG = { to: ["client@example.com"], cc: [], subject: "Hi", body: "Hello", attachments: [] };

/** Password store of "this computer", behind the mocked Rust commands. */
let keyring: Map<string, string>;
/** What `outlook_send` does with the token it finds. */
/** Messages the mocked `outlook_send` received. */
let sent: Record<string, unknown>[];
let sendWith: (token: string | undefined) => void;
/** What `outlook_list_messages` does with the token it finds, and the answer it gives. */
let listWith: (token: string | undefined) => void;
let sendAnswer: unknown;

let t: TestDb;
let businessId: number;

beforeEach(async () => {
  mem.data.clear();
  mem.data.set("bookPath", BOOK);
  keyring = new Map();
  sent = [];
  sendWith = (token) => {
    if (token === undefined) throw { code: "sign_in_expired", message: "expired" };
  };
  listWith = (token) => {
    if (token === undefined) throw { code: "sign_in_expired", message: "expired" };
  };
  sendAnswer = null;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd, args) => {
    const id = args?.connectionId as string;
    switch (cmd) {
      case "outlook_has_sign_in":
        return keyring.has(id);
      case "outlook_export_sign_in":
        return keyring.get(id) ?? null;
      case "outlook_import_sign_in":
        keyring.set(id, args?.refreshToken as string);
        return null;
      case "outlook_send":
        sent.push(args?.message as Record<string, unknown>);
        sendWith(keyring.get(id));
        return sendAnswer;
      case "outlook_list_messages":
        listWith(keyring.get(id));
        return { messages: [], more: false };
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
  t = openTestDb();
  businessId = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Sample Studio')"))
    .lastInsertId as number;
  setOutlookBook(t.repos.outlook);
});

afterEach(() => {
  setOutlookBook(null);
  t.close();
});

describe("outlook repository", () => {
  it("keeps the token while the connection stays the same and clears it on a new one", async () => {
    const repo = t.repos.outlook;
    await repo.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "a@example.com",
      name: null,
    });
    await repo.setToken(CONN, "token-one");
    await repo.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "a@example.com",
      name: "A",
    });
    expect(await repo.tokenFor(CONN)).toBe("token-one");
    await repo.upsert({
      business_id: businessId,
      connection_id: "c-other-000001",
      address: "b@example.com",
      name: null,
    });
    expect(await repo.get(businessId)).toMatchObject({
      connection_id: "c-other-000001",
      refresh_token: null,
    });
  });
});

describe("sharing through the book", () => {
  it("a sign-in saved on one computer is in the book with its token", async () => {
    keyring.set(CONN, "token-from-a");
    await setOutlookClientId(CLIENT);
    await saveOutlookConnection(outlookKey(BOOK, businessId), {
      connectionId: CONN,
      address: "pat@example.com",
      name: "Pat",
    });
    expect(await t.repos.outlook.getClientId()).toBe(CLIENT);
    expect(await t.repos.outlook.get(businessId)).toMatchObject({
      connection_id: CONN,
      address: "pat@example.com",
      refresh_token: "token-from-a",
    });
  });

  it("another computer sees the account and fills its password store from the book", async () => {
    await t.repos.outlook.setClientId(CLIENT);
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await t.repos.outlook.setToken(CONN, "token-from-a");

    const settings = await loadOutlookSettings();
    expect(settings.clientId).toBe(CLIENT);
    expect(settings.connections[outlookKey(BOOK, businessId)]).toEqual({
      connectionId: CONN,
      address: "pat@example.com",
      name: null,
    });
    expect(await outlookHasSignIn(CONN)).toBe(true);
    expect(keyring.get(CONN)).toBe("token-from-a");
  });

  it("a rotated token is written back to the book after a send", async () => {
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await t.repos.outlook.setToken(CONN, "token-old");
    sendWith = (token) => {
      if (token === undefined) throw { code: "sign_in_expired", message: "expired" };
      keyring.set(CONN, "token-rotated");
    };
    await outlookSend(CLIENT, CONN, MSG);
    expect(await t.repos.outlook.tokenFor(CONN)).toBe("token-rotated");
  });

  it("an expired local sign-in is retried once with the book's newer token", async () => {
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await t.repos.outlook.setToken(CONN, "token-new");
    keyring.set(CONN, "token-stale");
    sendWith = (token) => {
      if (token !== "token-new") throw { code: "sign_in_expired", message: "expired" };
    };
    await outlookSend(CLIENT, CONN, MSG);
    expect(keyring.get(CONN)).toBe("token-new");
    expect(invokeMock.mock.calls.filter(([c]) => c === "outlook_send")).toHaveLength(2);
  });

  it("a list with an expired local sign-in is retried once with the book's newer token", async () => {
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await t.repos.outlook.setToken(CONN, "token-new");
    keyring.set(CONN, "token-stale");
    listWith = (token) => {
      if (token !== "token-new") throw { code: "sign_in_expired", message: "expired" };
    };
    const out = await outlookListMessages(CLIENT, CONN, { max: 5 });
    expect(out).toEqual({ messages: [], more: false });
    expect(keyring.get(CONN)).toBe("token-new");
    expect(invokeMock.mock.calls.filter(([c]) => c === "outlook_list_messages")).toHaveLength(2);
  });

  it("a list that gives up when the book has no newer token, and does not retry", async () => {
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await t.repos.outlook.setToken(CONN, "token-same");
    keyring.set(CONN, "token-same");
    listWith = () => {
      throw { code: "sign_in_expired", message: "expired" };
    };
    await expect(outlookListMessages(CLIENT, CONN, { max: 5 })).rejects.toMatchObject({
      code: "sign_in_expired",
    });
    expect(invokeMock.mock.calls.filter(([c]) => c === "outlook_list_messages")).toHaveLength(1);
  });

  it("a rotated token is written back to the book after a list", async () => {
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await t.repos.outlook.setToken(CONN, "token-old");
    keyring.set(CONN, "token-old");
    listWith = () => {
      keyring.set(CONN, "token-rotated");
    };
    await outlookListMessages(CLIENT, CONN, { since: "2026-01-01T00:00:00Z", max: 5 });
    expect(await t.repos.outlook.tokenFor(CONN)).toBe("token-rotated");
    expect(invokeMock).toHaveBeenCalledWith("outlook_list_messages", {
      clientId: CLIENT,
      connectionId: CONN,
      max: 5,
      since: "2026-01-01T00:00:00Z",
    });
  });

  it("a tracked send resolves with the sent copy's Message-ID, also after a token retry", async () => {
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await t.repos.outlook.setToken(CONN, "token-new");
    keyring.set(CONN, "token-stale");
    sendWith = (token) => {
      if (token !== "token-new") throw { code: "sign_in_expired", message: "expired" };
    };
    sendAnswer = { internetMessageId: "<sent-1@outlook.test>" };
    const out = await outlookSend(CLIENT, CONN, { ...MSG, trackingRef: "0a1b2c3d4e" });
    expect(out).toEqual({ internetMessageId: "<sent-1@outlook.test>" });
    expect(sent.at(-1)).toMatchObject({ trackingRef: "0a1b2c3d4e" });
    sendAnswer = { internetMessageId: null };
    expect(await outlookSend(CLIENT, CONN, MSG)).toEqual({});
    sendAnswer = null;
    expect(await outlookSend(CLIENT, CONN, MSG)).toEqual({});
  });

  it("copies this computer's accounts into the book once, and a later disconnect elsewhere sticks", async () => {
    keyring.set(CONN, "token-local");
    mem.data.set("outlook", {
      clientId: CLIENT,
      connections: {
        [outlookKey(BOOK, businessId)]: {
          connectionId: CONN,
          address: "pat@example.com",
          name: null,
        },
      },
    });
    await loadOutlookSettings();
    expect(await t.repos.outlook.get(businessId)).toMatchObject({ refresh_token: "token-local" });

    await t.repos.outlook.remove(businessId); // disconnected on another computer
    const after = await loadOutlookSettings();
    expect(after.connections[outlookKey(BOOK, businessId)]).toBeUndefined();
    expect(await t.repos.outlook.get(businessId)).toBeNull();
  });

  it("disconnecting removes the account from the book", async () => {
    await t.repos.outlook.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "pat@example.com",
      name: null,
    });
    await saveOutlookConnection(outlookKey(BOOK, businessId), null);
    expect(await t.repos.outlook.get(businessId)).toBeNull();
  });
});

describe("one copy, in the book", () => {
  const OTHER_BOOK = "/mnt/elsewhere/fin-app.db";

  it("opening the same book under another path still shows its connection (characterization)", async () => {
    keyring.set(CONN, "token-from-a");
    await setOutlookClientId(CLIENT);
    await saveOutlookConnection(outlookKey(BOOK, businessId), {
      connectionId: CONN,
      address: "pat@example.com",
      name: "Pat",
    });

    // The incident: settings re-pointed at the same book under a new path.
    mem.data.set("bookPath", OTHER_BOOK);
    const settings = await loadOutlookSettings();

    expect(settings.clientId).toBe(CLIENT);
    expect(settings.connections[outlookKey(OTHER_BOOK, businessId)]).toEqual({
      connectionId: CONN,
      address: "pat@example.com",
      name: "Pat",
    });
    expect(settings.connections[outlookKey(BOOK, businessId)]).toBeUndefined();
  });

  it("connecting and disconnecting write the book tables only, never a path-keyed local copy", async () => {
    await setOutlookClientId(CLIENT);
    await saveOutlookConnection(outlookKey(BOOK, businessId), {
      connectionId: CONN,
      address: "pat@example.com",
      name: null,
    });
    expect(mem.data.get("outlook")).toBeUndefined();
    expect((await loadOutlookSettings()).connections[outlookKey(BOOK, businessId)]).toBeDefined();

    await saveOutlookConnection(outlookKey(BOOK, businessId), null);
    expect(mem.data.get("outlook")).toBeUndefined();
    expect(await t.repos.outlook.get(businessId)).toBeNull();
    expect((await loadOutlookSettings()).connections).toEqual({});
  });

  it("the client ID comes from the book alone once one is open", async () => {
    mem.data.set("outlook", { clientId: CLIENT, connections: {} });
    await loadOutlookSettings(); // one-time import copies it into the book
    expect(await t.repos.outlook.getClientId()).toBe(CLIENT);
    await setOutlookClientId(null);
    expect((await loadOutlookSettings()).clientId).toBeNull();
  });
});

describe("send as (alias)", () => {
  const MODULE_CONN = "cmodule0123456789";

  it("is kept while the connection stays, cleared by a new one, and trimmed or cleared on set", async () => {
    const repo = t.repos.outlook;
    await repo.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "a@example.com",
      name: null,
    });
    await repo.setSendAs(businessId, "  alias@outlook.test ");
    expect((await repo.get(businessId))?.send_as).toBe("alias@outlook.test");
    await repo.upsert({
      business_id: businessId,
      connection_id: CONN,
      address: "a@example.com",
      name: "A",
    });
    expect((await repo.get(businessId))?.send_as).toBe("alias@outlook.test");
    await repo.upsert({
      business_id: businessId,
      connection_id: "c-other-000001",
      address: "b@example.com",
      name: null,
    });
    expect((await repo.get(businessId))?.send_as).toBeNull();
    await repo.setSendAs(businessId, "x@outlook.test");
    await repo.setSendAs(businessId, "  ");
    expect((await repo.get(businessId))?.send_as).toBeNull();
  });

  it("is set per business through setOutlookSendAs, read by sendAsFor, and added to a send", async () => {
    const key = outlookKey(BOOK, businessId);
    await saveOutlookConnection(key, { connectionId: CONN, address: "a@example.com", name: null });
    keyring.set(CONN, "token");
    expect(await sendAsFor(CONN)).toBeNull();
    await outlookSend(CLIENT, CONN, MSG);
    expect(sent[0]).not.toHaveProperty("sendAs");

    const settings = await setOutlookSendAs(key, " alias@outlook.test ");
    expect(settings.connections[key].sendAs).toBe("alias@outlook.test");
    expect(await sendAsFor(CONN)).toBe("alias@outlook.test");
    await outlookSend(CLIENT, CONN, MSG);
    expect(sent[1]).toMatchObject({ sendAs: "alias@outlook.test" });

    await expect(setOutlookSendAs(key, "not an address")).rejects.toThrow();
    expect((await t.repos.outlook.get(businessId))?.send_as).toBe("alias@outlook.test");
    await setOutlookSendAs(key, "");
    expect(await sendAsFor(CONN)).toBeNull();
  });

  it("works for the data-brokers account and disappears with a disconnect", async () => {
    setOutlookBook(t.repos.outlook, t.repos.privacyOutlook);
    const key = outlookModuleKey(BOOK, "data-brokers");
    await saveOutlookConnection(key, {
      connectionId: MODULE_CONN,
      address: "pat@example.test",
      name: null,
    });
    const settings = await setOutlookSendAs(key, "letters-alias@outlook.test");
    expect(settings.connections[key].sendAs).toBe("letters-alias@outlook.test");
    expect((await t.repos.privacyOutlook.get())?.send_as).toBe("letters-alias@outlook.test");
    expect(await sendAsFor(MODULE_CONN)).toBe("letters-alias@outlook.test");
    await saveOutlookConnection(key, null);
    expect(await sendAsFor(MODULE_CONN)).toBeNull();
  });
});

describe("the data-brokers module account", () => {
  const MODULE_CONN = "cmodule0123456789";

  beforeEach(() => setOutlookBook(t.repos.outlook, t.repos.privacyOutlook));

  it("is saved to privacy_outlook, listed under its module key, and never kept in a local copy", async () => {
    keyring.set(MODULE_CONN, "token-module");
    await setOutlookClientId(CLIENT);
    const key = outlookModuleKey(BOOK, "data-brokers");
    expect(key).toBe(`${BOOK}::module:data-brokers`);
    await saveOutlookConnection(key, {
      connectionId: MODULE_CONN,
      address: "pat@example.test",
      name: "Pat",
    });
    expect(await t.repos.privacyOutlook.get()).toMatchObject({
      connection_id: MODULE_CONN,
      address: "pat@example.test",
      refresh_token: "token-module",
    });
    expect(mem.data.get("outlook")).toBeUndefined();
    expect((await t.repos.outlook.list()).length).toBe(0);
    expect((await loadOutlookSettings()).connections[key]).toEqual({
      connectionId: MODULE_CONN,
      address: "pat@example.test",
      name: "Pat",
    });

    await saveOutlookConnection(key, null);
    expect(await t.repos.privacyOutlook.get()).toBeNull();
    expect((await loadOutlookSettings()).connections[key]).toBeUndefined();
    expect(mem.data.get("outlook")).toBeUndefined();
  });

  it("fills this computer's sign-in from the book's module token, and a Business connection still round-trips", async () => {
    await t.repos.privacyOutlook.upsert({
      connection_id: MODULE_CONN,
      address: "pat@example.test",
      name: null,
    });
    await t.repos.privacyOutlook.setToken(MODULE_CONN, "token-module");
    expect(await outlookHasSignIn(MODULE_CONN)).toBe(true);
    expect(keyring.get(MODULE_CONN)).toBe("token-module");

    const key = outlookKey(BOOK, businessId);
    await saveOutlookConnection(key, {
      connectionId: CONN,
      address: "biz@example.test",
      name: null,
    });
    const settings = await loadOutlookSettings();
    expect(settings.connections[key]).toMatchObject({ connectionId: CONN });
    expect(Object.keys(settings.connections)).toHaveLength(2);
  });
});
