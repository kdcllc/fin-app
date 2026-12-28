// Both sides of the Tauri boundary read tests/fixtures/outlook-ipc.json (the Rust side is
// src-tauri/src/outlook_ipc_tests.rs), so a renamed command, argument, field or code fails here
// or there.
import { beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/outlook-ipc.json";

const invokeMock = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return { get: async () => undefined, set: async () => undefined, save: async () => undefined };
  }),
}));

import {
  OutlookError,
  outlookCancelConnect,
  outlookCheckConnection,
  outlookConnect,
  outlookDisconnect,
  outlookHasSignIn,
  outlookListMessages,
  outlookSend,
  toOutlookError,
  type OutlookMessage,
} from "../src/outlook";

const C = fixture.commands;

beforeEach(() => invokeMock.mockReset());

function lastCall() {
  expect(invokeMock).toHaveBeenCalledTimes(1);
  return invokeMock.mock.calls[0];
}

describe("outlook commands against the shared fixture", () => {
  it("outlook_connect sends the fixture arguments and returns the fixture result", async () => {
    invokeMock.mockResolvedValue(C.outlook_connect.result);
    const out = await outlookConnect(
      C.outlook_connect.args.clientId,
      C.outlook_connect.args.connectionId,
    );
    expect(out).toEqual(C.outlook_connect.result);
    expect(lastCall()).toEqual(["outlook_connect", C.outlook_connect.args]);
  });

  it("outlook_connect adds readMail only when asked, next to the fixture arguments", async () => {
    invokeMock.mockResolvedValue(C.outlook_connect.result);
    await outlookConnect(
      C.outlook_connect.args.clientId,
      C.outlook_connect.args.connectionId,
      true,
    );
    expect(lastCall()).toEqual(["outlook_connect", { ...C.outlook_connect.args, readMail: true }]);
    expect(C.outlook_connect.optionalArgs).toEqual(["readMail"]);
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(C.outlook_connect.result);
    await outlookConnect(
      C.outlook_connect.args.clientId,
      C.outlook_connect.args.connectionId,
      false,
    );
    expect(lastCall()).toEqual(["outlook_connect", C.outlook_connect.args]);
  });

  it("outlook_list_messages sends the fixture arguments and returns the fixture result", async () => {
    invokeMock.mockResolvedValue(C.outlook_list_messages.result);
    const a = C.outlook_list_messages.args;
    const out = await outlookListMessages(a.clientId, a.connectionId, {
      since: a.since,
      max: a.max,
    });
    expect(out).toEqual(C.outlook_list_messages.result);
    expect(lastCall()).toEqual(["outlook_list_messages", a]);
  });

  it("outlook_list_messages leaves since out when not given", async () => {
    invokeMock.mockResolvedValue({ messages: [], more: false });
    const a = C.outlook_list_messages.args;
    await outlookListMessages(a.clientId, a.connectionId, { max: 5 });
    expect(lastCall()).toEqual([
      "outlook_list_messages",
      { clientId: a.clientId, connectionId: a.connectionId, max: 5 },
    ]);
  });

  it("outlook_cancel_connect takes no arguments", async () => {
    invokeMock.mockResolvedValue(C.outlook_cancel_connect.result);
    await outlookCancelConnect();
    const [cmd, args] = lastCall();
    expect(cmd).toBe("outlook_cancel_connect");
    expect(args).toBeUndefined();
    expect(C.outlook_cancel_connect.args).toBeNull();
  });

  it("outlook_send passes the sent copy's conversation id through, and omits it when absent", async () => {
    invokeMock.mockResolvedValue({
      internetMessageId: "<s@outlook.test>",
      conversationId: "conv-1",
    });
    const msg = { to: ["a@example.org"], cc: [], subject: "S", body: "B", attachments: [] };
    expect(
      await outlookSend(C.outlook_send.args.clientId, C.outlook_send.args.connectionId, msg),
    ).toEqual({
      internetMessageId: "<s@outlook.test>",
      conversationId: "conv-1",
    });
    invokeMock.mockResolvedValue({ internetMessageId: null });
    expect(
      await outlookSend(C.outlook_send.args.clientId, C.outlook_send.args.connectionId, msg),
    ).toEqual({});
  });

  it("outlook_send with a tracking ref sends it and resolves with the Message-ID", async () => {
    const fx = (await import("./fixtures/outlook-ipc.json")).default as unknown as {
      sendTracked: { message: OutlookMessage; result: { internetMessageId: string } };
    };
    invokeMock.mockResolvedValue(fx.sendTracked.result);
    const out = await outlookSend(
      C.outlook_send.args.clientId,
      C.outlook_send.args.connectionId,
      fx.sendTracked.message,
    );
    expect(out).toEqual({ internetMessageId: "<sent-0001@outlook.test>" });
    expect(lastCall()[1]).toMatchObject({ message: fx.sendTracked.message });
    expect(Object.keys(fx.sendTracked.message).sort()).toEqual([
      "attachments",
      "body",
      "cc",
      "subject",
      "to",
      "trackingRef",
    ]);
  });

  it("outlook_send sends the message with exactly the fixture fields", async () => {
    invokeMock.mockResolvedValue(C.outlook_send.result);
    const out = await outlookSend(
      C.outlook_send.args.clientId,
      C.outlook_send.args.connectionId,
      C.outlook_send.args.message as OutlookMessage,
    );
    expect(out).toEqual({});
    expect(lastCall()).toEqual(["outlook_send", C.outlook_send.args]);
    expect(Object.keys(C.outlook_send.args.message).sort()).toEqual([
      "attachments",
      "body",
      "cc",
      "subject",
      "to",
    ]);
  });

  it("outlook_check_connection sends the fixture arguments and returns the account", async () => {
    invokeMock.mockResolvedValue(C.outlook_check_connection.result);
    const out = await outlookCheckConnection(
      C.outlook_check_connection.args.clientId,
      C.outlook_check_connection.args.connectionId,
    );
    expect(out).toEqual(C.outlook_check_connection.result);
    expect(lastCall()).toEqual(["outlook_check_connection", C.outlook_check_connection.args]);
  });

  it("outlook_disconnect and outlook_has_sign_in send connectionId and return the fixture", async () => {
    invokeMock.mockResolvedValue(C.outlook_disconnect.result);
    await outlookDisconnect(C.outlook_disconnect.args.connectionId);
    expect(lastCall()).toEqual(["outlook_disconnect", C.outlook_disconnect.args]);
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(C.outlook_has_sign_in.result);
    expect(await outlookHasSignIn(C.outlook_has_sign_in.args.connectionId)).toBe(true);
    expect(lastCall()).toEqual(["outlook_has_sign_in", C.outlook_has_sign_in.args]);
  });
});

describe("outlook error codes against the shared fixture", () => {
  it("the fixture lists 15 distinct codes", () => {
    const codes = fixture.errors.map((e) => e.code);
    expect(new Set(codes).size).toBe(15);
  });

  for (const e of fixture.errors) {
    it(`${e.code} arrives as an OutlookError with its code and message`, async () => {
      invokeMock.mockRejectedValueOnce({ ...e });
      let err: unknown = null;
      try {
        await outlookDisconnect("c0123456789abcdef");
      } catch (x) {
        err = x;
      }
      expect(err instanceof OutlookError).toBe(true);
      expect((err as OutlookError).code).toBe(e.code);
      expect((err as OutlookError).message).toBe(e.message);
      expect((err as OutlookError).retryAfterSecs).toBeNull();
    });
  }

  it("busy carries the wait in retryAfterSecs", () => {
    const err = toOutlookError(fixture.busyWithWait);
    expect(err.code).toBe("busy");
    expect(err.retryAfterSecs).toBe(30);
  });

  it("a code the fixture does not know becomes rejected", () => {
    const err = toOutlookError({ code: "renamed_code", message: "x" });
    expect(err.code).toBe("rejected");
  });
});
