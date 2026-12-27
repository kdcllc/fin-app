import { afterEach, describe, expect, it } from "vitest";
import {
  activeCatalog,
  applyCatalogRefresh,
  applyCatalogRefreshDetailed,
  loadActiveCatalog,
  planCatalogRefresh,
  unregisteredIds,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// CAT-1 (user report 2026-12-27): applying a partly ticked refresh failed with the generic
// "Something went wrong". Cause: a ticked new broker took the mailbox of a broker whose own
// change (moving that mailbox) was left unticked, so the merged catalog repeated a mailbox and
// validateCatalog threw a plain Error inside applyCatalogRefresh. Invented rows only (.test).

const NOW = new Date("2026-12-27T10:00:00.000Z");
let t: TestDb;
afterEach(async () => {
  t?.close();
  const fresh = openTestDb();
  await loadActiveCatalog(fresh.repos);
  fresh.close();
});

const body = (rows: Record<string, unknown>): string =>
  JSON.stringify({
    brokers: rows,
    sources: { ca: { captured: "c" }, or: { captured: "o" }, tx: { captured: "t" } },
  });

/** The shipped list's registered brokers, restated unchanged, plus the invented rows. */
async function upstream(extra: Record<string, unknown>) {
  t = openTestDb();
  await loadActiveCatalog(t.repos);
  const current = activeCatalog();
  const rows: Record<string, unknown> = {};
  for (const b of current.filter((x) => x.kind === "registered_broker")) {
    rows[b.id] = {
      name: b.name,
      source: "texas registry",
      website: b.domain,
      ...(b.privacy_email ? { email: b.privacy_email } : {}),
      ...(b.opt_out_url ? { rights_url: b.opt_out_url } : {}),
    };
  }
  return { current, rows: { ...rows, ...extra } };
}

describe("applyCatalogRefresh with a partial selection", () => {
  it("applies several hundred brokers, skips the one that clashes, and counts match", async () => {
    const { current, rows } = await upstream({});
    const mover = current.find((b) => b.kind === "registered_broker" && b.privacy_email)!;
    const extra: Record<string, unknown> = {
      // The mover leaves its mailbox; the newcomer takes it.
      [mover.id]: {
        name: mover.name,
        source: "texas registry",
        website: mover.domain,
        email: `new-box@${mover.domain}`,
      },
      "takes-box": {
        name: "Takes Box Co",
        source: "texas registry",
        website: "takes-box.test",
        email: mover.privacy_email,
      },
    };
    for (let i = 0; i < 300; i++) {
      extra[`bulk-${i}`] = {
        name: `Bulk Broker ${i}`,
        source: "california registry",
        website: `bulk-${i}.test`,
        email: `privacy@bulk-${i}.test`,
      };
    }
    const p = planCatalogRefresh(body({ ...rows, ...extra }), current, unregisteredIds(), NOW);
    expect(p.changes.filter((c) => c.kind === "added")).toHaveLength(301);
    const mv = p.changes.find((c) => c.broker_id === mover.id);
    expect(mv?.kind).toBe("changed");
    // The mover's change is not ticked (a contact change); every new broker is.
    const ids = new Set(p.changes.filter((c) => c.kind === "added").map((c) => c.broker_id));
    const res = await applyCatalogRefreshDetailed(t.repos, p, ids, NOW);
    expect(res.skipped).toEqual([
      { broker_id: "takes-box-test", name: "Takes Box Co", reason: "duplicate_mailbox" },
    ]);
    expect(res.record.added).toBe(300);
    expect(res.record.skipped).toBe(p.counts.skipped + 1);
    expect(activeCatalog().filter((b) => b.id.startsWith("bulk-"))).toHaveLength(300);
    expect(activeCatalog().some((b) => b.id === "takes-box-test")).toBe(false);
    expect((await t.repos.privacyCatalog.list()).length).toBe(300);
  });

  it("applies the clashing row once the change that frees the mailbox is ticked too", async () => {
    const { current, rows } = await upstream({});
    const mover = current.find((b) => b.kind === "registered_broker" && b.privacy_email)!;
    const extra = {
      [mover.id]: {
        name: mover.name,
        source: "texas registry",
        website: mover.domain,
        email: `new-box@${mover.domain}`,
      },
      "takes-box": {
        name: "Takes Box Co",
        source: "texas registry",
        website: "takes-box.test",
        email: mover.privacy_email,
      },
    };
    const p = planCatalogRefresh(body({ ...rows, ...extra }), current, unregisteredIds(), NOW);
    const rec = await applyCatalogRefresh(t.repos, p, new Set([mover.id, "takes-box-test"]), NOW);
    expect(rec).toMatchObject({ added: 1, changed: 1 });
    expect(activeCatalog().find((b) => b.id === mover.id)?.privacy_email).toBe(
      `new-box@${mover.domain}`,
    );
  });

  it("skips a people-search id and a missing row instead of failing the apply", async () => {
    const { current, rows } = await upstream({
      "good-one": {
        name: "Good One",
        source: "texas registry",
        website: "good-one.test",
        email: "privacy@good-one.test",
      },
    });
    const p0 = planCatalogRefresh(body(rows), current, unregisteredIds(), NOW);
    const people = current.find((b) => b.kind === "people_search")!;
    const p = {
      ...p0,
      changes: [
        ...p0.changes,
        { ...p0.changes.find((c) => c.kind === "added")!, broker_id: people.id, name: people.name },
        {
          kind: "removed" as const,
          mailbox_off_domain: false,
          broker_id: "no-such-broker",
          name: "Ghost Co",
          before: null,
          after: null,
          broker: null,
          default_selected: true,
        },
      ],
    };
    const res = await applyCatalogRefreshDetailed(
      t.repos,
      p,
      new Set(["good-one-test", people.id, "no-such-broker"]),
      NOW,
    );
    expect(res.record.added).toBe(1);
    expect(res.skipped.map((s) => s.reason).sort()).toEqual(["not_in_catalog", "people_search"]);
  });

  const goodOne = {
    "good-one": {
      name: "Good One",
      source: "texas registry",
      website: "good-one.test",
      email: "privacy@good-one.test",
    },
  };

  it("skips a ticked add that takes a removed broker's mailbox instead of failing the apply", async () => {
    const { current, rows } = await upstream(goodOne);
    const gone = current.find((b) => b.kind === "registered_broker" && b.privacy_email)!;
    const kept: Record<string, unknown> = { ...rows };
    delete kept[gone.id];
    const p0 = planCatalogRefresh(body(kept), current, unregisteredIds(), NOW);
    const removed = p0.changes.find((c) => c.broker_id === gone.id);
    expect(removed?.kind).toBe("removed");
    // A hand-built plan: the new broker takes the mailbox of the one being removed. The removed
    // broker stays in the catalog (unregistered), so the mailbox is still held.
    const added = p0.changes.find((c) => c.broker_id === "good-one-test")!;
    const p = {
      ...p0,
      changes: [
        ...p0.changes.filter((c) => c.broker_id !== "good-one-test"),
        {
          ...added,
          broker: {
            ...added.broker!,
            privacy_email: gone.privacy_email,
            mail_domain: gone.privacy_email!.split("@")[1],
          },
        },
      ],
    };
    const res = await applyCatalogRefreshDetailed(
      t.repos,
      p,
      new Set([gone.id, "good-one-test"]),
      NOW,
    );
    expect(res.skipped).toEqual([
      { broker_id: "good-one-test", name: "Good One", reason: "duplicate_mailbox" },
    ]);
    expect(res.record).toMatchObject({ removed: 1, added: 0 });
  });

  it("names the broker when the merged catalog is still inconsistent (defence in depth)", async () => {
    const { current, rows } = await upstream(goodOne);
    const [x, y] = current.filter((b) => b.kind === "registered_broker");
    const p0 = planCatalogRefresh(body(rows), current, unregisteredIds(), NOW);
    const added = p0.changes.find((c) => c.broker_id === "good-one-test")!;
    // A hand-built plan: the change for X carries a record with Y's id and X's domain, so it
    // overwrites Y while X stays, and the two end up sharing a site.
    const bad = {
      ...p0,
      changes: [
        {
          ...added,
          kind: "changed" as const,
          broker_id: x.id,
          broker: {
            ...added.broker!,
            id: y.id,
            domain: x.domain,
            privacy_email: null,
            mail_domain: null,
            opt_out_url: null,
          },
        },
      ],
    };
    await expect(applyCatalogRefreshDetailed(t.repos, bad, new Set([x.id]), NOW)).rejects.toThrow(
      "Good One: shares a site or mailbox with another broker. Nothing was changed.",
    );
    expect(await t.repos.privacyCatalog.list()).toHaveLength(0);
  });
});
