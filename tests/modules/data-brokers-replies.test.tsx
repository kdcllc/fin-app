// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  list: vi.fn(),
  send: vi.fn(),
  openUrl: vi.fn(),
  connected: true,
  clientId: "0a1b2c3d-4e5f-6789-abcd-ef0123456789" as string | null,
  model: null as string | null,
  reachable: true,
  budgetSpent: false,
  capped: 0,
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));
vi.mock("../../src/ai-settings", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/ai-settings")>();
  return {
    ...real,
    loadAiSettings: async () => ({
      ...real.DEFAULT_AI_SETTINGS,
      primaryModel: h.model,
    }),
  };
});
vi.mock("../../src/llm-bridge", () => ({
  createOllamaProvider: () => ({ chat: vi.fn(), cancel: vi.fn() }),
  llmStatus: async () => ({ reachable: h.reachable, version: null, baseUrl: "", error: null }),
}));
vi.mock("../../src/outlook", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/outlook")>();
  return {
    ...real,
    outlookListMessages: h.list,
    outlookSend: h.send,
    loadOutlookSettings: async () => ({
      clientId: h.clientId,
      connections: h.connected
        ? {
            "/books/sample/fin-app.db::module:data-brokers": {
              connectionId: "cmodule0123456789",
              address: "pat@example.test",
              name: null,
            },
          }
        : {},
    }),
  };
});
vi.mock("../../src/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core")>();
  return {
    ...real,
    // The model budget is a real-time limit; this flag reports it as spent on an ordinary check.
    checkReplies: async (...args: Parameters<typeof real.checkReplies>) => {
      const report = await real.checkReplies(...args);
      return { ...report, modelBudgetSpent: h.budgetSpent, modelCapped: h.capped };
    },
  };
});
vi.mock("../../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/sample/fin-app.db" }),
}));

import { BROKER_CATALOG, createBusiness, sendNextLetters } from "../../src/core";
import { DATA_BROKERS_TOPICS } from "../../src/help/topics/data-brokers";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { RepliesPage } from "../../src/modules/data-brokers/RepliesPage";
import { OutlookError, type OutlookErrorCode } from "../../src/outlook";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people, .test addresses and https://*.test links only (CLAUDE.md rule 6).

const broker = BROKER_CATALOG.find((b) => b.privacy_email && !b.default_off);
if (broker === undefined) throw new Error("no mailbox broker in catalog");
const SENDER = `privacy@${broker.domain}`;

let t: TestDb;
beforeEach(async () => {
  t = openTestDb();
  await t.repos.moduleSchema.apply("data-brokers");
  h.connected = true;
  h.clientId = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
  h.model = null;
  h.reachable = true;
  h.budgetSpent = false;
  h.capped = 0;
  h.list.mockReset();
  h.list.mockResolvedValue({ messages: [], more: false });
  h.send.mockReset();
  h.send.mockResolvedValue(undefined);
  h.openUrl.mockReset();
  h.openUrl.mockResolvedValue(undefined);
  await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: 50 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  cleanup();
  t.close();
});

const props = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

async function seed(over: Partial<Parameters<typeof t.repos.privacyReplies.insertIfNew>[0]> = {}) {
  await t.repos.privacyReplies.insertIfNew({
    message_key: `k${Math.random()}`,
    letter_id: null,
    broker_id: broker?.id ?? null,
    received_at: "2026-12-01T10:00:00Z",
    sender: SENDER,
    subject: "About your request",
    category: "acknowledged",
    decided_by: "rules",
    authenticated: true,
    link_url: null,
    excerpt: "We received it.",
    ...over,
  });
}

const checkButton = () => screen.findByRole("button", { name: /Check replies|Checking/ });

describe("Replies page checking", () => {
  it("checks once on open, never on a timer, and again only on the button", async () => {
    // Fake timers go in before the first check, so a timer the page might start is caught.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    render(<RepliesPage {...props()} />);
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(1));
    const button = (await checkButton()) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(h.list).toHaveBeenCalledTimes(1);
    await user.click(button);
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
    vi.useRealTimers();
  });

  it("disables the button while a check runs", async () => {
    let release: (v: { messages: never[]; more: boolean }) => void = () => undefined;
    h.list.mockReturnValueOnce(new Promise((r) => (release = r)));
    render(<RepliesPage {...props()} />);
    const busy = (await screen.findByRole("button", { name: "Checking…" })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    release({ messages: [], more: false });
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Check replies" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it("summarises a check, marks unsorted mail Needs review and notes the rules-only mode", async () => {
    h.list.mockResolvedValue({
      messages: [
        {
          id: "m1",
          internetMessageId: "<m1@mail.test>",
          subject: "Hello",
          fromAddress: SENDER,
          fromName: null,
          receivedAt: "2026-12-02T10:00:00Z",
          bodyType: "text",
          body: "zzz qqq xxx",
          headers: [],
          truncated: true,
        },
      ],
      more: false,
    });
    render(<RepliesPage {...props()} />);
    expect(await screen.findByText(/1 new, 1 need review/)).toBeTruthy();
    expect(screen.getByText(/too long to read fully/)).toBeTruthy();
    expect(screen.getByText(/rules only/).textContent).toMatch(
      /Settings → AI assistant → Ask model/,
    );
    expect(screen.getAllByText("Needs review").length).toBeGreaterThan(0);
    expect(screen.getByText(/Not sorted/)).toBeTruthy();
  });

  it("tells the user when the model's time ran out during a check", async () => {
    h.budgetSpent = true;
    render(<RepliesPage {...props()} />);
    expect(
      await screen.findByText(/The local model's time ran out during this check/),
    ).toBeTruthy();
    cleanup();
    h.budgetSpent = false;
    render(<RepliesPage {...props()} />);
    await screen.findByText(/0 new, 0 need review/);
    expect(screen.queryByText(/time ran out/)).toBeNull();
  });

  it("shows the same rules-only note, naming the setting, when a model is set but every call failed", async () => {
    h.model = "test-model";
    h.list.mockResolvedValue({
      messages: [
        {
          id: "m9",
          internetMessageId: "<m9@mail.test>",
          subject: "Hello",
          fromAddress: SENDER,
          fromName: null,
          receivedAt: "2026-12-02T10:00:00Z",
          bodyType: "text",
          body: "zzz qqq xxx",
          headers: [],
          truncated: false,
        },
      ],
      more: false,
    });
    render(<RepliesPage {...props()} />);
    const note = await screen.findByText(/sorted by rules only/);
    expect(note.textContent).toMatch(/Settings → AI assistant → Ask model/);
  });

  it("DBR-13: with a model set but Ollama not reachable, says it is sorting with rules only and keeps the rows' statuses", async () => {
    h.model = "test-model";
    h.reachable = false;
    h.list.mockResolvedValue({
      messages: [
        {
          id: "m10",
          internetMessageId: "<m10@mail.test>",
          subject: "Hello",
          fromAddress: SENDER,
          fromName: null,
          receivedAt: "2026-12-02T10:00:00Z",
          bodyType: "text",
          body: "zzz qqq xxx",
          headers: [],
          truncated: false,
        },
      ],
      more: false,
    });
    render(<RepliesPage {...props()} />);
    expect(
      await screen.findByText(/Sorting with rules only — the local model is not reachable\./),
    ).toBeTruthy();
    expect(screen.queryByText(/No local model is set/)).toBeNull();
    expect(screen.getAllByText("Needs review").length).toBeGreaterThan(0);
    // Reachable again: the note is gone.
    cleanup();
    h.reachable = true;
    render(<RepliesPage {...props()} />);
    await screen.findByText(/\d+ new, \d+ need review/);
    expect(screen.queryByText(/is not reachable/)).toBeNull();
  });

  it("says so and points to the card when no account is connected, still listing stored replies", async () => {
    h.connected = false;
    await seed({ excerpt: "Stored one." });
    const p = props();
    render(<RepliesPage {...p} />);
    expect(await screen.findByText("Stored one.")).toBeTruthy();
    expect(h.list).not.toHaveBeenCalled();
    // D21: one message, one action: the card says "No account connected" and has the Connect
    // button; the banner stays out (it is only for a missing client ID).
    expect(await screen.findByText(/No account connected/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect Outlook" })).toBeTruthy();
    expect(screen.queryByText(/cannot be checked/)).toBeNull();
    expect(screen.queryByText(/not connected/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Open (Letters|Privacy settings)/ })).toBeNull();
  });

  it("the help says a Tavily 403 is treated as an invalid key", () => {
    expect(JSON.stringify(DATA_BROKERS_TOPICS)).toContain(
      "A Tavily answer of 403 is treated as an invalid key",
    );
  });

  it("the banner and the card for each setting point at the page that holds it", async () => {
    const user = userEvent.setup();
    // Outlook: with no client ID the card says Business settings, and so does the banner.
    h.connected = false;
    h.clientId = null;
    const replies = props();
    render(<RepliesPage {...replies} />);
    // D21: the banner says it once (the card stays out), with one button.
    expect(
      await screen.findAllByText(/Set the application \(client\) ID in Business settings/),
    ).toHaveLength(1);
    expect(screen.getAllByText(/account is connected|No account connected/)).toHaveLength(1);
    // D13: the button opens the Email tab of the default business (no business: the page).
    await user.click(await screen.findByRole("button", { name: "Open Business settings" }));
    expect(replies.onOpenPage).toHaveBeenCalledWith("business-settings");
    cleanup();
    const business = await createBusiness(t.repos, { name: "Sample Works" });
    const withBusiness = props();
    render(<RepliesPage {...withBusiness} />);
    await user.click(await screen.findByRole("button", { name: "Open Business settings" }));
    await waitFor(() =>
      expect(withBusiness.onOpenPage).toHaveBeenCalledWith("business-settings", {
        businessId: business.id,
        businessTab: "email",
      }),
    );
    cleanup();
    // Privacy settings: the Letters banner and the Settings → Modules card open the same page.
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, residence_state: null });
    const letters = props();
    render(<LettersPage {...letters} />);
    await user.click(await screen.findByRole("button", { name: "Open Privacy settings" }));
    expect(letters.onOpenPage).toHaveBeenCalledWith(dataBrokersModule.install?.settingsPageId);
  });

  it("asks to sign in again when reading mail is not permitted", async () => {
    h.list.mockRejectedValue(new OutlookError("needs_read_permission", "no"));
    render(<RepliesPage {...props()} />);
    expect(
      await screen.findByText("Sign in again so fin-app can read broker replies."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  });

  it("shows a plain sentence, never the raw code, for every mapped error code", async () => {
    const codes: OutlookErrorCode[] = [
      "invalid_client_id",
      "cancelled",
      "timeout",
      "denied",
      "admin_approval",
      "sign_in_expired",
      "no_password_store",
      "offline",
      "busy",
      "too_large",
      "bad_attachment",
      "bad_address",
      "send_unknown",
      "rejected",
    ];
    for (const code of codes) {
      h.list.mockReset();
      h.list.mockRejectedValue(new OutlookError(code, code));
      const view = render(<RepliesPage {...props()} />);
      await waitFor(() => expect(h.list).toHaveBeenCalled());
      await waitFor(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
      const alert = view.container.querySelector('[role="alert"]')?.textContent ?? "";
      expect(alert).not.toBe(code);
      expect(alert).toMatch(/ .*\.$/);
      expect(alert).not.toMatch(/[a-z]+_[a-z_]+/);
      view.unmount();
    }
    for (const raw of ["already_sending", "record_failed", "not_connected", "mystery_code"]) {
      h.list.mockReset();
      h.list.mockRejectedValue(new Error(raw));
      const view = render(<RepliesPage {...props()} />);
      await waitFor(() => expect(view.container.querySelector('[role="alert"]')).not.toBeNull());
      expect(view.container.querySelector('[role="alert"]')?.textContent ?? "").not.toContain(raw);
      view.unmount();
    }
  });
});

describe("Replies list", () => {
  it("renders reply text as plain text, with category and who decided", async () => {
    await seed({
      excerpt: '<img src=x onerror="alert(1)">',
      category: "needs_info",
      decided_by: "model",
    });
    const view = render(<RepliesPage {...props()} />);
    expect(await screen.findByText('<img src=x onerror="alert(1)">')).toBeTruthy();
    expect(view.container.querySelector("img")).toBeNull();
    expect(screen.getByText("Needs more information")).toBeTruthy();
    expect(screen.getByText(/Sorted by local model/)).toBeTruthy();
  });

  it("shows the link button only with a link, confirms the host, then opens it without fetching", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const user = userEvent.setup();
    await seed({ category: "acknowledged" });
    await seed({
      category: "confirm_link",
      link_url: `https://${broker?.domain}/confirm/abc`,
    });
    render(<RepliesPage {...props()} />);
    const buttons = await screen.findAllByRole("button", { name: /Open confirmation link/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain(broker?.domain ?? "");
    await user.click(buttons[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(new RegExp(broker?.domain ?? "")).textContent).toContain(
      broker?.domain ?? "",
    );
    expect(h.openUrl).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(h.openUrl).not.toHaveBeenCalled();
    await user.click(buttons[0]);
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Open link" }),
    );
    await waitFor(() =>
      expect(h.openUrl).toHaveBeenCalledWith(`https://${broker?.domain}/confirm/abc`),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("marks a reply handled and moves it under Handled", async () => {
    const user = userEvent.setup();
    await seed({ excerpt: "Please keep this." });
    render(<RepliesPage {...props()} />);
    await screen.findByText("Not matched to a letter");
    await user.click(await screen.findByRole("button", { name: /^Mark handled/ }));
    await waitFor(() => expect(screen.getByText(/^Handled \(1\)/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /^Mark handled/ })).toBeNull();
    expect((await t.repos.privacyReplies.list())[0].handled_at).not.toBeNull();
  });
});

describe("Replies page: Junk, model cap and Confirm done", () => {
  const mailAt = (n: number, over: Record<string, unknown> = {}) => ({
    id: `m${n}`,
    internetMessageId: `<m${n}@mail.test>`,
    subject: "Hello",
    fromAddress: SENDER,
    fromName: null,
    receivedAt: `2026-12-02T10:00:0${n}Z`,
    bodyType: "text",
    body: "zzz qqq xxx",
    headers: [],
    truncated: false,
    ...over,
  });

  it("labels a reply found in Junk, and not one from the Inbox", async () => {
    h.list.mockResolvedValue({
      messages: [mailAt(1, { folder: "junk" }), mailAt(2, { folder: "inbox" })],
      more: false,
    });
    render(<RepliesPage {...props()} />);
    expect(await screen.findByText(/2 new/)).toBeTruthy();
    expect(screen.getAllByText(/Found in Junk/)).toHaveLength(1);
  });

  it("keeps Found in Junk after the page is unmounted and mounted again", async () => {
    h.list.mockResolvedValue({
      messages: [mailAt(1, { folder: "junk" }), mailAt(2, { folder: "inbox" })],
      more: false,
    });
    const first = render(<RepliesPage {...props()} />);
    expect(await screen.findByText(/2 new/)).toBeTruthy();
    first.unmount();
    // Second mount reads nothing new: the label comes from the stored folder.
    h.list.mockResolvedValue({ messages: [], more: false });
    render(<RepliesPage {...props()} />);
    await waitFor(() => expect(screen.getAllByText(/Found in Junk/)).toHaveLength(1));
    expect((await t.repos.privacyReplies.list()).map((r) => r.folder).sort()).toEqual([
      "inbox",
      "junk",
    ]);
  });

  it("notes how many replies were left for review when the model count cap is reached", async () => {
    const real = await import("../../src/core");
    h.list.mockResolvedValue({
      messages: [mailAt(1), mailAt(2)],
      more: false,
    });
    h.capped = 2;
    render(<RepliesPage {...props()} />);
    expect(
      await screen.findByText(new RegExp(`first ${real.MAX_MODEL_REPLIES} replies. 2 were left`)),
    ).toBeTruthy();
  });

  it("Confirm done closes the letter and marks the reply handled; Mark handled alone does not", async () => {
    const user = userEvent.setup();
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => new Date("2026-03-10T15:00:00Z"),
    );
    const letter = (await t.repos.privacyLetters.list())[0];
    await seed({
      letter_id: letter.id,
      category: "done",
      decided_by: "model",
      excerpt: "Record removed.",
    });
    await seed({
      letter_id: letter.id,
      category: "done",
      decided_by: "rules",
      message_key: "rules-done",
    });
    render(<RepliesPage {...props()} />);
    await screen.findByText(/Model suggests done/);
    // Any open reply matched to a letter offers Confirm done; the model one is only flagged.
    expect(screen.getAllByRole("button", { name: /^Confirm done/ })).toHaveLength(2);
    expect(screen.getAllByText(/Model suggests done/)).toHaveLength(1);
    const modelRow = screen.getByText(/Model suggests done/).closest("li") as HTMLElement;
    await user.click(within(modelRow).getByRole("button", { name: /^Confirm done/ }));
    await waitFor(async () =>
      expect(
        (await t.repos.privacyLetters.list()).find((l) => l.id === letter.id)?.closed_at,
      ).not.toBeNull(),
    );
    const modelReply = (await t.repos.privacyReplies.list()).find((r) => r.decided_by === "model");
    expect(modelReply?.handled_at).not.toBeNull();
    expect(modelReply?.decided_by).toBe("model");
  });
});

describe("Replies page: Confirm done is all or nothing", () => {
  it("a failing markHandled inside the transaction leaves the letter open and the reply unhandled", async () => {
    const user = userEvent.setup();
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => new Date("2026-03-10T15:00:00Z"),
    );
    const letter = (await t.repos.privacyLetters.list())[0];
    await seed({
      letter_id: letter.id,
      category: "done",
      decided_by: "model",
      message_key: "k-tx",
    });
    // Same real transaction (so a failure rolls back), but the reply write inside it fails.
    const failing = {
      ...t.repos,
      withTransaction: <T,>(fn: (tx: typeof t.repos) => Promise<T>) =>
        t.repos.withTransaction((tx) =>
          fn({
            ...tx,
            privacyReplies: {
              ...tx.privacyReplies,
              markHandled: async () => {
                throw new Error("invented write failure");
              },
            },
          }),
        ),
    } as typeof t.repos;
    render(<RepliesPage {...props()} repos={failing} />);
    await user.click(await screen.findByRole("button", { name: /^Confirm done/ }));
    await waitFor(() => expect(document.querySelector(".ui-alert--error")).not.toBeNull());
    const after = (await t.repos.privacyLetters.list()).find((l) => l.id === letter.id);
    expect(after?.closed_at ?? null).toBeNull();
    const reply = (await t.repos.privacyReplies.list()).find((r) => r.message_key === "k-tx");
    expect(reply?.handled_at ?? null).toBeNull();
  });
});

describe("Follow-ups on the Letters page", () => {
  it("sends due follow-ups only after confirming, and stops at the daily cap", async () => {
    const user = userEvent.setup();
    const past = () => new Date("2026-03-10T15:00:00Z");
    const first = await sendNextLetters(t.repos, async () => undefined, past);
    expect(first.sent).toBeGreaterThan(2);
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, daily_cap: 2 });

    render(<LettersPage {...props()} />);
    const send = await screen.findByRole("button", { name: "Send follow-ups" });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText(/2 can go today; \d+ waits? for tomorrow/)).toBeTruthy();
    await user.click(send);
    const dialog = await screen.findByRole("dialog");
    expect(h.send).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(h.send).not.toHaveBeenCalled();

    await user.click(send);
    const confirmDialog = await screen.findByRole("dialog");
    // The confirmation names the recipients (DBR-14), taken from the catalog.
    const shown = within(confirmDialog).getByText(/follow-ups? from/).textContent ?? "";
    expect(shown).toMatch(/to: .+@.+/);
    await user.click(within(confirmDialog).getByRole("button", { name: "Send follow-ups" }));
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Sent 2 follow-ups/)).toBeTruthy();
    const reminders = (await t.repos.privacyLetters.list()).filter((r) => r.kind === "reminder");
    expect(reminders.filter((r) => r.state === "sent")).toHaveLength(2);
    expect(h.send).toHaveBeenCalledTimes(2);
  });
});
