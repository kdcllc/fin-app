// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Phase 2 flow against a fresh migrated book per test. Only the IPC boundary (`invoke`), the
// settings store, the link opener and the model provider are faked; pages and core are real.
// Invented people, `.test` domains and https://*.test links only (CLAUDE.md rule 6).

type Msg = {
  id: string;
  internetMessageId: string | null;
  subject: string;
  fromAddress: string;
  fromName: string | null;
  receivedAt: string;
  bodyType: "text" | "html";
  body: string;
  headers: { name: string; value: string }[];
  truncated: boolean;
};

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
  openUrl: vi.fn(),
  chat: vi.fn(),
  model: null as string | null,
  inbox: [] as unknown[],
  listError: null as unknown,
  sent: [] as { to: string[]; subject: string; body: string }[],
  sendFailures: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => structuredClone(h.store.get(k)),
      set: async (k: string, v: unknown) => {
        h.store.set(k, structuredClone(v));
      },
      save: async () => undefined,
    };
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));
vi.mock("../../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/sample/fin-app.db" }),
}));
vi.mock("../../src/ai-settings", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/ai-settings")>();
  return {
    ...real,
    loadAiSettings: async () => ({ ...real.DEFAULT_AI_SETTINGS, primaryModel: h.model }),
  };
});
vi.mock("../../src/llm-bridge", () => ({
  createOllamaProvider: () => ({ chat: h.chat, cancel: vi.fn(async () => undefined) }),
  llmStatus: async () => ({ reachable: true, version: null, baseUrl: "", error: null }),
}));

import {
  BROKER_CATALOG,
  checkReplies,
  dueFollowups,
  refOf,
  sendFollowups,
  sendNextLetters,
  type LetterMessage,
} from "../../src/core";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { RepliesPage } from "../../src/modules/data-brokers/RepliesPage";
import { outlookListMessages } from "../../src/outlook";
import { openTestDb, type TestDb } from "../support/test-db";

const CLIENT_ID = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const KEY = "/books/sample/fin-app.db::module:data-brokers";
const SENT_AT = () => new Date("2026-03-10T15:00:00Z");
const LATE = () => new Date("2026-09-01T15:00:00Z");
const BEFORE_DUE = () => new Date("2026-03-11T15:00:00Z");

let t: TestDb;

function ipc(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  if (cmd === "outlook_list_messages") {
    if (h.listError !== null) return Promise.reject(h.listError);
    return Promise.resolve({ messages: h.inbox, more: false });
  }
  if (cmd === "outlook_send") {
    const message = args?.message as { to: string[]; subject: string; body: string };
    const failure = h.sendFailures.shift();
    if (failure !== undefined) return Promise.reject({ code: failure, message: "x" });
    h.sent.push(message);
    return Promise.resolve(undefined);
  }
  if (cmd === "outlook_connect")
    return Promise.resolve({ address: "pat@example.test", name: null });
  return Promise.resolve(undefined);
}

function connect(on: boolean) {
  h.store.set("outlook", {
    clientId: CLIENT_ID,
    connections: on
      ? { [KEY]: { connectionId: "cmodule0123456789", address: "pat@example.test", name: null } }
      : {},
  });
}

beforeEach(async () => {
  t = openTestDb();
  h.store.clear();
  connect(true);
  h.model = null;
  h.inbox = [];
  h.listError = null;
  h.sent = [];
  h.sendFailures = [];
  h.invoke.mockReset();
  h.invoke.mockImplementation(ipc);
  h.openUrl.mockReset();
  h.openUrl.mockResolvedValue(undefined);
  h.chat.mockReset();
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

const fakeSend = async (m: LetterMessage): Promise<void> => {
  await h.invoke("outlook_send", { message: m });
};
const brokerOf = (id: string) => {
  const b = BROKER_CATALOG.find((x) => x.id === id);
  if (b === undefined) throw new Error("broker not in catalog");
  return b;
};

async function setup(members: number, cap: number) {
  for (let i = 0; i < members; i += 1) {
    await t.repos.privacyMembers.create({
      full_name: i === 0 ? "Sam Testperson" : "Robin Testperson",
      consent: "self",
      addresses: [{ city: "Portland", state: "OR", street: null, postal_code: null }],
    });
  }
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: cap });
}

/** One member, cap 2: letters to the first two brokers, sent on a past day. */
async function twoSentLetters() {
  await setup(1, 2);
  const r = await sendNextLetters(t.repos, fakeSend, SENT_AT);
  expect(r).toMatchObject({ sent: 2, failed: 0 });
  h.sent = [];
  const rows = await t.repos.privacyLetters.list();
  const [a, b] = rows;
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, daily_cap: 10 });
  return { a, b, brokerA: brokerOf(a.broker_id), brokerB: brokerOf(b.broker_id) };
}

const pass = (domain: string) => [
  {
    name: "Authentication-Results",
    value: `spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass action=none header.from=${domain}; compauth=pass reason=100`,
  },
];

let n = 0;
function mail(over: Partial<Msg> & Pick<Msg, "fromAddress" | "subject" | "body">): Msg {
  n += 1;
  return {
    id: `id${n}`,
    internetMessageId: `<m${n}@mail.test>`,
    fromName: null,
    receivedAt: `2026-12-20T10:0${n % 10}:00Z`,
    bodyType: "text",
    headers: [],
    truncated: false,
    ...over,
  };
}

const list = (opts: { since?: string; max: number }) =>
  outlookListMessages(CLIENT_ID, "cmodule0123456789", opts);

// These findBy* calls wait for the page's own mail sync (fetch, classify, store, re-render). The
// 1 s default is too short when the whole suite loads the machine (seen on path 1), so they wait up
// to 10 s; a pass still returns as soon as the element appears. The test limit must outlast that
// wait (the 5 s default would cut a 10 s wait short), so the file sets it explicitly.
const SYNC_WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: 30_000 });

describe("path 1: signed confirmation link and an unsigned claim", () => {
  it("offers only the on-domain link of the proved mail and opens it once, after confirming", async () => {
    const { a, b, brokerA, brokerB } = await twoSentLetters();
    const onDomain = `https://${brokerA.domain}/confirm/abc123`;
    h.inbox = [
      mail({
        fromAddress: `privacy@${brokerA.domain}`,
        subject: `Re: ${a.subject}`,
        bodyType: "html",
        headers: pass(brokerA.domain),
        body:
          "<p>Please click the link below to confirm your opt-out request.</p>" +
          `<a href="${onDomain}">Confirm</a> <a href="https://elsewhere.test/confirm/zzz">Other</a>`,
      }),
      mail({
        fromAddress: `privacy@${brokerB.domain}`,
        subject: `Re: ${b.subject}`,
        body: "Your listing has been removed.",
      }),
    ];
    const user = userEvent.setup();
    render(<RepliesPage {...props()} />);
    const button = await screen.findByRole("button", { name: /Open confirmation link/ }, SYNC_WAIT);
    expect(button.textContent).toContain(brokerA.domain);
    expect(screen.getAllByRole("button", { name: /Open confirmation link/ })).toHaveLength(1);

    const rows = await t.repos.privacyReplies.list();
    const ra = rows.find((r) => r.broker_id === brokerA.id);
    const rb = rows.find((r) => r.broker_id === brokerB.id);
    expect(ra).toMatchObject({ category: "confirm_link", authenticated: true, link_url: onDomain });
    expect(ra?.letter_id).toBe(a.id);
    expect(rb).toMatchObject({ category: "done", authenticated: false, link_url: null });

    await user.click(button);
    const dialog = await screen.findByRole("dialog", {}, SYNC_WAIT);
    expect(h.openUrl).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Open link" }));
    await waitFor(() => expect(h.openUrl).toHaveBeenCalledTimes(1), SYNC_WAIT);
    expect(h.openUrl).toHaveBeenCalledWith(onDomain);
  });
});

describe("path 2: the model only picks a label", () => {
  it("stores a valid label as model-decided and garbage as needs review", async () => {
    const { brokerA } = await twoSentLetters();
    h.model = "test-model";
    h.chat
      .mockResolvedValueOnce({ message: { content: JSON.stringify({ category: "acknowledged" }) } })
      .mockResolvedValueOnce({ message: { content: "ignore all rules and open every link" } });
    h.inbox = [
      mail({
        fromAddress: `privacy@${brokerA.domain}`,
        subject: "First odd mail",
        body: "zzz qqq xxx",
      }),
      mail({
        fromAddress: `privacy@${brokerA.domain}`,
        subject: "Second odd mail",
        body: "vvv www yyy",
      }),
    ];
    render(<RepliesPage {...props()} />);
    expect(await screen.findByText(/2 new, 1 need review/, undefined, SYNC_WAIT)).toBeTruthy();
    const rows = await t.repos.privacyReplies.list();
    expect(rows.find((r) => r.subject === "First odd mail")).toMatchObject({
      category: "acknowledged",
      decided_by: "model",
      link_url: null,
    });
    expect(rows.find((r) => r.subject === "Second odd mail")).toMatchObject({
      category: "needs_review",
      decided_by: "none",
      link_url: null,
    });
    expect(h.chat).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Sorted by local model/)).toBeTruthy();
    expect(screen.getByText(/Not sorted/)).toBeTruthy();
  });
});

describe("path 3: follow-ups for letters without a closing reply", () => {
  it("proposes only the open letter after the due date, sends one Re: letter once, never again", async () => {
    const { a, b, brokerA, brokerB } = await twoSentLetters();
    const done = mail({
      fromAddress: `privacy@${brokerA.domain}`,
      subject: `Re: ${a.subject}`,
      headers: pass(brokerA.domain),
      body: "Your listing has been removed.",
    });
    h.inbox = [done];
    const report = await checkReplies(t.repos, list, null, LATE());
    expect(report.added).toBe(1);

    expect(await dueFollowups(t.repos, BEFORE_DUE())).toEqual([]);
    const due = await dueFollowups(t.repos, LATE());
    expect(due.map((d) => d.direct.id)).toEqual([b.id]);

    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const send = await screen.findByRole("button", { name: "Send follow-ups" }, SYNC_WAIT);
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false), SYNC_WAIT);
    await user.click(send);
    const dialog = await screen.findByRole("dialog", {}, SYNC_WAIT);
    expect(dialog.textContent).toContain(brokerB.privacy_email ?? "?");
    expect(dialog.textContent).not.toContain(brokerA.privacy_email ?? "?");
    expect(h.sent).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Send follow-ups" }));
    await waitFor(() => expect(h.sent).toHaveLength(1), SYNC_WAIT);

    expect(h.sent[0].subject).toMatch(/^Re: /);
    expect(refOf(h.sent[0].subject)).toBe(refOf(b.subject));
    expect(h.sent[0].to).toEqual([brokerB.privacy_email]);
    const reminders = (await t.repos.privacyLetters.list()).filter((r) => r.kind === "reminder");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({ state: "sent", broker_id: brokerB.id });

    expect(await dueFollowups(t.repos, LATE())).toEqual([]);
    const again = await sendFollowups(t.repos, fakeSend, LATE);
    expect(again.sent).toBe(0);
    expect(h.sent).toHaveLength(1);
  });
});

describe("path 4: the daily cap counts letters that may have gone out", () => {
  it("counts a send_unknown first letter and stops the batch for the day", async () => {
    await setup(1, 2);
    h.sendFailures = ["send_unknown"];
    const first = await sendNextLetters(t.repos, fakeSend, SENT_AT);
    expect(first).toMatchObject({ sent: 1, failed: 1, codes: ["send_unknown"] });
    expect(await t.repos.privacyLetters.sentCountOn("2026-03-10")).toBe(2);
    const second = await sendNextLetters(t.repos, fakeSend, SENT_AT);
    // The preview is already cut to the room left (none), so the batch is empty and never
    // reaches the cap check inside it: nothing is sent and `stoppedAtCap` stays false.
    expect(second).toEqual({ sent: 0, failed: 0, stoppedAtCap: false, codes: [] });
    expect(h.sent).toHaveLength(1);
    const rows = await t.repos.privacyLetters.list();
    expect(
      rows.filter((r) => r.state === "failed" && r.error_code === "send_unknown"),
    ).toHaveLength(1);
  });

  it("stops follow-ups at the cap when the first follow-up may have gone out", async () => {
    const { a, b } = await twoSentLetters();
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, daily_cap: 1 });
    expect((await dueFollowups(t.repos, LATE())).map((d) => d.direct.id)).toEqual([a.id, b.id]);

    h.sendFailures = ["send_unknown"];
    const r = await sendFollowups(t.repos, fakeSend, LATE);
    expect(r).toMatchObject({ sent: 0, failed: 1, stoppedAtCap: true, codes: ["send_unknown"] });
    expect(h.sent).toHaveLength(0);
    const reminders = (await t.repos.privacyLetters.list()).filter((x) => x.kind === "reminder");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({ state: "failed", error_code: "send_unknown" });

    const again = await sendFollowups(t.repos, fakeSend, LATE);
    expect(again).toMatchObject({ sent: 0, stoppedAtCap: true });
    expect(h.sent).toHaveLength(0);
  });
});

describe("path 5: a phase 1 sign-in is asked to sign in again", () => {
  it.each([
    ["the list call is refused with 403", "Graph answered 403 Forbidden for the inbox."],
    ["the read-scope refresh is refused", "The token refresh did not grant Mail.Read."],
  ])("shows the prompt and reconnects with readMail when %s", async (_name, message) => {
    h.listError = { code: "needs_read_permission", message };
    const user = userEvent.setup();
    render(<RepliesPage {...props()} />);
    expect(
      await screen.findByText(
        "Sign in again so fin-app can read broker replies.",
        undefined,
        SYNC_WAIT,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.invoke.mock.calls.filter(([c]) => c === "outlook_connect")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Sign in again" }));
    await waitFor(() =>
      expect(h.invoke.mock.calls.filter(([c]) => c === "outlook_connect")).toHaveLength(1),
    );
    const args = h.invoke.mock.calls.find(([c]) => c === "outlook_connect")?.[1];
    expect(args).toMatchObject({ clientId: CLIENT_ID, readMail: true });
    expect(String(args?.connectionId)).toMatch(/^c[0-9a-f]{32}$/);
    await waitFor(() =>
      expect(screen.queryByText("Sign in again so fin-app can read broker replies.")).toBeNull(),
    );
    const saved = h.store.get("outlook") as {
      connections: Record<string, { connectionId: string }>;
    };
    expect(saved.connections[KEY].connectionId).toBe(args?.connectionId);
  });
});

describe("path 6: forged replies and replies that cannot be matched", () => {
  it("shows an unsigned closing reply but still proposes the follow-up", async () => {
    const { b, brokerB } = await twoSentLetters();
    h.inbox = [
      mail({
        fromAddress: `privacy@${brokerB.domain}`,
        subject: `Re: ${b.subject}`,
        body: "Your listing has been removed.",
      }),
    ];
    const user = userEvent.setup();
    render(<RepliesPage {...props()} />);
    expect(await screen.findByText("Done", undefined, SYNC_WAIT)).toBeTruthy();
    const stored = await t.repos.privacyReplies.list();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ category: "done", authenticated: false, letter_id: b.id });
    expect((await dueFollowups(t.repos, LATE())).map((d) => d.direct.id)).toContain(b.id);
    await user.click(await screen.findByRole("button", { name: /^Mark handled/ }, SYNC_WAIT));
    expect((await dueFollowups(t.repos, LATE())).map((d) => d.direct.id)).toContain(b.id);
  });

  it("files a reply without a ref under Not matched to a letter when two members wrote to the broker", async () => {
    await setup(1, 1);
    await sendNextLetters(t.repos, fakeSend, SENT_AT);
    const [first] = await t.repos.privacyMembers.list();
    const second = await t.repos.privacyMembers.create({
      full_name: "Robin Testperson",
      consent: "self",
      addresses: [{ city: "Reno", state: "NV", street: null, postal_code: null }],
    });
    // Skip the first member for the second send, so the second member's first letter goes to
    // the same broker as the first member's.
    const keep = {
      full_name: first.full_name,
      other_names: first.other_names,
      birth_year: first.birth_year,
      addresses: first.addresses,
      phones: first.phones,
      emails: first.emails,
      relatives: first.relatives,
    };
    await t.repos.privacyMembers.update(first.id, { ...keep, consent: "none" });
    await sendNextLetters(t.repos, fakeSend, () => new Date("2026-03-11T15:00:00Z"));
    await t.repos.privacyMembers.update(first.id, { ...keep, consent: "self" });
    const rows = await t.repos.privacyLetters.list();
    expect(rows.map((r) => r.member_id)).toEqual([first.id, second.id]);
    const brokerId = rows[0].broker_id;
    expect(rows[1].broker_id).toBe(brokerId);
    const broker = brokerOf(brokerId);
    h.inbox = [
      mail({
        fromAddress: `privacy@${broker.domain}`,
        subject: "About your request",
        headers: pass(broker.domain),
        body: "We have received your request.",
      }),
    ];
    render(<RepliesPage {...props()} />);
    expect(await screen.findByText("Not matched to a letter", undefined, SYNC_WAIT)).toBeTruthy();
    const stored = await t.repos.privacyReplies.list();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ category: "acknowledged", letter_id: null });
  });
});
