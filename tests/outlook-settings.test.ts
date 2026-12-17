import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

/** One shared in-memory settings.json, with a delay so racing writes would interleave. */
const mem = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  failGet: false,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => {
        if (mem.failGet) throw new Error("disk gone");
        await new Promise((r) => setTimeout(r, 5));
        const v = mem.data.get(k);
        return v === undefined ? undefined : structuredClone(v);
      },
      set: async (k: string, v: unknown) => {
        await new Promise((r) => setTimeout(r, 5));
        mem.data.set(k, structuredClone(v));
      },
      delete: async (k: string) => void mem.data.delete(k),
      save: async () => undefined,
    };
  }),
}));

import {
  OutlookError,
  loadOutlookSettings,
  newConnectionId,
  normalizeOutlookSettings,
  outlookConnect,
  outlookKey,
  outlookSend,
  saveOutlookConnection,
  setOutlookClientId,
  toOutlookError,
} from "../src/outlook";

const CONN = { connectionId: "c0123456789abcdef", address: "pat@example.com", name: "Pat Example" };

beforeEach(() => {
  mem.data.clear();
  mem.failGet = false;
  invokeMock.mockReset();
});

describe("normalizeOutlookSettings", () => {
  it("falls back to defaults for anything that is not an object", () => {
    for (const bad of [undefined, null, 5, "x", []]) {
      expect(normalizeOutlookSettings(bad)).toEqual({ clientId: null, connections: {} });
    }
  });

  it("keeps valid fields and drops broken ones", () => {
    const out = normalizeOutlookSettings({
      clientId: "  0a1b2c3d-4e5f-6789-abcd-ef0123456789 ",
      connections: {
        good: CONN,
        noName: { connectionId: "c0123456789abcdef", address: "a@example.com" },
        badId: { ...CONN, connectionId: "../x" },
        noAddress: { ...CONN, address: " " },
        notObject: 7,
        nul: null,
      },
    });
    expect(out.clientId).toBe("0a1b2c3d-4e5f-6789-abcd-ef0123456789");
    expect(Object.keys(out.connections).sort()).toEqual(["good", "noName"]);
    expect(out.connections.noName.name).toBeNull();
  });

  it("ignores a connections value that is not an object and an empty client id", () => {
    expect(normalizeOutlookSettings({ clientId: "", connections: [1, 2] })).toEqual({
      clientId: null,
      connections: {},
    });
    expect(normalizeOutlookSettings({ connections: "x" }).connections).toEqual({});
  });

  it("never lets a stored __proto__ key change the prototype", () => {
    const raw = JSON.parse(`{"connections":{"__proto__":${JSON.stringify(CONN)}}}`);
    const out = normalizeOutlookSettings(raw);
    expect(Object.getPrototypeOf(out.connections)).toBe(Object.prototype);
    expect(Object.keys(out.connections)).toEqual(["__proto__"]);
  });
});

describe("loadOutlookSettings", () => {
  it("returns defaults when nothing is stored or the read fails", async () => {
    expect(await loadOutlookSettings()).toEqual({ clientId: null, connections: {} });
    mem.failGet = true;
    await expect(loadOutlookSettings()).resolves.toEqual({ clientId: null, connections: {} });
  });
});

describe("saving", () => {
  it("keys connections by book path and business and removes them", async () => {
    const key = outlookKey("/books/a.db", 3);
    expect(key).toBe("/books/a.db::3");
    await saveOutlookConnection(key, CONN);
    expect((await loadOutlookSettings()).connections[key]).toEqual(CONN);
    await saveOutlookConnection(key, null);
    expect((await loadOutlookSettings()).connections).toEqual({});
  });

  it("does not lose changes made one right after the other", async () => {
    await Promise.all([
      setOutlookClientId("0a1b2c3d-4e5f-6789-abcd-ef0123456789"),
      saveOutlookConnection("k1", CONN),
      saveOutlookConnection("k2", { ...CONN, connectionId: "c9999999999999999" }),
    ]);
    const s = await loadOutlookSettings();
    expect(s.clientId).toBe("0a1b2c3d-4e5f-6789-abcd-ef0123456789");
    expect(Object.keys(s.connections).sort()).toEqual(["k1", "k2"]);
  });

  it("keeps working after a failed change and refuses a broken connection", async () => {
    await expect(saveOutlookConnection("k", { ...CONN, connectionId: "bad" })).rejects.toThrow(
      "invalid Outlook connection",
    );
    await saveOutlookConnection("k", CONN);
    expect(Object.keys((await loadOutlookSettings()).connections)).toEqual(["k"]);
  });

  it("stores no token-like field", async () => {
    await saveOutlookConnection("k", { ...CONN, refreshToken: "SECRET" } as typeof CONN);
    expect(JSON.stringify([...mem.data.values()])).not.toContain("SECRET");
  });

  it("clears the client id with null or blank", async () => {
    await setOutlookClientId("abc");
    await setOutlookClientId("  ");
    expect((await loadOutlookSettings()).clientId).toBeNull();
  });
});

describe("commands", () => {
  it("passes arguments by name and returns the account", async () => {
    invokeMock.mockResolvedValue({ address: "pat@example.com", name: null });
    await expect(outlookConnect("cid", "conn")).resolves.toEqual({
      address: "pat@example.com",
      name: null,
    });
    expect(invokeMock).toHaveBeenCalledWith("outlook_connect", {
      clientId: "cid",
      connectionId: "conn",
    });
  });

  it("turns a rejected command into an OutlookError with a code", async () => {
    invokeMock.mockRejectedValue({ code: "busy", message: "later", retryAfterSecs: 30 });
    const err = await outlookSend("c", "n", {
      to: [],
      cc: [],
      subject: "",
      body: "",
      attachments: [],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OutlookError);
    expect(err).toMatchObject({ code: "busy", message: "later", retryAfterSecs: 30 });
    expect(toOutlookError("boom")).toMatchObject({ code: "rejected" });
    expect(toOutlookError({ code: "nope" })).toMatchObject({ code: "rejected" });
  });

  it("makes ids that match the backend pattern", () => {
    const a = newConnectionId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(newConnectionId()).not.toBe(a);
  });
});
