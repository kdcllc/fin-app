// @vitest-environment jsdom
// Goal-B closing flows: Junk replies, the model cap, Confirm done and Button disabledReason.
// The Alpha Vantage key cleanup is a Rust background task, covered in src-tauri/src/price_quotes.rs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  list: vi.fn(),
  chat: vi.fn(),
  model: null as string | null,
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../src/ai-settings", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/ai-settings")>();
  return {
    ...real,
    loadAiSettings: async () => ({ ...real.DEFAULT_AI_SETTINGS, primaryModel: h.model }),
  };
});
vi.mock("../src/llm-bridge", () => ({
  createOllamaProvider: () => ({ chat: h.chat, cancel: vi.fn() }),
  llmStatus: async () => ({ reachable: true, version: null, baseUrl: "", error: null }),
}));
vi.mock("../src/outlook", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/outlook")>();
  return {
    ...real,
    outlookListMessages: h.list,
    loadOutlookSettings: async () => ({
      clientId: "0a1b2c3d-4e5f-6789-abcd-ef0123456789",
      connections: {
        "/books/sample/fin-app.db::module:data-brokers": {
          connectionId: "cmodule0123456789",
          address: "pat@example.test",
          name: null,
        },
      },
    }),
  };
});
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/sample/fin-app.db" }),
}));

import {
  BROKER_CATALOG,
  checkReplies,
  dueFollowups,
  MAX_MODEL_REPLIES,
  sendNextLetters,
  type InboxMessage,
} from "../src/core";
import { RepliesPage } from "../src/modules/data-brokers/RepliesPage";
import { TestSendControl } from "../src/components/TestSendControl";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented people, .test addresses only (CLAUDE.md rule 6).
const broker = BROKER_CATALOG.find((b) => b.privacy_email && !b.default_off);
if (broker === undefined) throw new Error("no mailbox broker in catalog");
const SENDER = `privacy@${broker.domain}`;
const SENT_AT = new Date("2026-03-10T15:00:00Z");
const LATE = new Date("2027-06-01T00:00:00Z");

let t: TestDb;
beforeEach(async () => {
  t = openTestDb();
  h.model = null;
  h.list.mockReset();
  h.list.mockResolvedValue({ messages: [], more: false });
  h.chat.mockReset();
  await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: 50 });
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

function mailAt(n: number, over: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: `m${n}`,
    internetMessageId: `<m${n}@mail.test>`,
    subject: "Hello",
    fromAddress: SENDER,
    fromName: null,
    receivedAt: new Date(Date.UTC(2026, 11, 2, 10, 0, n)).toISOString(),
    bodyType: "text",
    body: `zzz qqq xxx ${n}`,
    headers: [],
    truncated: false,
    ...over,
  };
}

const modelSays = (category: string) =>
  h.chat.mockImplementation(async () => ({
    message: { role: "assistant", content: JSON.stringify({ category }) },
    cancelled: false,
  }));

describe("goal B flows", () => {
  it("flow 1: inbox and Junk mail are both stored, Junk is labelled, and a repeated message key is stored once", async () => {
    await t.repos.moduleSchema.apply("data-brokers");
    // Core: the same message_key listed twice (Inbox and Junk) is stored once; Junk is reported.
    const core = await checkReplies(
      t.repos,
      async () => ({
        messages: [mailAt(1, { folder: "junk" }), mailAt(1, { folder: "inbox" }), mailAt(2)],
        more: false,
      }),
      null,
      SENT_AT,
    );
    expect(core.added).toBe(2);
    expect(core.alreadySeen).toBe(1);
    expect(core.foundInJunk).toEqual(["<m1@mail.test>"]);
    expect(await t.repos.privacyReplies.list()).toHaveLength(2);

    // Page: a fresh Junk message and a fresh Inbox message; only Junk rows are labelled.
    h.list.mockResolvedValue({
      messages: [mailAt(5, { folder: "junk" }), mailAt(6, { folder: "inbox" })],
      more: false,
    });
    render(<RepliesPage {...props()} />);
    expect(await screen.findByText(/2 new/)).toBeTruthy();
    // The stored folder keeps the label: the core run's Junk row (m1) and the fresh one (m5).
    expect(screen.getAllByText(/Found in Junk/)).toHaveLength(2);
    expect(await t.repos.privacyReplies.list()).toHaveLength(4);
  });

  it("flow 2: 25 unsorted replies give 20 model-sorted and 5 Needs review with a note; a model done keeps the follow-up pending", async () => {
    h.model = "test-model";
    modelSays("done");
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => SENT_AT,
    );
    // Authenticated mail (aligned dkim pass), so only the decided_by rule keeps the follow-up.
    const proof = [
      { name: "Authentication-Results", value: `dkim=pass header.d=${broker.domain}` },
    ];
    h.list.mockResolvedValue({
      messages: Array.from({ length: 25 }, (_, i) => mailAt(i + 1, { headers: proof })),
      more: false,
    });
    render(<RepliesPage {...props()} />);
    expect(
      await screen.findByText(new RegExp(`first ${MAX_MODEL_REPLIES} replies. 5 were left`)),
    ).toBeTruthy();
    expect(h.chat).toHaveBeenCalledTimes(20);
    const rows = await t.repos.privacyReplies.list();
    expect(rows).toHaveLength(25);
    expect(rows.filter((r) => r.decided_by === "model" && r.category === "done")).toHaveLength(20);
    expect(rows.every((r) => r.authenticated)).toBe(true);
    expect(rows.filter((r) => r.category === "needs_review")).toHaveLength(5);
    // A model-decided done never cancels the follow-up of the letter it matched.
    const matched = rows.find((r) => r.decided_by === "model" && r.letter_id !== null);
    expect(matched).toBeDefined();
    const due = await dueFollowups(t.repos, LATE);
    expect(due.map((d) => d.direct.id)).toContain(matched?.letter_id);
  });

  it("flow 3: Confirm done on a model-decided reply closes the letter (closed_at set) and no follow-up is due", async () => {
    const user = userEvent.setup();
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => SENT_AT,
    );
    const letter = (await t.repos.privacyLetters.list())[0];
    await t.repos.privacyReplies.insertIfNew({
      message_key: "k-model-done",
      letter_id: letter.id,
      broker_id: letter.broker_id,
      received_at: "2026-12-01T10:00:00Z",
      sender: SENDER,
      subject: "Your request",
      category: "done",
      decided_by: "model",
      authenticated: true,
      link_url: null,
      excerpt: "Record removed.",
    });
    expect((await dueFollowups(t.repos, LATE)).map((d) => d.direct.id)).toContain(letter.id);
    render(<RepliesPage {...props()} />);
    await user.click(await screen.findByRole("button", { name: /^Confirm done/ }));
    await waitFor(async () =>
      expect(
        (await t.repos.privacyLetters.list()).find((l) => l.id === letter.id)?.closed_at,
      ).not.toBeNull(),
    );
    expect((await dueFollowups(t.repos, LATE)).map((d) => d.direct.id)).not.toContain(letter.id);
  });

  it("flow 4: TestSendControl with no connection keeps Send focusable, ignores clicks and links the reason", async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => undefined);
    render(
      <TestSendControl
        defaultAddress="pat@example.test"
        send={send}
        errorText={(e) => String(e)}
        disabledReason="Connect an Outlook account first."
      />,
    );
    const button = screen.getByTestId("test-send-button") as HTMLButtonElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.disabled).toBe(false);
    const ids = (button.getAttribute("aria-describedby") ?? "").split(" ");
    const texts = ids.map((id) => document.getElementById(id)?.textContent);
    expect(texts).toContain("Connect an Outlook account first.");
    button.focus();
    expect(document.activeElement).toBe(button);
    await user.click(button);
    await user.keyboard("{Enter}");
    expect(send).not.toHaveBeenCalled();
  });
});
