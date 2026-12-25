// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  keyStored: false,
  keyStatus: vi.fn(),
  setKey: vi.fn(),
  clearKey: vi.fn(),
  search: vi.fn(),
  openUrl: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));
vi.mock("../../src/modules/data-brokers/ipc", () => ({
  tavilyKeyStatus: h.keyStatus,
  tavilySetKey: h.setKey,
  tavilyClearKey: h.clearKey,
  tavilySearch: h.search,
  readExport: vi.fn(),
}));

import { SightingsPage } from "../../src/modules/data-brokers/SightingsPage";
import { DataBrokersSettingsPage } from "../../src/modules/data-brokers/DataBrokersSettingsPage";
import { searchErrorText } from "../../src/modules/data-brokers/labels";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people, .test domains and fake keys only (CLAUDE.md rule 6).

const KEY = "tvly-invented-key-0000";
let t: TestDb;

beforeEach(async () => {
  t = openTestDb();
  h.keyStored = false;
  h.keyStatus.mockReset();
  h.keyStatus.mockImplementation(async () => ({ stored: h.keyStored }));
  h.setKey.mockReset();
  h.setKey.mockImplementation(async () => {
    h.keyStored = true;
  });
  h.clearKey.mockReset();
  h.clearKey.mockImplementation(async () => {
    h.keyStored = false;
  });
  h.search.mockReset();
  h.search.mockResolvedValue({ results: [], dropped: 0, truncated: false });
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

async function addAdult() {
  return t.repos.privacyMembers.create({
    full_name: "Sam Testperson",
    consent: "self",
    addresses: [{ street: null, city: "Springfield", state: "OR", postal_code: null }],
  });
}

async function turnOn() {
  h.keyStored = true;
  await t.repos.privacySettings.setSightings(true, "2026-12-01T00:00:00Z");
}

describe("Settings: Sightings section", () => {
  it("clears the key field after saving and never renders the key", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <DataBrokersSettingsPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={vi.fn()}
      />,
    );
    const field = (await screen.findByLabelText("Tavily API key")) as HTMLInputElement;
    expect(field.type).toBe("password");
    await user.type(field, KEY);
    await user.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByText("A key is stored.")).toBeTruthy();
    expect(h.setKey).toHaveBeenCalledWith(KEY);
    expect(field.value).toBe("");
    expect(container.innerHTML).not.toContain(KEY);
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(screen.getByRole("button", { name: "Remove key" })).toBeTruthy();
  });

  it("keeps the switch disabled without a key and turns on only after the notice is confirmed", async () => {
    const user = userEvent.setup();
    render(
      <DataBrokersSettingsPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={vi.fn()}
      />,
    );
    const on = (await screen.findByRole("button", {
      name: "Turn on sightings",
    })) as HTMLButtonElement;
    await waitFor(() => expect(h.keyStatus).toHaveBeenCalled());
    expect(on.disabled).toBe(true);

    h.keyStored = true;
    await user.type(screen.getByLabelText("Tavily API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(on.disabled).toBe(false));
    await user.click(on);

    const dialog = await screen.findByRole("dialog");
    const text = within(dialog).getByText(/Tavily, an outside search service/).textContent ?? "";
    expect(text).toMatch(
      /names \(the full name and any other names\), city and state of consenting adults/,
    );
    expect(text).toMatch(/Nothing is sent for children or for people marked Skipped/);
    expect(text).toMatch(/only when you press Search now/);
    expect((await t.repos.privacySettings.sightings()).enabled).toBe(false);

    await user.click(screen.getByRole("button", { name: "Turn on" }));
    await screen.findByRole("button", { name: "Turn off sightings" });
    const sw = await t.repos.privacySettings.sightings();
    expect(sw.enabled).toBe(true);
    expect(sw.notice_at).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "Turn off sightings" }));
    await screen.findByRole("button", { name: "Turn on sightings" });
    expect((await t.repos.privacySettings.sightings()).enabled).toBe(false);
  });
});

describe("Sightings page", () => {
  it("shows a notice with a settings link when off, lists stored sightings and never searches", async () => {
    const m = await addAdult();
    await t.repos.privacySightings.upsertSeen(
      {
        member_id: m.id,
        broker_id: "spokeo",
        url: "https://spokeo.test/p/1",
        label: "likely",
        status: "seen",
      },
      "2026-12-02T00:00:00Z",
    );
    const p = props();
    const user = userEvent.setup();
    render(<SightingsPage {...p} />);
    expect(await screen.findByText(/Sightings are off/)).toBeTruthy();
    expect(screen.getByText(/spokeo\.test/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Search now" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(screen.getByRole("button", { name: "Open Privacy settings" }));
    expect(p.onOpenPage).toHaveBeenCalledWith("data-brokers-settings", {
      section: "data-brokers-settings-sightings",
    });
    expect(h.search).not.toHaveBeenCalled();
  });

  it("runs one pass on Search now and shows the summary", async () => {
    await addAdult();
    await turnOn();
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    expect(h.search).not.toHaveBeenCalled();
    const button = (await screen.findByRole("button", { name: "Search now" })) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(h.search).not.toHaveBeenCalled();
    await user.click(button);
    expect(await screen.findByText(/1 searched, 0 new, 0 gone, 0 back/)).toBeTruthy();
    const calls = h.search.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(await screen.findByText(/Last searched/)).toBeTruthy();
    expect(h.search.mock.calls.length).toBe(calls);
    // Every search sent is listed with its exact text.
    expect(screen.getByText(`Searches sent to Tavily (${calls})`)).toBeTruthy();
    const sent = screen.getByRole("table", { name: "Searches sent" });
    const texts = within(sent)
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.querySelector("code")?.textContent);
    expect(texts).toEqual(h.search.mock.calls.map((c) => c[0]));
    expect(within(sent).getAllByText("Whole web")).toHaveLength(3);
    expect(within(sent).getAllByText(/people-search sites/)).toHaveLength(1);
    for (const header of ["Returned", "On broker sites", "Kept"]) {
      expect(within(sent).getByRole("columnheader", { name: header })).toBeTruthy();
    }
  });

  it("disables the button while a pass runs", async () => {
    await addAdult();
    await turnOn();
    let release: (v: unknown) => void = () => undefined;
    h.search.mockReturnValue(new Promise((r) => (release = r)));
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    const button = (await screen.findByRole("button", { name: "Search now" })) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    const busy = (await screen.findByRole("button", { name: "Searching..." })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    release({ results: [], dropped: 0, truncated: false });
    await screen.findByRole("button", { name: "Search now" });
  });

  it("shows a sentence for a search error, never the code", async () => {
    await addAdult();
    await turnOn();
    h.search.mockRejectedValue({ code: "quota", message: "x" });
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    const button = (await screen.findByRole("button", { name: "Search now" })) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    expect((await screen.findAllByText(/no searches left/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/quota/)).toBeNull();
  });

  it("maps every error code to a sentence", () => {
    for (const code of [
      "no_key",
      "invalid_key",
      "quota",
      "busy",
      "offline",
      "already_searching",
      "sightings_off",
      "no_address",
      "store_failed",
      "rejected",
      "too_large",
      "invalid_request",
    ]) {
      const text = searchErrorText(code);
      expect(text).not.toBe("Something went wrong. Try again.");
      expect(text).not.toMatch(/[a-z]+_[a-z]+/);
    }
    expect(searchErrorText(new Error("sightings_off"))).toMatch(/off/);
    expect(searchErrorText({ code: "offline" })).toMatch(/internet/);
  });

  it("Not this person moves a listing to the marked list; Undo and Restore put it back", async () => {
    const m = await addAdult();
    await turnOn();
    await t.repos.privacySightings.upsertSeen(
      {
        member_id: m.id,
        broker_id: "spokeo",
        url: "https://spokeo.test/p/7",
        label: "possible",
        status: "seen",
      },
      "2026-12-02T00:00:00Z",
    );
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    const notMe = /^Not this person: remove the listing on spokeo\.test/;
    await user.click(await screen.findByRole("button", { name: notMe }));
    expect(await screen.findByText(/as not this person\. Later searches skip it\./)).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Open listing on spokeo.test" })).toBeNull(),
    );
    expect(screen.getByText("Marked not this person (1)")).toBeTruthy();
    expect(
      (await t.repos.privacySightings.dismissedUrls(m.id)).has("https://spokeo.test/p/7"),
    ).toBe(true);

    // Undo in the notice puts it back at once.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: "Open listing on spokeo.test" })).toBeTruthy();
    expect(screen.queryByText(/Marked not this person \(/)).toBeNull();

    // Restore from the marked list works later too.
    await user.click(screen.getByRole("button", { name: notMe }));
    await screen.findByText("Marked not this person (1)");
    await user.click(screen.getByText("Marked not this person (1)"));
    await user.click(screen.getByRole("button", { name: /^Restore the listing on spokeo\.test/ }));
    expect(await screen.findByRole("button", { name: "Open listing on spokeo.test" })).toBeTruthy();
    expect((await t.repos.privacySightings.dismissedUrls(m.id)).size).toBe(0);
  });

  it("renders status, label and host as text and opens a link only after confirming", async () => {
    const m = await addAdult();
    await turnOn();
    await t.repos.privacySightings.upsertSeen(
      {
        member_id: m.id,
        broker_id: "spokeo",
        url: "https://spokeo.test/p/<b>1",
        label: "confirmed",
        status: "back",
      },
      "2026-12-02T00:00:00Z",
    );
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    expect(await screen.findByText(/Back/)).toBeTruthy();
    expect(screen.getByText(/Confirmed/)).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open listing on spokeo.test" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/opens spokeo\.test in your browser/)).toBeTruthy();
    expect(h.openUrl).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Open link" }));
    expect(h.openUrl).toHaveBeenCalledWith("https://spokeo.test/p/<b>1");
  });

  it("cancelling the confirmation opens nothing", async () => {
    const m = await addAdult();
    await t.repos.privacySightings.upsertSeen(
      {
        member_id: m.id,
        broker_id: "spokeo",
        url: "https://spokeo.test/p/2",
        label: "possible",
        status: "seen",
      },
      "2026-12-02T00:00:00Z",
    );
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    await user.click(await screen.findByRole("button", { name: /Open listing/ }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(h.openUrl).not.toHaveBeenCalled();
  });

  it("lists skipped people with the reason and never searches them", async () => {
    await t.repos.privacyMembers.create({ full_name: "Kit Testchild", consent: "none" });
    await t.repos.privacyMembers.create({ full_name: "Lou Testskip", consent: "none" });
    await turnOn();
    const user = userEvent.setup();
    render(<SightingsPage {...props()} />);
    expect((await screen.findAllByText(/skipped, no consent/)).length).toBe(2);
    const button = screen.getByRole("button", { name: "Search now" }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    await screen.findByText(/0 searched/);
    expect(h.search).not.toHaveBeenCalled();
  });
});
