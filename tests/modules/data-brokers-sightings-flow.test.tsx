// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Phase 3 flow against a fresh migrated book per test. Only the IPC boundary (`invoke`), the
// link opener and the folder dialog are faked; pages and core are real. Invented people, towns,
// `.test` domains and fixtures under tests/fixtures/data-broker-export (CLAUDE.md rule 6).

type SearchArgs = { query: string; includeDomains: string[]; maxResults: number };
type Hit = { url: string; title: string; content: string; rawContent: string | null };

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  pick: vi.fn(),
  openUrl: vi.fn(),
  keyStored: false,
  searchError: null as unknown,
  searchHits: (() => []) as (q: string) => unknown[],
  exportFiles: [] as { path: string; text: string }[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.pick }));

import {
  BROKER_CATALOG,
  dueFollowups,
  runSightings,
  type PrivacyLetter,
  type SearchPort,
} from "../../src/core";
import { tavilySearch } from "../../src/modules/data-brokers/ipc";
import { FamilyPage } from "../../src/modules/data-brokers/FamilyPage";
import { SightingsPage } from "../../src/modules/data-brokers/SightingsPage";
import { DataBrokersSettingsPage } from "../../src/modules/data-brokers/DataBrokersSettingsPage";
import { openTestDb, type TestDb } from "../support/test-db";

const KEY = "tvly-invented-key-0000";
const PAGE_TEXT = "SECRET-PAGE-TEXT-9917";
const ROOT = resolve(__dirname, "../fixtures/data-broker-export");
const read = (p: string) => ({ path: p, text: readFileSync(resolve(ROOT, p), "utf8") });

let t: TestDb;
let searches: SearchArgs[] = [];

function ipc(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "data_brokers_tavily_key_status":
      return Promise.resolve({ stored: h.keyStored });
    case "data_brokers_tavily_set_key":
      h.keyStored = true;
      return Promise.resolve(null);
    case "data_brokers_tavily_clear_key":
      h.keyStored = false;
      return Promise.resolve(null);
    case "data_brokers_tavily_search": {
      searches.push(args as unknown as SearchArgs);
      if (h.searchError !== null) return Promise.reject(h.searchError);
      return Promise.resolve({
        results: h.searchHits((args as unknown as SearchArgs).query),
        dropped: 0,
        truncated: false,
      });
    }
    case "data_brokers_read_export":
      return Promise.resolve({ files: h.exportFiles, skipped: [] });
    default:
      return Promise.resolve(undefined);
  }
}

beforeEach(() => {
  t = openTestDb();
  searches = [];
  h.keyStored = false;
  h.searchError = null;
  h.searchHits = () => [];
  h.exportFiles = [
    read("testfam.yaml"),
    read("broken.yaml"),
    read("settings/testfam.yaml"),
    read("requests/testfam.json"),
  ];
  h.invoke.mockReset();
  h.invoke.mockImplementation(ipc);
  h.pick.mockReset();
  h.pick.mockResolvedValue("/exports/sample");
  h.openUrl.mockReset();
  h.openUrl.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  t.close();
});

const props = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

const searchCalls = () =>
  h.invoke.mock.calls.filter(([c]) => c === "data_brokers_tavily_search").length;

const brokerOf = (id: string) => {
  const b = BROKER_CATALOG.find((x) => x.id === id);
  if (b === undefined) throw new Error("broker not in catalog");
  return b;
};

async function adults() {
  const sam = await t.repos.privacyMembers.create({
    full_name: "Sam Testperson",
    consent: "self",
    addresses: [
      { street: "12 Invented Lane", city: "Springfield", state: "OR", postal_code: "97000" },
    ],
  });
  const robin = await t.repos.privacyMembers.create({
    full_name: "Robin Testperson",
    consent: "agreed",
    addresses: [{ street: null, city: "Portland", state: "OR", postal_code: null }],
  });
  return { sam, robin };
}

async function turnOn() {
  h.keyStored = true;
  await t.repos.privacySettings.setSightings(true, "2026-12-01T00:00:00Z");
}

const searchButton = async () =>
  (await screen.findByRole("button", { name: /Search now|Searching/ })) as HTMLButtonElement;

describe("path 1: sightings are off until a key is saved and the notice is accepted", () => {
  it("sends nothing while off, then turns on after the key and the notice", async () => {
    const { sam } = await adults();
    const user = userEvent.setup();
    const page = render(<SightingsPage {...props()} />);
    expect(await screen.findByText(/Sightings are off/)).toBeTruthy();
    const off = await searchButton();
    expect(off.disabled).toBe(true);
    await user.click(off);
    expect(searchCalls()).toBe(0);
    page.unmount();

    render(
      <DataBrokersSettingsPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={vi.fn()}
      />,
    );
    const turnOnBtn = (await screen.findByRole("button", {
      name: "Turn on sightings",
    })) as HTMLButtonElement;
    await waitFor(() =>
      expect(h.invoke.mock.calls.some(([c]) => c === "data_brokers_tavily_key_status")).toBe(true),
    );
    expect(turnOnBtn.disabled).toBe(true);
    await user.type(screen.getByLabelText("Tavily API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByText("A key is stored.")).toBeTruthy();
    expect(h.invoke).toHaveBeenCalledWith("data_brokers_tavily_set_key", { key: KEY });
    await waitFor(() => expect(turnOnBtn.disabled).toBe(false));
    await user.click(turnOnBtn);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect((await t.repos.privacySettings.sightings()).enabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Turn on" }));
    await screen.findByRole("button", { name: "Turn off sightings" });
    const sw = await t.repos.privacySettings.sightings();
    expect(sw.enabled).toBe(true);
    expect(sw.notice_at).not.toBeNull();
    cleanup();

    render(<SightingsPage {...props()} />);
    await waitFor(async () => expect((await searchButton()).disabled).toBe(false));
    expect(searchCalls()).toBe(0);
    expect(await t.repos.privacySightings.listFor(sam.id)).toEqual([]);
  });
});

describe("path 2: a pass searches only consenting adults with name, city and state", () => {
  it("stores catalog hits as Seen with a label, drops the rest and keeps no page text", async () => {
    const { sam, robin } = await adults();
    const kit = await t.repos.privacyMembers.create({
      full_name: "Kit Testchild",
      consent: "none",
      addresses: [{ street: null, city: "Springfield", state: "OR", postal_code: null }],
    });
    await turnOn();
    const spokeo = brokerOf("spokeo");
    const whitepages = brokerOf("whitepages");
    const samUrl = `https://www.${spokeo.domain}/Sam-Testperson/Oregon/Springfield/p100`;
    const robinUrl = `https://www.${whitepages.domain}/name/Robin-Testperson/OR/Portland`;
    const hits: Record<string, Hit[]> = {
      "Sam Testperson": [
        {
          url: samUrl,
          title: "Sam Testperson, Springfield, OR",
          content: "Sam Testperson lives in Springfield, OR.",
          rawContent: `Sam Testperson Springfield, OR ${PAGE_TEXT}`,
        },
        {
          url: "https://elsewhere.test/Sam-Testperson/Springfield",
          title: "Sam Testperson, Springfield, OR",
          content: "Sam Testperson Springfield, OR",
          rawContent: PAGE_TEXT,
        },
      ],
      "Robin Testperson": [
        {
          url: robinUrl,
          title: "Robin Testperson, Portland, OR",
          content: "Robin Testperson in Portland, OR.",
          rawContent: null,
        },
      ],
    };
    h.searchHits = (q) => Object.entries(hits).find(([name]) => q.includes(name))?.[1] ?? [];

    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    expect(await screen.findByText(/Not searched: skipped, no consent/)).toBeTruthy();
    const button = await searchButton();
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(searchCalls()).toBe(0);
    await user.click(button);
    expect(await screen.findByText(/2 searched, 2 new, 0 gone, 0 back/)).toBeTruthy();

    expect(searches).toHaveLength(8);
    for (const s of searches) {
      // Name, city and state only; the listing-style search adds fixed words, never more data.
      expect(s.query).toMatch(
        /^"(Sam Testperson|Robin Testperson)"( (Springfield|Portland))? OR( phone address age relatives)?$/,
      );
      expect(s.query).not.toMatch(/Kit|Testchild/);
    }
    expect(searches.filter((s) => s.query.includes("Sam Testperson"))).toHaveLength(4);
    expect(searches.filter((s) => s.query.includes("Robin Testperson"))).toHaveLength(4);

    const samRows = await t.repos.privacySightings.listFor(sam.id);
    expect(samRows).toHaveLength(1);
    expect(samRows[0]).toMatchObject({
      broker_id: spokeo.id,
      url: samUrl,
      status: "seen",
      label: "likely",
    });
    const robinRows = await t.repos.privacySightings.listFor(robin.id);
    expect(robinRows).toHaveLength(1);
    expect(robinRows[0]).toMatchObject({ broker_id: whitepages.id, url: robinUrl, status: "seen" });
    expect(await t.repos.privacySightings.listFor(kit.id)).toEqual([]);
    expect((await t.repos.privacySightings.list()).some((r) => r.url.includes("elsewhere"))).toBe(
      false,
    );

    const stored = JSON.stringify({
      s: await t.db.select("SELECT * FROM privacy_sightings"),
      q: await t.db.select("SELECT * FROM privacy_searches"),
    });
    expect(stored).not.toContain(PAGE_TEXT);
    expect(document.body.textContent).not.toContain(PAGE_TEXT);
    expect(document.body.textContent).not.toContain("elsewhere.test");
  });
});

describe("path 3: Gone after two misses once a letter was sent, then Back", () => {
  it("marks a missing listing Gone and a returning one Back without touching letters", async () => {
    const sam = await t.repos.privacyMembers.create({
      full_name: "Sam Testperson",
      consent: "self",
      addresses: [{ street: null, city: "Springfield", state: "OR", postal_code: null }],
    });
    await turnOn();
    const spokeo = brokerOf("spokeo");
    await t.repos.privacyLetters.record({
      member_id: sam.id,
      broker_id: spokeo.id,
      recipient: `privacy@${spokeo.domain}`,
      subject: "Request to delete personal information",
      legal_basis: "ccpa",
      law_state: "CA",
      state: "sent",
      sent_at: "2026-03-10T15:00:00Z",
      queued_at: "2026-03-10T15:00:00Z",
      due_at: "2026-04-24T15:00:00Z",
    });
    const lettersBefore = JSON.stringify(await t.repos.privacyLetters.list());
    const dueBefore = (await dueFollowups(t.repos, new Date("2026-03-11T00:00:00Z"))).length;

    const url = `https://www.${spokeo.domain}/Sam-Testperson/Oregon/Springfield/p100`;
    let present = true;
    h.searchHits = () =>
      present
        ? [
            {
              url,
              title: "Sam Testperson, Springfield, OR",
              content: "Sam Testperson lives in Springfield, OR.",
              rawContent: null,
            },
          ]
        : [];
    const port: SearchPort = (q, d, m) => tavilySearch(q, [...d], m);
    const pass = (iso: string) => runSightings(t.repos, port, new Date(iso));
    const status = async () => (await t.repos.privacySightings.listFor(sam.id))[0];

    expect(await pass("2026-04-01T10:00:00Z")).toMatchObject({ newSeen: 1, gone: 0, back: 0 });
    expect(await status()).toMatchObject({ status: "seen", misses: 0 });

    present = false;
    expect(await pass("2026-04-02T10:00:00Z")).toMatchObject({ gone: 0 });
    expect(await status()).toMatchObject({ status: "seen", misses: 1 });
    expect(await pass("2026-04-03T10:00:00Z")).toMatchObject({ gone: 1, back: 0 });
    expect(await status()).toMatchObject({ status: "gone", misses: 2 });

    present = true;
    expect(await pass("2026-04-04T10:00:00Z")).toMatchObject({ gone: 0, back: 1, newSeen: 0 });
    expect(await status()).toMatchObject({ status: "back", misses: 0 });
    expect(await t.repos.privacySightings.listFor(sam.id)).toHaveLength(1);

    expect(JSON.stringify(await t.repos.privacyLetters.list())).toBe(lettersBefore);
    expect((await dueFollowups(t.repos, new Date("2026-03-11T00:00:00Z"))).length).toBe(dueBefore);
  });

  it("never marks a listing Gone when no letter was sent to that broker", async () => {
    const sam = await t.repos.privacyMembers.create({
      full_name: "Sam Testperson",
      consent: "self",
      addresses: [{ street: null, city: "Springfield", state: "OR", postal_code: null }],
    });
    await turnOn();
    const url = `https://www.${brokerOf("spokeo").domain}/Sam-Testperson/Oregon/Springfield/p100`;
    h.searchHits = () => [
      {
        url,
        title: "Sam Testperson, Springfield, OR",
        content: "Sam Testperson lives in Springfield, OR.",
        rawContent: null,
      },
    ];
    const port: SearchPort = (q, d, m) => tavilySearch(q, [...d], m);
    await runSightings(t.repos, port, new Date("2026-04-01T10:00:00Z"));
    h.searchHits = () => [];
    await runSightings(t.repos, port, new Date("2026-04-02T10:00:00Z"));
    await runSightings(t.repos, port, new Date("2026-04-03T10:00:00Z"));
    expect((await t.repos.privacySightings.listFor(sam.id))[0].status).toBe("seen");
  });
});

describe("path 4: import an export through the wizard", () => {
  async function seedAlex() {
    return t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      birth_year: 1980,
      phones: ["555-0100"],
      consent: "self",
    });
  }

  async function runImport(user: ReturnType<typeof userEvent.setup>, choice: string) {
    render(<FamilyPage {...props()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    await screen.findByText(/People to add/);
    for (const radio of screen.getAllByLabelText(choice)) await user.click(radio);
    await user.click(screen.getByRole("button", { name: "Import" }));
    await user.click(await screen.findByRole("button", { name: "Confirm import" }));
    await screen.findByText("Import finished.");
  }

  it("reports every item, needs a choice, replaces, adds ledger letters as sent and is idempotent", async () => {
    const existing = await seedAlex();
    const user = userEvent.setup();
    render(<FamilyPage {...props()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    await screen.findByText(/People to add/);
    const text = screen.getByRole("dialog").textContent ?? "";
    expect(h.invoke).toHaveBeenCalledWith("data_brokers_read_export", { dir: "/exports/sample" });
    expect(text).toMatch(/People to add \(1\)/);
    expect(text).toMatch(/Cy Testperson/);
    expect(text).toMatch(/Already in the book \(1\)/);
    expect(text).toMatch(/Not imported: people/);
    expect(text).toMatch(/Bea Testperson/);
    expect(text).toMatch(/broken\.yaml/);
    expect(text).toMatch(/Letters to add/);
    expect(text).toMatch(/Letters skipped or not imported/);
    expect(text).toMatch(/Files and fields not imported/);
    expect(text).toContain("disabled_brokers entry: broker is not in the catalog");
    expect(text).toContain("letter_closing: letters, digits, spaces");
    expect(text).toContain("household_id: not imported");
    expect(text).toContain("message.id: not imported (5)");

    expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(screen.getByLabelText("Replace it with the imported one"));
    expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect((await t.repos.privacyMembers.list()).map((m) => m.id)).toEqual([existing.id]);
    await user.click(screen.getByRole("button", { name: "Import" }));
    await user.click(await screen.findByRole("button", { name: "Confirm import" }));
    await screen.findByText("Import finished.");

    const members = await t.repos.privacyMembers.list();
    expect(members.map((m) => m.full_name).sort()).toEqual(["Alex Testperson", "Cy Testperson"]);
    const alex = members.find((m) => m.id === existing.id);
    expect(alex?.emails).toEqual(["alex@example.test"]);
    expect(alex?.phones).toEqual([]);
    const cy = members.find((m) => m.full_name === "Cy Testperson");

    const letters = await t.repos.privacyLetters.list();
    expect(letters.length).toBeGreaterThan(0);
    expect(letters.every((l: PrivacyLetter) => l.state === "sent")).toBe(true);
    const cyLetter = letters.find((l) => l.member_id === cy?.id && l.broker_id === "spokeo");
    expect(cyLetter).toBeDefined();
    expect(cyLetter?.closed_at).not.toBeNull();
    const due = await dueFollowups(t.repos, new Date("2027-12-31T00:00:00Z"));
    expect(due.map((d) => d.direct.id)).not.toContain(cyLetter?.id);
    const alexSpokeo = letters.find((l) => l.member_id === existing.id && l.broker_id === "spokeo");
    expect(alexSpokeo).toMatchObject({ kind: "direct", state: "sent" });
    expect(due.map((d) => d.direct.id)).not.toContain(alexSpokeo?.id);
    cleanup();

    // The same folder again: every person now exists, nothing adds letters twice.
    const before = JSON.stringify(letters);
    const second = userEvent.setup();
    await runImport(second, "Keep the one in the book");
    expect(JSON.stringify(await t.repos.privacyLetters.list())).toBe(before);
    expect(await t.repos.privacyLetters.list()).toHaveLength(letters.length);
    expect((await t.repos.privacyMembers.list()).length).toBe(2);
    // the second import's stored report lists every letter as already in the book
    const logs = await t.repos.privacyImports.list();
    const secondReport = logs[0].report as {
      letters: { status: string; reason: string | null }[];
    };
    expect(secondReport.letters.length).toBeGreaterThan(0);
    const reasons = secondReport.letters
      .filter((l) => l.status === "skipped" && l.reason === "already in the book")
      .map((l) => l.reason);
    expect(reasons.length).toBe(letters.length);
    expect(logs[0].letters_added).toBe(0);
  });
});

describe("path 5: Tavily errors end the pass with a sentence", () => {
  it.each([
    ["quota", /no searches left/],
    ["invalid_key", /did not accept the key/],
    ["store_failed", /password store is not available/],
  ])("shows a sentence for %s and stops after the first call", async (code, sentence) => {
    const { sam, robin } = await adults();
    await turnOn();
    h.searchError = { code, message: "raw provider text" };
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    const button = await searchButton();
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    expect((await screen.findAllByText(sentence)).length).toBeGreaterThan(0);
    expect(searchCalls()).toBe(1);
    expect(screen.queryByText(new RegExp(code))).toBeNull();
    expect(screen.queryByText(/raw provider text/)).toBeNull();
    const last = await t.repos.privacySightings.lastSearches();
    expect(last.find((s) => s.member_id === sam.id)).toMatchObject({ error_code: code });
    expect(last.find((s) => s.member_id === robin.id)).toBeUndefined();
    expect(await t.repos.privacySightings.list()).toEqual([]);
  });

  it.each([
    ["rejected", /could not complete the search/],
    ["too_large", /more than fin-app can read/],
    ["invalid_request", /could not be built for this person/],
  ])("shows a sentence for %s, records it for the person and goes on", async (code, sentence) => {
    const { sam, robin } = await adults();
    await turnOn();
    h.searchError = { code, message: "raw provider text" };
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    const button = await searchButton();
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    expect((await screen.findAllByText(sentence)).length).toBeGreaterThan(0);
    expect(screen.queryByText(new RegExp(code))).toBeNull();
    expect(screen.queryByText(/raw provider text/)).toBeNull();
    const last = await t.repos.privacySightings.lastSearches();
    expect(last.find((s) => s.member_id === sam.id)).toMatchObject({ error_code: code });
    expect(last.find((s) => s.member_id === robin.id)).toMatchObject({ error_code: code });
  });
});
