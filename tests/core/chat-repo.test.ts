import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

describe("chat repo", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("creates, lists (updated_at DESC, id DESC), renames and deletes conversations", async () => {
    const { chat } = t.repos;
    const a = await chat.createConversation("A", "m1");
    const b = await chat.createConversation("B", null);
    expect(a).toMatchObject({ title: "A", model: "m1" });
    expect(b.model).toBeNull();
    // same timestamp -> id DESC
    expect((await chat.listConversations()).map((c) => c.id)).toEqual([b.id, a.id]);
    await t.db.execute(
      "UPDATE chat_conversations SET updated_at = '2000-01-01 00:00:00' WHERE id = ?",
      [b.id],
    );
    expect((await chat.listConversations()).map((c) => c.id)).toEqual([a.id, b.id]);

    expect(await chat.renameConversation(a.id, "A2")).toBe(true);
    expect((await chat.listConversations()).find((c) => c.id === a.id)?.title).toBe("A2");
    expect(await chat.renameConversation(9999, "x")).toBe(false);
    expect(await chat.deleteConversation(9999)).toBe(false);
    expect(await chat.deleteConversation(b.id)).toBe(true);
    expect((await chat.listConversations()).map((c) => c.id)).toEqual([a.id]);
  });

  it("renaming keeps updated_at, so the chat stays in its date group", async () => {
    const { chat } = t.repos;
    const c = await chat.createConversation("Old title", null);
    await t.db.execute(
      "UPDATE chat_conversations SET updated_at = '2001-02-03 04:05:06' WHERE id = ?",
      [c.id],
    );
    expect(await chat.renameConversation(c.id, "New title")).toBe(true);
    const [after] = await chat.listConversations();
    expect(after).toMatchObject({ title: "New title", updatedAt: "2001-02-03 04:05:06" });
  });

  it("assigns seq per conversation across 3 appends and maps booleans", async () => {
    const { chat } = t.repos;
    const c1 = await chat.createConversation("one", null);
    const c2 = await chat.createConversation("two", null);
    const m1 = await chat.appendMessage({ conversationId: c1.id, role: "user", content: "hi" });
    const m2 = await chat.appendMessage({
      conversationId: c1.id,
      role: "assistant",
      content: "yo",
      figureCheckOk: true,
    });
    const m3 = await chat.appendMessage({
      conversationId: c1.id,
      role: "assistant",
      content: "again",
      figureCheckOk: false,
    });
    const other = await chat.appendMessage({ conversationId: c2.id, role: "user", content: "x" });
    expect([m1.seq, m2.seq, m3.seq, other.seq]).toEqual([1, 2, 3, 1]);
    expect([m1.figureCheckOk, m2.figureCheckOk, m3.figureCheckOk]).toEqual([null, true, false]);
    const got = await chat.getMessages(c1.id);
    expect(got.map((m) => m.content)).toEqual(["hi", "yo", "again"]);
    expect(got[0].conversationId).toBe(c1.id);
  });

  it("bumps the conversation updated_at on append", async () => {
    const { chat } = t.repos;
    const c = await chat.createConversation("t", null);
    await t.db.execute(
      "UPDATE chat_conversations SET updated_at = '2000-01-01 00:00:00' WHERE id = ?",
      [c.id],
    );
    await chat.appendMessage({ conversationId: c.id, role: "user", content: "hi" });
    const [row] = await chat.listConversations();
    expect(row.updatedAt > "2000-01-01 00:00:00").toBe(true);
  });

  it("rolls back the message when the conversation does not exist", async () => {
    await expect(
      t.repos.chat.appendMessage({ conversationId: 4242, role: "user", content: "x" }),
    ).rejects.toThrow();
    const rows = await t.db.select("SELECT id FROM chat_messages");
    expect(rows).toHaveLength(0);
  });

  it("round-trips tool call args/result/transactionIds with per-message seq", async () => {
    const { chat } = t.repos;
    const c = await chat.createConversation("t", null);
    const m = await chat.appendMessage({ conversationId: c.id, role: "assistant", content: "a" });
    const m2 = await chat.appendMessage({ conversationId: c.id, role: "assistant", content: "b" });
    const tc1 = await chat.appendToolCall({
      messageId: m.id,
      toolName: "query",
      args: { a: 1, b: ["x"] },
      result: { rows: [{ cents: 12345 }] },
      ok: true,
      transactionIds: [3, 5],
    });
    const tc2 = await chat.appendToolCall({
      messageId: m.id,
      toolName: "other",
      args: {},
      result: "err",
      ok: false,
      transactionIds: [],
    });
    const tc3 = await chat.appendToolCall({
      messageId: m2.id,
      toolName: "q",
      args: null,
      result: null,
      ok: true,
      transactionIds: [],
    });
    expect([tc1.seq, tc2.seq, tc3.seq]).toEqual([1, 2, 1]);
    expect(JSON.parse(tc1.argsJson)).toEqual({ a: 1, b: ["x"] });
    expect(JSON.parse(tc1.resultJson)).toEqual({ rows: [{ cents: 12345 }] });
    expect(tc1.transactionIds).toEqual([3, 5]);
    expect(tc1.ok).toBe(true);
    expect(tc2.ok).toBe(false);
    expect(tc2.transactionIds).toEqual([]);
    expect(tc3.argsJson).toBe("null");
    const listed = await chat.listToolCalls(m.id);
    expect(listed.map((x) => x.toolName)).toEqual(["query", "other"]);
    expect(listed[0]).toEqual(tc1);
  });

  it("getToolCallAction returns the stored row with its action state, or null", async () => {
    const { chat } = t.repos;
    const c = await chat.createConversation("t", null);
    const m = await chat.appendMessage({ conversationId: c.id, role: "assistant", content: "a" });
    const tc = await chat.appendToolCall({
      messageId: m.id,
      toolName: "ledger_prepare_add_transaction",
      args: {},
      result: {},
      ok: true,
      transactionIds: [],
      actionStatus: "pending",
    });
    expect(await chat.getToolCallAction(tc.id)).toEqual(tc);
    await chat.setToolCallAction(tc.id, "confirmed", null);
    expect((await chat.getToolCallAction(tc.id))?.actionStatus).toBe("confirmed");
    expect(await chat.getToolCallAction(987654)).toBeNull();
  });

  it("cascades conversation delete to messages and tool calls", async () => {
    const { chat } = t.repos;
    const c = await chat.createConversation("t", null);
    const m = await chat.appendMessage({ conversationId: c.id, role: "user", content: "a" });
    await chat.appendToolCall({
      messageId: m.id,
      toolName: "q",
      args: {},
      result: {},
      ok: true,
      transactionIds: [1],
    });
    expect(await chat.deleteConversation(c.id)).toBe(true);
    expect(await t.db.select("SELECT id FROM chat_messages")).toHaveLength(0);
    expect(await t.db.select("SELECT id FROM chat_tool_calls")).toHaveLength(0);
  });
});
