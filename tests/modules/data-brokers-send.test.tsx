// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  send: vi.fn<
    (clientId: string, connectionId: string, message: { to: string[] }) => Promise<void>
  >(),
  connected: true,
}));

vi.mock("../../src/outlook", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/outlook")>();
  return {
    ...real,
    outlookSend: h.send,
    loadOutlookSettings: async () => ({
      clientId: "0a1b2c3d-4e5f-6789-abcd-ef0123456789",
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
vi.mock("../../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/sample/fin-app.db" }),
}));

import {
  BROKER_CATALOG,
  dueFollowups,
  nextLetters,
  sendFollowups,
  sendNextLetters,
} from "../../src/core";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people and .test addresses only (CLAUDE.md rule 6).

let t: TestDb;
beforeEach(async () => {
  t = openTestDb();
  h.connected = true;
  h.send.mockReset();
  h.send.mockResolvedValue(undefined);
  await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: 2 });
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

describe("Letters page sending", () => {
  it("confirms with the recipients, sends only after confirm, and records the letters", async () => {
    const user = userEvent.setup();
    const { letters } = await nextLetters(t.repos, new Date());
    render(<LettersPage {...props()} />);
    const send = await screen.findByRole("button", { name: "Send" });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    await user.click(send);
    const dialog = await screen.findByRole("dialog");
    for (const l of letters) expect(within(dialog).getByText(l.recipient)).toBeTruthy();
    expect(h.send).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(h.send).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Send letters" }),
    );
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(letters.length));
    expect(h.send.mock.calls.map((c) => c[2].to[0])).toEqual(letters.map((l) => l.recipient));
    expect(h.send.mock.calls[0][1]).toBe("cmodule0123456789");
    expect(await screen.findByText(/Sent 2 letters/)).toBeTruthy();
    expect(await screen.findByText("Sent")).toBeTruthy();
    expect((await t.repos.privacyLetters.list()).every((r) => r.state === "sent")).toBe(true);
  });

  it("warns that a send_unknown letter may already have been sent before sending it again", async () => {
    const user = userEvent.setup();
    const broker = BROKER_CATALOG.find((b) => b.privacy_email && !b.default_off);
    if (broker === undefined) throw new Error("no mailbox broker in catalog");
    const member = (await t.repos.privacyMembers.list())[0];
    await t.repos.privacyLetters.record({
      member_id: member.id,
      broker_id: broker.id,
      recipient: broker.privacy_email as string,
      subject: "Request",
      legal_basis: "voluntary",
      law_state: null,
      state: "failed",
      error_code: "send_unknown",
    });
    render(<LettersPage {...props()} />);
    const again = await screen.findByRole("button", { name: /^Send again/ });
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false));
    await user.click(again);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/may already have been sent/)).toBeTruthy();
    expect(h.send).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(h.send.mock.calls[0][2].to).toEqual([broker.privacy_email]);
    await waitFor(async () =>
      expect(
        (await t.repos.privacyLetters.list()).find((r) => r.broker_id === broker.id)?.state,
      ).toBe("sent"),
    );
  });

  it("labels rows Letter or Follow-up and sends a failed follow-up again as a follow-up", async () => {
    const user = userEvent.setup();
    const past = () => new Date("2026-03-10T15:00:00Z");
    await sendNextLetters(t.repos, async () => undefined, past);
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, daily_cap: 5 });
    let n = 0;
    await sendFollowups(
      t.repos,
      async () => {
        n += 1;
        if (n === 1) throw new Error("rejected");
      },
      () => new Date(),
    );
    const failed = (await t.repos.privacyLetters.list()).find(
      (r) => r.kind === "reminder" && r.state === "failed",
    );
    expect(failed).toBeDefined();
    render(<LettersPage {...props()} />);
    const again = await screen.findByRole("button", { name: /^Send again/ });
    expect(screen.getAllByText("Follow-up").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Letter").length).toBeGreaterThan(0);
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false));
    await user.click(again);
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Send again" }),
    );
    await waitFor(async () =>
      expect((await t.repos.privacyLetters.list()).find((r) => r.id === failed?.id)?.state).toBe(
        "sent",
      ),
    );
    const row = (await t.repos.privacyLetters.list()).find((r) => r.id === failed?.id);
    expect(row?.kind).toBe("reminder");
  });

  it("confirms follow-ups with their recipients and sends only after confirm", async () => {
    const user = userEvent.setup();
    await sendNextLetters(
      t.repos,
      async () => undefined,
      () => new Date("2026-03-10T15:00:00Z"),
    );
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, daily_cap: 5 });
    const due = await dueFollowups(t.repos, new Date());
    expect(due.length).toBeGreaterThan(0);
    render(<LettersPage {...props()} />);
    const button = await screen.findByRole("button", { name: "Send follow-ups" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    for (const d of due) expect(dialog.textContent).toContain(d.reminder.recipient);
    expect(h.send).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Send follow-ups" }));
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(due.length));
    expect(h.send.mock.calls.map((c) => c[2].to[0])).toEqual(due.map((d) => d.reminder.recipient));
  });

  it("does not offer Send without a connected account", async () => {
    h.connected = false;
    render(<LettersPage {...props()} />);
    expect(await screen.findByText(/Connect Outlook/)).toBeTruthy();
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
  });
});
