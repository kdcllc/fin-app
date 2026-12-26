// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { BROKER_CATALOG, nextLetters, sendNextLetters, type LetterMessage } from "../../src/core";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { openTestDb, type TestDb } from "../support/test-db";

vi.mock("../../src/modules/data-brokers/ipc", () => ({
  tavilyKeyStatus: async () => ({ stored: false }),
  tavilySetKey: vi.fn(),
  tavilyClearKey: vi.fn(),
  tavilySearch: vi.fn(),
  readExport: vi.fn(),
}));

// A fictional household. Invented names, .test domains and 555-01xx phones only (CLAUDE.md
// rule 6). Recipients are read from BROKER_CATALOG, never typed here.

let t: TestDb;
let sent: LetterMessage[];
const NOW = () => new Date("2026-03-10T15:00:00Z");
const fakeOutlook = async (m: LetterMessage): Promise<void> => {
  sent.push(m);
};
const emailOf = (brokerId: string) => BROKER_CATALOG.find((b) => b.id === brokerId)?.privacy_email;

async function household(cap: number) {
  const owner = await t.repos.privacyMembers.create({
    full_name: "Sam Testperson",
    consent: "self",
    emails: ["sam@family.test"],
    phones: ["555-0101"],
    addresses: [{ city: "Portland", state: "OR", street: null, postal_code: null }],
  });
  const adult = await t.repos.privacyMembers.create({
    full_name: "Robin Testperson",
    consent: "agreed",
    phones: ["555-0102"],
    addresses: [{ city: "Reno", state: "NV", street: null, postal_code: null }],
  });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: cap });
  return { owner, adult };
}

beforeEach(() => {
  t = openTestDb();
  sent = [];
});
afterEach(() => {
  cleanup();
  t.close();
});

describe("data brokers household flow", () => {
  it("previews each letter with the right legal basis and a catalog recipient", async () => {
    const { owner, adult } = await household(50);
    const people = [owner, adult];
    const expected = [
      ["state_privacy_law", "OR"],
      ["voluntary", null],
    ] as const;
    for (const [i, who] of people.entries()) {
      // Preview one person at a time: the others are set to "no consent", which is skipped.
      for (const other of people) {
        const input = {
          full_name: other.full_name,
          other_names: other.other_names,
          birth_year: other.birth_year,
          addresses: other.addresses,
          phones: other.phones,
          emails: other.emails,
          relatives: other.relatives,
        };
        const id = other.id;
        await t.repos.privacyMembers.update(id, {
          ...input,
          consent: id === who.id ? who.consent : "none",
        });
      }
      const { letters } = await nextLetters(t.repos, NOW());
      expect(letters.length).toBeGreaterThan(0);
      for (const l of letters) {
        expect(l.member_id).toBe(who.id);
        expect([l.legal_basis, l.law_state]).toEqual(expected[i]);
        expect(l.recipient).toBe(emailOf(l.broker_id));
      }
    }
  });

  it("sends two letters through the fake Outlook, never twice, within the daily cap", async () => {
    const { owner } = await household(2);
    const r = await sendNextLetters(t.repos, fakeOutlook, NOW);
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    expect(sent).toHaveLength(2);
    const rows = await t.repos.privacyLetters.list();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        member_id: owner.id,
        state: "sent",
        legal_basis: "state_privacy_law",
      });
      expect(row.recipient).toBe(emailOf(row.broker_id));
    }
    expect(sent.map((m) => m.to[0])).toEqual(rows.map((x) => x.recipient));

    // Same day, cap used up: nothing more goes.
    const again = await sendNextLetters(t.repos, fakeOutlook, NOW);
    expect(again.sent).toBe(0);
    expect(sent).toHaveLength(2);

    // Raising the cap sends the rest, and never repeats the first two.
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, daily_cap: 50 });
    await sendNextLetters(t.repos, fakeOutlook, NOW);
    const keys = (await t.repos.privacyLetters.list()).map((x) => `${x.member_id}:${x.broker_id}`);
    expect(new Set(keys).size).toBe(keys.length);
    const pairs = sent.map((m) => m.to[0] + m.subject);
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(sent.length).toBeGreaterThan(2);
  });
});

describe("Letters page grouped by person", () => {
  it("shows one section per consenting member, with a sample for one with nothing queued", async () => {
    // Cap 1: only the owner's first letter is queued today; Robin has nothing queued.
    await household(1);
    await t.repos.privacyMembers.create({
      full_name: "Casey Testperson",
      consent: "none",
      addresses: [{ city: "Reno", state: "NV", street: null, postal_code: null }],
    });
    render(
      <LettersPage repos={t.repos} onOpenPage={vi.fn()} params={null} onModuleChanged={vi.fn()} />,
    );
    const sam = await screen.findByRole("region", { name: "Letters for Sam Testperson" });
    const robin = await screen.findByRole("region", { name: "Letters for Robin Testperson" });
    expect(screen.queryByRole("region", { name: "Letters for Casey Testperson" })).toBeNull();
    expect(within(sam).getAllByRole("heading", { name: /^Sam Testperson to / })).toHaveLength(1);
    expect(within(sam).queryByText(/Preview only, not queued today/)).toBeNull();
    expect(within(robin).queryAllByRole("heading", { name: /^Robin Testperson to / })).toHaveLength(
      0,
    );
    expect(within(robin).getByText(/Preview only, not queued today/)).toBeTruthy();
    expect(within(robin).getByText(/Robin Testperson/, { selector: "pre" })).toBeTruthy();
    // The preview queues nothing.
    expect(await t.repos.privacyLetters.list()).toEqual([]);
  });
});
