// Both sides of the Tauri boundary read tests/fixtures/data-brokers-ipc.json (the Rust side is
// src-tauri/src/data_brokers_ipc_tests.rs), so a renamed command, argument, field or code fails
// here or there.
import { beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/data-brokers-ipc.json";

const invokeMock = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

import {
  DataBrokersIpcError,
  fetchCatalog,
  readExport,
  tavilyClearKey,
  tavilyKeyStatus,
  tavilySearch,
  tavilySetKey,
  toDataBrokersIpcError,
} from "../src/modules/data-brokers/ipc";

const C = fixture.commands;

beforeEach(() => invokeMock.mockReset());

function lastCall() {
  expect(invokeMock).toHaveBeenCalledTimes(1);
  return invokeMock.mock.calls[0];
}

describe("data brokers commands against the shared fixture", () => {
  it("key status takes no arguments and returns the fixture result", async () => {
    invokeMock.mockResolvedValue(C.data_brokers_tavily_key_status.result);
    expect(await tavilyKeyStatus()).toEqual(C.data_brokers_tavily_key_status.result);
    expect(lastCall()).toEqual(["data_brokers_tavily_key_status", undefined]);
  });

  it("set key sends the fixture arguments", async () => {
    invokeMock.mockResolvedValue(null);
    await tavilySetKey(C.data_brokers_tavily_set_key.args.key);
    expect(lastCall()).toEqual(["data_brokers_tavily_set_key", C.data_brokers_tavily_set_key.args]);
  });

  it("clear key takes no arguments", async () => {
    invokeMock.mockResolvedValue(null);
    await tavilyClearKey();
    expect(lastCall()).toEqual(["data_brokers_tavily_clear_key", undefined]);
  });

  it("search sends the fixture arguments and returns the fixture result", async () => {
    invokeMock.mockResolvedValue(C.data_brokers_tavily_search.result);
    const a = C.data_brokers_tavily_search.args;
    const out = await tavilySearch(a.query, a.includeDomains, a.maxResults);
    expect(out).toEqual(C.data_brokers_tavily_search.result);
    expect(lastCall()).toEqual(["data_brokers_tavily_search", a]);
  });

  it("fetch catalog sends no arguments and returns the body text", async () => {
    invokeMock.mockResolvedValue(C.data_brokers_fetch_catalog.result);
    expect(await fetchCatalog()).toBe(C.data_brokers_fetch_catalog.result);
    expect(lastCall()).toEqual(["data_brokers_fetch_catalog", undefined]);
  });

  it("read export sends the fixture arguments and returns the fixture result", async () => {
    invokeMock.mockResolvedValue(C.data_brokers_read_export.result);
    const out = await readExport(C.data_brokers_read_export.args.dir);
    expect(out).toEqual(C.data_brokers_read_export.result);
    expect(lastCall()).toEqual(["data_brokers_read_export", C.data_brokers_read_export.args]);
  });
});

describe("data brokers errors", () => {
  it("every fixture error maps to a typed error with the same code and message", async () => {
    for (const e of fixture.errors) {
      invokeMock.mockReset();
      invokeMock.mockRejectedValueOnce({ ...e });
      const err = await tavilyKeyStatus().catch((x: unknown) => x);
      expect(err).toBeInstanceOf(DataBrokersIpcError);
      expect((err as DataBrokersIpcError).code).toBe(e.code);
      expect((err as DataBrokersIpcError).message).toBe(e.message);
    }
  });

  it("an unknown shape becomes a rejected error without leaking the original", () => {
    for (const bad of ["boom", null, { code: "mystery", message: "secret" }, new Error("x")]) {
      const err = toDataBrokersIpcError(bad);
      expect(err.code).toBe("rejected");
      expect(err.message).toBe("The request failed.");
    }
  });
});
