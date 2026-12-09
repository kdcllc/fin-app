import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChangeSetStateError, ProposalValidationError, type NewChangeItem } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

const guard = { split_count: 2, amount_cents: -500 };

function items(): NewChangeItem[] {
  return [
    {
      kind: "recategorize_split",
      transaction_id: 10,
      split_index: 1,
      account_id: 3,
      before: { account_id: 3, guard },
      after: { account_id: 4, guard },
    },
    {
      kind: "set_payee",
      transaction_id: 10,
      split_index: null,
      account_id: null,
      before: { payee_id: 1, payee_name: null },
      after: { payee_id: null, payee_name: "New Payee" },
      note: "hello",
    },
    {
      kind: "reconcile_mark",
      transaction_id: 11,
      split_index: 0,
      account_id: 3,
      before: { reconcile_state: "n", guard },
      after: { reconcile_state: "c", guard },
    },
  ];
}

beforeEach(() => (t = openTestDb()));
afterEach(() => t.close());

describe("ChangeSetsRepo", () => {
  it("inserts a staged set with items seq 1..n in array order, JSON parsed", async () => {
    const set = await t.repos.changeSets.insert({
      title: "Tidy",
      origin: "agent",
      conversation_id: null,
      items: items(),
    });
    expect(set.status).toBe("staged");
    expect(set.title).toBe("Tidy");
    expect(set.origin).toBe("agent");
    expect(set.committed_at).toBeNull();
    expect(set.undone_at).toBeNull();
    expect(set.items.map((i) => [i.seq, i.kind])).toEqual([
      [1, "recategorize_split"],
      [2, "set_payee"],
      [3, "reconcile_mark"],
    ]);
    expect(set.items[0].before).toEqual({ account_id: 3, guard });
    expect(set.items[0].after).toEqual({ account_id: 4, guard });
    expect(set.items[0].split_index).toBe(1);
    expect(set.items[1].split_index).toBeNull();
    expect(set.items[1].after).toEqual({ payee_id: null, payee_name: "New Payee" });
    expect(set.items[1].note).toBe("hello");
    expect(set.items[0].note).toBeNull();
    for (const item of set.items) {
      expect(item.decision).toBe("pending");
      expect(item.applied).toBe(false);
      expect(item.change_set_id).toBe(set.id);
    }
    expect(await t.repos.changeSets.get(set.id)).toEqual(set);
  });

  it("get returns null for a missing id", async () => {
    expect(await t.repos.changeSets.get(999)).toBeNull();
  });

  it("inserts the set and all items in ONE batch call", async () => {
    t.calls.length = 0;
    await t.repos.changeSets.insert({
      title: "x",
      origin: "user",
      conversation_id: null,
      items: items(),
    });
    const batches = t.calls.filter((c) => c.kind === "batch");
    expect(batches).toHaveLength(1);
    expect(batches[0].sql).toContain("INSERT INTO change_sets");
  });

  it("rolls back the whole insert when an item violates a CHECK", async () => {
    const bad = items();
    bad[2] = { ...bad[2], kind: "bogus" as never };
    await expect(
      t.repos.changeSets.insert({ title: "x", origin: "user", conversation_id: null, items: bad }),
    ).rejects.toThrow();
    expect(await t.db.select("SELECT 1 FROM change_sets")).toEqual([]);
    expect(await t.db.select("SELECT 1 FROM change_set_items")).toEqual([]);
  });

  it("lists newest first, filters by status and honors limit (default 50)", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(
        (
          await t.repos.changeSets.insert({
            title: `s${i}`,
            origin: "agent",
            conversation_id: null,
            items: [],
          })
        ).id,
      );
    }
    await t.repos.changeSets.markRejected(ids[1], "2026-01-01T00:00:00Z");
    expect((await t.repos.changeSets.list()).map((s) => s.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect((await t.repos.changeSets.list({ status: "staged" })).map((s) => s.id)).toEqual([
      ids[2],
      ids[0],
    ]);
    expect((await t.repos.changeSets.list({ limit: 1 })).map((s) => s.id)).toEqual([ids[2]]);
    for (let i = 0; i < 52; i++) {
      await t.repos.changeSets.insert({
        title: "m",
        origin: "user",
        conversation_id: null,
        items: [],
      });
    }
    expect(await t.repos.changeSets.list()).toHaveLength(50);
  });

  it("list returns items with each set", async () => {
    await t.repos.changeSets.insert({
      title: "a",
      origin: "agent",
      conversation_id: null,
      items: items(),
    });
    const [set] = await t.repos.changeSets.list();
    expect(set.items).toHaveLength(3);
  });

  it("setDecisions records decisions on a staged set and rejects foreign items", async () => {
    const set = await t.repos.changeSets.insert({
      title: "a",
      origin: "agent",
      conversation_id: null,
      items: items(),
    });
    const other = await t.repos.changeSets.insert({
      title: "b",
      origin: "agent",
      conversation_id: null,
      items: items(),
    });
    await t.repos.changeSets.setDecisions(set.id, [
      { item_id: set.items[0].id, decision: "accepted" },
      { item_id: set.items[1].id, decision: "rejected" },
    ]);
    const after = await t.repos.changeSets.get(set.id);
    expect(after?.items.map((i) => i.decision)).toEqual(["accepted", "rejected", "pending"]);
    await expect(
      t.repos.changeSets.setDecisions(set.id, [
        { item_id: other.items[0].id, decision: "accepted" },
      ]),
    ).rejects.toBeInstanceOf(ProposalValidationError);
    expect((await t.repos.changeSets.get(other.id))?.items[0].decision).toBe("pending");
  });

  it("commits a staged set, marking only the listed items applied", async () => {
    const set = await t.repos.changeSets.insert({
      title: "a",
      origin: "agent",
      conversation_id: null,
      items: items(),
    });
    await t.repos.changeSets.markCommitted(
      set.id,
      [set.items[0].id, set.items[2].id],
      "2026-02-02T00:00:00Z",
    );
    const after = (await t.repos.changeSets.get(set.id))!;
    expect(after.status).toBe("committed");
    expect(after.committed_at).toBe("2026-02-02T00:00:00Z");
    expect(after.items.map((i) => i.applied)).toEqual([true, false, true]);
  });

  it("undoes a committed set and rejects a staged one", async () => {
    const set = await t.repos.changeSets.insert({
      title: "a",
      origin: "agent",
      conversation_id: null,
      items: items(),
    });
    await expect(t.repos.changeSets.markUndone(set.id, "x")).rejects.toBeInstanceOf(
      ChangeSetStateError,
    );
    await t.repos.changeSets.markCommitted(set.id, [], "c");
    await t.repos.changeSets.markUndone(set.id, "2026-03-03T00:00:00Z");
    const after = (await t.repos.changeSets.get(set.id))!;
    expect(after.status).toBe("undone");
    expect(after.undone_at).toBe("2026-03-03T00:00:00Z");
    expect(after.committed_at).toBe("c");
  });

  it("rejects a staged set; every other transition throws ChangeSetStateError", async () => {
    const repo = t.repos.changeSets;
    const mk = () =>
      repo.insert({ title: "a", origin: "agent", conversation_id: null, items: items() });

    const rejected = await mk();
    await repo.markRejected(rejected.id, "r");
    expect((await repo.get(rejected.id))?.status).toBe("rejected");
    await expect(repo.markCommitted(rejected.id, [], "c")).rejects.toBeInstanceOf(
      ChangeSetStateError,
    );
    await expect(repo.markRejected(rejected.id, "r")).rejects.toBeInstanceOf(ChangeSetStateError);
    await expect(repo.markUndone(rejected.id, "u")).rejects.toBeInstanceOf(ChangeSetStateError);
    await expect(
      repo.setDecisions(rejected.id, [{ item_id: rejected.items[0].id, decision: "accepted" }]),
    ).rejects.toBeInstanceOf(ChangeSetStateError);

    const committed = await mk();
    await repo.markCommitted(committed.id, [], "c");
    await expect(repo.markCommitted(committed.id, [], "c")).rejects.toBeInstanceOf(
      ChangeSetStateError,
    );
    await expect(repo.markRejected(committed.id, "r")).rejects.toBeInstanceOf(ChangeSetStateError);
    await expect(
      repo.setDecisions(committed.id, [{ item_id: committed.items[0].id, decision: "rejected" }]),
    ).rejects.toBeInstanceOf(ChangeSetStateError);

    const undone = await mk();
    await repo.markCommitted(undone.id, [], "c");
    await repo.markUndone(undone.id, "u");
    await expect(repo.markUndone(undone.id, "u")).rejects.toBeInstanceOf(ChangeSetStateError);
    await expect(repo.markCommitted(undone.id, [], "c")).rejects.toBeInstanceOf(
      ChangeSetStateError,
    );

    await expect(repo.markCommitted(98765, [], "c")).rejects.toBeInstanceOf(ChangeSetStateError);
  });

  it("deleting a change set cascades its items", async () => {
    const set = await t.repos.changeSets.insert({
      title: "a",
      origin: "agent",
      conversation_id: null,
      items: items(),
    });
    await t.db.execute("DELETE FROM change_sets WHERE id = ?", [set.id]);
    expect(await t.db.select("SELECT 1 FROM change_set_items")).toEqual([]);
  });

  describe("setItemAfter", () => {
    async function staged() {
      return t.repos.changeSets.insert({
        title: "S",
        origin: "agent",
        conversation_id: null,
        items: items(),
      });
    }

    it("replaces only the target item's after payload on a staged set", async () => {
      const set = await staged();
      await t.repos.changeSets.setItemAfter(set.items[1].id, {
        payee_id: 7,
        payee_name: "New Payee",
      });
      const reloaded = (await t.repos.changeSets.get(set.id))!;
      expect(reloaded.items[1].after).toEqual({ payee_id: 7, payee_name: "New Payee" });
      expect(reloaded.items[1].before).toEqual(set.items[1].before);
      expect(reloaded.items[0].after).toEqual(set.items[0].after);
      expect(reloaded.items[2].after).toEqual(set.items[2].after);
    });

    it("throws ProposalValidationError for a missing item", async () => {
      await expect(
        t.repos.changeSets.setItemAfter(9999, { payee_id: 1, payee_name: null }),
      ).rejects.toBeInstanceOf(ProposalValidationError);
    });

    it("throws ChangeSetStateError when the set is not staged and leaves after unchanged", async () => {
      const set = await staged();
      await t.repos.changeSets.markRejected(set.id, "2026-01-01T00:00:00Z");
      await expect(
        t.repos.changeSets.setItemAfter(set.items[1].id, { payee_id: 7, payee_name: null }),
      ).rejects.toBeInstanceOf(ChangeSetStateError);
      const reloaded = (await t.repos.changeSets.get(set.id))!;
      expect(reloaded.items[1].after).toEqual(set.items[1].after);
    });
  });
});
