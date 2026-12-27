/**
 * Data-brokers module version 3: the sent letter's conversation id, a reply's folder, the
 * all-or-nothing confirm-done transaction and `close` on an unknown letter.
 */
import { afterEach, describe, expect, it } from "vitest";
import { PrivacyLetterNotFoundError, sendNextLetters } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t.close());

async function sentLetter(conversationId?: string) {
  t = openTestDb({ newBook: true, modules: ["data-brokers"] });
  await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: 50 });
  await sendNextLetters(
    t.repos,
    async () => ({
      internetMessageId: "<s1@mail.test>",
      ...(conversationId ? { conversationId } : {}),
    }),
    () => new Date("2026-03-10T15:00:00Z"),
  );
  return (await t.repos.privacyLetters.list())[0];
}

const reply = (letter_id: number | null, over = {}) => ({
  message_key: "k1",
  letter_id,
  broker_id: null,
  received_at: "2026-12-01T10:00:00Z",
  sender: "privacy@broker.test",
  subject: "Hi",
  category: "acknowledged" as const,
  decided_by: "rules" as const,
  authenticated: true,
  link_url: null,
  excerpt: "x",
  ...over,
});

describe("module version 3 columns", () => {
  it("stores the conversation id of a sent letter, and null when Outlook gave none", async () => {
    expect((await sentLetter("conv-1")).conversation_id).toBe("conv-1");
    t.close();
    expect((await sentLetter()).conversation_id).toBeNull();
  });

  it("stores a reply's folder; a reply stored without one reads null", async () => {
    await sentLetter();
    await t.repos.privacyReplies.insertIfNew(reply(null, { folder: "junk" }));
    await t.repos.privacyReplies.insertIfNew(reply(null, { message_key: "k2" }));
    const rows = await t.repos.privacyReplies.list();
    expect(rows.find((r) => r.message_key === "k1")?.folder).toBe("junk");
    expect(rows.find((r) => r.message_key === "k2")?.folder).toBeNull();
  });

  it("a book still at version 2 reads letters and replies without breaking", async () => {
    t = openTestDb({
      newBook: true,
      modules: ["data-brokers"],
      moduleVersions: { "data-brokers": 2 },
    });
    expect(await t.repos.privacyLetters.list()).toEqual([]);
    expect(await t.repos.privacyReplies.list()).toEqual([]);
    expect(await t.repos.privacyReplies.insertIfNew(reply(null, { folder: "junk" }))).toBe(true);
    expect((await t.repos.privacyReplies.list())[0].folder).toBeNull();
    await t.repos.moduleSchema.apply("data-brokers");
    expect(await t.repos.moduleSchema.version("data-brokers")).toBe(3);
  });
});

describe("close and the confirm-done transaction", () => {
  it("close throws for an unknown letter and stays quiet for one already closed", async () => {
    const l = await sentLetter();
    await expect(t.repos.privacyLetters.close(999, "2026-12-02T00:00:00Z")).rejects.toBeInstanceOf(
      PrivacyLetterNotFoundError,
    );
    await t.repos.privacyLetters.close(l.id, "2026-12-02T00:00:00Z");
    await t.repos.privacyLetters.close(l.id, "2026-12-03T00:00:00Z");
    expect((await t.repos.privacyLetters.list())[0].closed_at).toBe("2026-12-02T00:00:00Z");
  });

  it("a failure in the second write leaves the letter and the reply unchanged", async () => {
    const l = await sentLetter();
    await t.repos.privacyReplies.insertIfNew(reply(l.id));
    const r = (await t.repos.privacyReplies.list())[0];
    await expect(
      t.repos.withTransaction(async (tx) => {
        await tx.privacyLetters.close(l.id, "2026-12-02T00:00:00Z");
        await tx.privacyReplies.markHandled(r.id, "2026-12-02T00:00:00Z");
        throw new Error("second write failed");
      }),
    ).rejects.toThrow("second write failed");
    expect((await t.repos.privacyLetters.list())[0].closed_at).toBeNull();
    expect((await t.repos.privacyReplies.list())[0].handled_at).toBeNull();
  });
});
