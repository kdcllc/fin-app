import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBusiness, createCustomer } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

describe("business UX contract (schema v21)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function seedCustomer() {
    const biz = await createBusiness(t.repos, { name: "Acme" });
    const cust = await createCustomer(t.repos, { business_id: biz.id, name: "Globex" });
    return { biz, cust };
  }

  async function seedToolCall(actionStatus?: "pending") {
    const conv = await t.repos.chat.createConversation("c", null);
    const msg = await t.repos.chat.appendMessage({
      conversationId: conv.id,
      role: "assistant",
      content: "x",
    });
    return t.repos.chat.appendToolCall({
      messageId: msg.id,
      toolName: "prepare_create_customer",
      args: {},
      result: {},
      ok: true,
      transactionIds: [],
      actionStatus,
    });
  }

  it("defaults seq_scope to 'business'", async () => {
    const { biz } = await seedCustomer();
    expect(biz.seq_scope).toBe("business");
  });

  it("defaults customer next_seq to 1 / seq_year null and setCustomerNextSeq round-trips", async () => {
    const { biz, cust } = await seedCustomer();
    expect(cust.next_seq).toBe(1);
    expect(cust.seq_year).toBeNull();
    await t.repos.businesses.setCustomerNextSeq(cust.id, 7, 2026);
    const after = await t.repos.businesses.getCustomer(cust.id);
    expect(after?.next_seq).toBe(7);
    expect(after?.seq_year).toBe(2026);
    await t.repos.businesses.setCustomerNextSeq(cust.id, 3, null);
    expect((await t.repos.businesses.getCustomer(cust.id))?.seq_year).toBeNull();
    expect(biz.id).toBeGreaterThan(0);
  });

  it("persists optional seq_scope and next_seq inputs through insert/update", async () => {
    const biz = await createBusiness(t.repos, {
      name: "Scoped",
      seq_scope: "customer",
      number_pattern: "{CUST}-{SEQ}",
    });
    expect(biz.seq_scope).toBe("customer");
    const cust = await createCustomer(t.repos, {
      business_id: biz.id,
      name: "C",
      next_seq: 9,
    });
    expect(cust.next_seq).toBe(9);
  });

  it("round-trips actionStatus 'pending' through appendToolCall and listToolCalls", async () => {
    const plain = await seedToolCall();
    expect(plain.actionStatus).toBeNull();
    expect(plain.actionResultJson).toBeNull();
    expect(plain.actionUpdatedAt).toBeNull();
    const call = await seedToolCall("pending");
    expect(call.actionStatus).toBe("pending");
    const listed = await t.repos.chat.listToolCalls(call.messageId);
    expect(listed[0].actionStatus).toBe("pending");
  });

  it("setToolCallAction moves pending to confirmed once, then returns false", async () => {
    const call = await seedToolCall("pending");
    expect(await t.repos.chat.setToolCallAction(call.id, "confirmed", null)).toBe(true);
    expect(await t.repos.chat.setToolCallAction(call.id, "cancelled", null)).toBe(false);
    const [row] = await t.repos.chat.listToolCalls(call.messageId);
    expect(row.actionStatus).toBe("confirmed");
    expect(row.actionResultJson).toBeNull();
    expect(row.actionUpdatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const plain = await seedToolCall();
    expect(await t.repos.chat.setToolCallAction(plain.id, "cancelled", null)).toBe(false);
  });

  it("finalizeToolCallAction succeeds once after a claim; false for pending or finalized", async () => {
    const call = await seedToolCall("pending");
    expect(await t.repos.chat.finalizeToolCallAction(call.id, "confirmed", '{"ok":true}')).toBe(
      false,
    );
    expect(await t.repos.chat.setToolCallAction(call.id, "confirmed", null)).toBe(true);
    expect(await t.repos.chat.finalizeToolCallAction(call.id, "failed", '{"ok":false}')).toBe(true);
    expect(await t.repos.chat.finalizeToolCallAction(call.id, "confirmed", "{}")).toBe(false);
    const [row] = await t.repos.chat.listToolCalls(call.messageId);
    expect(row.actionStatus).toBe("failed");
    expect(row.actionResultJson).toBe('{"ok":false}');
  });

  it("finalizeToolCallAction refuses a confirmed row that already holds a result", async () => {
    const call = await seedToolCall("pending");
    expect(await t.repos.chat.setToolCallAction(call.id, "confirmed", '{"done":1}')).toBe(true);
    expect(await t.repos.chat.finalizeToolCallAction(call.id, "failed", "{}")).toBe(false);
    const [row] = await t.repos.chat.listToolCalls(call.messageId);
    expect(row.actionStatus).toBe("confirmed");
    expect(row.actionResultJson).toBe('{"done":1}');
  });

  it("CHECK constraints reject bad seq_scope and action_status", async () => {
    const { biz } = await seedCustomer();
    await expect(
      t.db.execute("UPDATE businesses SET seq_scope = 'x' WHERE id = ?", [biz.id]),
    ).rejects.toThrow();
    const call = await seedToolCall();
    await expect(
      t.db.execute("UPDATE chat_tool_calls SET action_status = 'x' WHERE id = ?", [call.id]),
    ).rejects.toThrow();
    await expect(
      t.db.execute("UPDATE customers SET next_seq = 0 WHERE business_id = ?", [biz.id]),
    ).rejects.toThrow();
  });
});
