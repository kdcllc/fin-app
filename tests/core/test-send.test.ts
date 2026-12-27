/**
 * Test sends: subject and message building, address check, and the privacy test letter that
 * touches no table. All values are invented.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { testMessage, testSubject, validTestAddress, type LetterMessage } from "../../src/core";
import { validSendAs } from "../../src/outlook";
import { sendTestLetter, testLetterMessage } from "../../src/core/privacy";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t?.close());

describe("testSubject", () => {
  it("removes the ref token and prefixes once", () => {
    expect(testSubject("Request [ref 0a1b2c3d4e]")).toBe("[Test] Request");
    expect(testSubject("[ref 0a1b2c3d4e] Request")).toBe("[Test] Request");
    expect(testSubject("Data  [ref abc123]  request")).toBe("[Test] Data request");
  });

  it("is idempotent", () => {
    const once = testSubject("Invoice 42 [ref 0a1b2c3d4e]");
    expect(testSubject(once)).toBe(once);
    expect(once).toBe("[Test] Invoice 42");
  });
});

describe("testMessage", () => {
  it("has one recipient, no cc, no trackingRef and keeps attachments", () => {
    const m = testMessage(
      { subject: "Hello [ref 0a1b2c3d4e]", body: "Body text", attachments: ["/a/x.pdf"] },
      "me@example.com",
    );
    expect(m).toEqual({
      to: ["me@example.com"],
      cc: [],
      subject: "[Test] Hello",
      body: "Body text",
      attachments: ["/a/x.pdf"],
    });
    expect("trackingRef" in m).toBe(false);
    expect(testMessage({ subject: "S", body: "B" }, "me@example.com").attachments).toEqual([]);
  });
});

describe("validTestAddress", () => {
  it("accepts one plain address and rejects malformed ones", () => {
    expect(validTestAddress(" me@example.com ")).toBe(true);
    for (const bad of [
      "",
      "me",
      "@example.com",
      "me@",
      "me@example",
      "a@b@c.com",
      "a b@c.com",
      "a@c.com,d@e.com",
    ]) {
      expect(validTestAddress(bad)).toBe(false);
    }
  });
});

describe("testLetterMessage and sendTestLetter", () => {
  it("builds a letter message without trackingRef", () => {
    const m = testLetterMessage(
      { subject: "Delete [ref 0a1b2c3d4e]", body: "Please" },
      "me@example.com",
    );
    expect(m.subject).toBe("[Test] Delete");
    expect(m.to).toEqual(["me@example.com"]);
    expect(m.trackingRef).toBeUndefined();
  });

  it("calls send once and leaves every privacy table's row count unchanged", async () => {
    t = openTestDb({ newBook: true, modules: ["data-brokers"] });
    const tables = (
      await t.db.select<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'privacy_%'",
      )
    ).map((r) => r.name);
    expect(tables.length).toBeGreaterThan(3);
    const counts = async () => {
      const out: Record<string, number> = {};
      for (const name of tables) {
        out[name] = (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name}`))[0].n;
      }
      return out;
    };
    const before = await counts();
    const send = vi.fn<(m: LetterMessage) => Promise<void>>(async () => {});
    await sendTestLetter(
      send,
      { subject: "Delete [ref 0a1b2c3d4e]", body: "Please" },
      "me@example.com",
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].subject).toBe("[Test] Delete");
    expect(await counts()).toEqual(before);
  });
});

describe("validTestAddress and validSendAs stay in step (TSD-4)", () => {
  // core must not import src/outlook.ts, so one shared table runs through both rules
  const table: { address: string; valid: boolean }[] = [
    { address: "me@example.com", valid: true },
    { address: "  me@example.com  ", valid: true },
    { address: "first.last+tag@mail.example.org", valid: true },
    { address: "", valid: false },
    { address: "plain", valid: false },
    { address: "@example.com", valid: false },
    { address: "me@", valid: false },
    { address: "a@b@example.com", valid: false },
    { address: "me @example.com", valid: false },
    { address: "me@exa mple.com", valid: false },
    { address: "a@example.com, b@example.com", valid: false },
    { address: "a@example.com;b@example.com", valid: false },
    { address: "Me <me@example.com>", valid: false },
    { address: "me@example.com\n", valid: true },
    { address: "me@exam\u0007ple.com", valid: false },
  ];
  it.each(table)("agree on %j", ({ address, valid }) => {
    expect(validTestAddress(address)).toBe(valid);
    expect(validSendAs(address)).toBe(valid);
  });

  it("differ only on the documented dotted-domain rule", () => {
    expect(validSendAs("me@localhost")).toBe(true);
    expect(validTestAddress("me@localhost")).toBe(false);
    expect(validTestAddress("me@.com")).toBe(false);
    expect(validTestAddress("me@example.")).toBe(false);
  });
});
