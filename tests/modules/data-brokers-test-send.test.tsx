// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Invented people and example addresses only (CLAUDE.md rule 6). Outlook is mocked; no network.

const h = vi.hoisted(() => ({
  send: vi.fn<
    (clientId: string, connectionId: string, message: Record<string, unknown>) => Promise<void>
  >(),
  connect: vi.fn<(args: Record<string, unknown>) => Promise<undefined>>(async () => undefined),
  connected: true,
  sendAs: null as string | null,
}));

vi.mock("../../src/outlook", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/outlook")>();
  return {
    ...real,
    outlookSend: h.send,
    connectOutlookAccount: h.connect,
    loadOutlookSettings: async () => ({
      clientId: "0a1b2c3d-4e5f-6789-abcd-ef0123456789",
      connections: h.connected
        ? {
            "/books/sample/fin-app.db::module:data-brokers": {
              connectionId: "cmodule0123456789",
              address: "pat@example.test",
              name: null,
              ...(h.sendAs ? { sendAs: h.sendAs } : {}),
            },
          }
        : {},
    }),
  };
});
vi.mock("../../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/sample/fin-app.db" }),
}));

import { nextLetters, sendNextLetters } from "../../src/core";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { LetterTemplateEditor } from "../../src/modules/data-brokers/LetterTemplateEditor";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

beforeEach(async () => {
  t = openTestDb({ newBook: true, modules: ["data-brokers"] });
  h.connected = true;
  h.sendAs = null;
  h.send.mockReset();
  h.send.mockResolvedValue(undefined);
  h.connect.mockClear();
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

async function setup(cap: number, members: string[]) {
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: cap });
  for (const name of members)
    await t.repos.privacyMembers.create({ full_name: name, consent: "self" });
}

function sentMessage(index = 0) {
  return h.send.mock.calls[index][2] as {
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    trackingRef?: unknown;
  };
}

/** The address field that belongs to the control whose button is `button`. */
function addressOf(button: HTMLElement): HTMLInputElement {
  return (button.closest('[data-testid="test-send"]') as HTMLElement).querySelector(
    '[data-testid="test-send-address"]',
  ) as HTMLInputElement;
}

async function enabled(name: RegExp | string) {
  const b = (await screen.findByRole("button", { name })) as HTMLButtonElement;
  await waitFor(() => expect(b.disabled).toBe(false));
  return b;
}

describe("Letters page Send to me", () => {
  it("TSD-13: a Not sent letter offers Send to me, which sends the rewritten letter as a test and leaves the row alone", async () => {
    await setup(2, ["Sam Testperson"]);
    const { letters } = await nextLetters(t.repos, new Date());
    const q = letters[0];
    await t.repos.privacyLetters.record({
      member_id: q.member_id,
      broker_id: q.broker_id,
      recipient: q.recipient,
      subject: q.subject,
      legal_basis: q.legal_basis,
      law_state: q.law_state,
      state: "failed",
      error_code: "offline",
    });
    const before = await t.repos.privacyLetters.list();
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const notSent = (await screen.findByText("Not sent")).closest("section") ?? document.body;
    const button = await within(notSent).findByRole("button", {
      name: /^Send to me: letter from Sam Testperson to /,
    });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    await user.click(button);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const m = sentMessage();
    expect(m.to).toEqual(["pat@example.test"]);
    expect(m.to).not.toContain(q.recipient);
    expect(m.subject.startsWith("[Test] ")).toBe(true);
    expect(m.body).toContain("Sam Testperson");
    expect(m).not.toHaveProperty("trackingRef");
    await screen.findByText(/Test sent to pat@example.test/);
    expect(await t.repos.privacyLetters.list()).toEqual(before);
  });

  it("a queued letter goes to the default address as [Test] with no ref and no tracking ref, and nothing is recorded", async () => {
    await setup(2, ["Sam Testperson"]);
    const { letters } = await nextLetters(t.repos, new Date());
    expect(letters[0].subject).toContain("[ref");
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const buttons = await screen.findAllByRole("button", {
      name: /^Send to me: Sam Testperson to /,
    });
    expect(buttons).toHaveLength(letters.length);
    const before = await t.repos.privacyLetters.list();
    expect(addressOf(buttons[0]).value).toBe("pat@example.test");
    await waitFor(() => expect((buttons[0] as HTMLButtonElement).disabled).toBe(false));
    await user.click(buttons[0]);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(h.send.mock.calls[0][1]).toBe("cmodule0123456789");
    const m = sentMessage();
    expect(m.to).toEqual(["pat@example.test"]);
    expect(m.subject.startsWith("[Test] ")).toBe(true);
    expect(m.subject).not.toContain("[ref");
    expect(m.body).toBe(letters[0].body);
    expect(m).not.toHaveProperty("trackingRef");
    expect(m.to).not.toContain(letters[0].recipient);
    await screen.findByText(/Test sent to pat@example.test/);
    expect(await t.repos.privacyLetters.list()).toEqual(before);
    expect(await t.repos.privacyLetters.list()).toEqual([]);
    // The queue shown is unchanged and the real Send is still available.
    expect(screen.getAllByRole("button", { name: /^Send to me: Sam Testperson to / })).toHaveLength(
      letters.length,
    );
    expect((await enabled("Send")).disabled).toBe(false);
  });

  it("uses the saved alias as the default address and sends to a typed address instead when edited", async () => {
    h.sendAs = "alias@example.test";
    await setup(2, ["Sam Testperson"]);
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const [first] = await screen.findAllByRole("button", {
      name: /^Send to me: Sam Testperson to /,
    });
    await waitFor(() => expect(addressOf(first).value).toBe("alias@example.test"));
    await user.clear(addressOf(first));
    await user.type(addressOf(first), "typed@example.test");
    await waitFor(() => expect((first as HTMLButtonElement).disabled).toBe(false));
    await user.click(first);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(sentMessage().to).toEqual(["typed@example.test"]);
  });

  it("an invalid typed address disables the button", async () => {
    await setup(2, ["Sam Testperson"]);
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const [first] = await screen.findAllByRole("button", {
      name: /^Send to me: Sam Testperson to /,
    });
    await user.clear(addressOf(first));
    await user.type(addressOf(first), "nope");
    expect((first as HTMLButtonElement).disabled).toBe(true);
    await user.click(first);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a sample letter (member beyond the cap) can be test-sent and records nothing", async () => {
    await setup(1, ["Sam Testperson", "Lee Testperson"]);
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const sample = await screen.findByRole("button", {
      name: "Send to me: sample letter for Lee Testperson",
    });
    await waitFor(() => expect((sample as HTMLButtonElement).disabled).toBe(false));
    const section = screen.getByRole("region", { name: "Letters for Lee Testperson" });
    const shownSubject = within(section).getAllByRole("definition")[0].textContent as string;
    await user.click(sample);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const m = sentMessage();
    expect(m.subject).toBe(`[Test] ${shownSubject.replace(/\s*\[ref [^\]]*\]\s*/g, " ").trim()}`);
    expect(m).not.toHaveProperty("trackingRef");
    expect(m.to).toEqual(["pat@example.test"]);
    expect(await t.repos.privacyLetters.list()).toEqual([]);
  });

  it("a due follow-up reminder card can be test-sent; the follow-up rows stay as they were", async () => {
    await setup(2, ["Sam Testperson"]);
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => new Date("2026-03-10T15:00:00Z"),
    );
    await t.repos.privacySettings.save({ ...(await t.repos.privacySettings.get()), daily_cap: 5 });
    const rowsBefore = await t.repos.privacyLetters.list();
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const [btn] = await screen.findAllByRole("button", {
      name: /^Send to me: follow-up from Sam Testperson to /,
    });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    await user.click(btn);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const m = sentMessage();
    expect(m.subject.startsWith("[Test] ")).toBe(true);
    expect(m.subject).not.toContain("[ref");
    expect(m).not.toHaveProperty("trackingRef");
    expect(m.to).toEqual(["pat@example.test"]);
    expect(await t.repos.privacyLetters.list()).toEqual(rowsBefore);
    expect((await enabled("Send follow-ups")).disabled).toBe(false);
  });

  it("N8: a test send that fails with sign_in_expired offers Connect again, which signs in and clears the error", async () => {
    await setup(2, ["Sam Testperson"]);
    h.send.mockRejectedValueOnce({ code: "sign_in_expired", message: "x" });
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const [btn] = await screen.findAllByRole("button", { name: /^Send to me: Sam Testperson to / });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    await user.click(btn);
    const again = await screen.findByRole("button", { name: "Connect again" });
    await user.click(again);
    await waitFor(() => expect(h.connect).toHaveBeenCalledTimes(1));
    expect(h.connect.mock.calls[0][0]).toMatchObject({ readMail: true });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Connect again" })).toBeNull());
  });

  it("N9: a Not sent follow-up (reminder) row can be test-sent with the reminder text", async () => {
    await setup(2, ["Sam Testperson"]);
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => new Date("2026-03-10T15:00:00Z"),
    );
    await t.repos.privacySettings.save({ ...(await t.repos.privacySettings.get()), daily_cap: 5 });
    const direct = (await t.repos.privacyLetters.list())[0];
    await t.repos.privacyLetters.record({
      member_id: direct.member_id,
      broker_id: direct.broker_id,
      recipient: direct.recipient,
      subject: `Re: ${direct.subject}`,
      legal_basis: direct.legal_basis,
      law_state: direct.law_state,
      state: "failed",
      error_code: "offline",
      kind: "reminder",
    });
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const notSent = (await screen.findByText("Not sent")).closest("section") ?? document.body;
    const button = await within(notSent).findByRole("button", {
      name: /^Send to me: follow-up from Sam Testperson to /,
    });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    await user.click(button);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const m = sentMessage();
    expect(m.subject.startsWith("[Test] ")).toBe(true);
    expect(m.subject).toContain("Re:");
    expect(m.to).toEqual(["pat@example.test"]);
  });

  it("a failed test send shows the error and keeps the queue", async () => {
    await setup(2, ["Sam Testperson"]);
    h.send.mockRejectedValueOnce({ code: "offline", message: "x" });
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const [btn] = await screen.findAllByRole("button", { name: /^Send to me: Sam Testperson to / });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    await user.click(btn);
    expect(await screen.findByText(/Test not sent: Could not reach Microsoft/)).toBeTruthy();
    expect(await t.repos.privacyLetters.list()).toEqual([]);
  });

  it("without a connected Outlook account the control is unavailable and nothing can be sent", async () => {
    h.connected = false;
    await setup(2, ["Sam Testperson"]);
    const user = userEvent.setup();
    render(<LettersPage {...props()} />);
    const [btn] = await screen.findAllByRole("button", { name: /^Send to me: Sam Testperson to / });
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(addressOf(btn).disabled).toBe(true);
    expect(
      screen.getAllByText("Connect an Outlook account above to send a test.").length,
    ).toBeGreaterThan(0);
    await user.click(btn);
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("Letter template editor preview Send to me", () => {
  const outlook = {
    clientId: "0a1b2c3d-4e5f-6789-abcd-ef0123456789",
    connection: {
      connectionId: "cmodule0123456789",
      address: "pat@example.test",
      name: null,
      sendAs: null,
    },
  };

  it("sends the previewed subject and body as shown, without ref or tracking ref, and records nothing", async () => {
    await setup(50, ["Mira Quillfeather"]);
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_subject_template: "Please remove {first_name}",
      letter_body_template: "{request}\n\nSigned {signer}",
    });
    const user = userEvent.setup();
    render(<LetterTemplateEditor repos={t.repos} outlook={outlook} />);
    const body = await screen.findByTestId("letter-preview-body");
    const btn = await enabled(/^Send to me: letter preview/);
    expect(addressOf(btn).value).toBe("pat@example.test");
    const shownBody = body.textContent as string;
    await user.click(btn);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const m = sentMessage();
    expect(m.subject).toBe("[Test] Please remove Mira");
    expect(m.subject).not.toContain("[ref");
    expect(m.body).toBe(shownBody);
    expect(m).not.toHaveProperty("trackingRef");
    expect(m.to).toEqual(["pat@example.test"]);
    expect(await t.repos.privacyLetters.list()).toEqual([]);
  });

  it("sends unsaved edits and goes to a typed address", async () => {
    await setup(50, ["Mira Quillfeather"]);
    const user = userEvent.setup();
    render(<LetterTemplateEditor repos={t.repos} outlook={outlook} />);
    const subject = await screen.findByLabelText("Letter subject template");
    await user.click(subject);
    await user.paste("Unsaved {first_name} note");
    await waitFor(() =>
      expect(screen.getByTestId("letter-preview-subject").textContent).toContain(
        "Unsaved Mira note",
      ),
    );
    const btn = await enabled(/^Send to me: letter preview/);
    await user.clear(addressOf(btn));
    await user.type(addressOf(btn), "typed@example.test");
    await user.click(btn);
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(sentMessage().subject).toBe("[Test] Unsaved Mira note");
    expect(sentMessage().to).toEqual(["typed@example.test"]);
    expect((await t.repos.privacySettings.get()).letter_subject_template).toBeNull();
  });

  it("without a connection the control is unavailable", async () => {
    await setup(50, ["Mira Quillfeather"]);
    const user = userEvent.setup();
    render(<LetterTemplateEditor repos={t.repos} />);
    await screen.findByTestId("letter-preview-body");
    const btn = (await screen.findByRole("button", {
      name: /^Send to me: letter preview/,
    })) as HTMLButtonElement;
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.getAllByText(/Connect an Outlook account on the Letters page/).length,
    ).toBeGreaterThan(0);
    await user.click(btn);
    expect(h.send).not.toHaveBeenCalled();
  });
});
