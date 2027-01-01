// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BROKER_CATALOG, activeCatalog, unregisteredIds } from "../../src/core";
import { fetchCatalog } from "../../src/modules/data-brokers/ipc";
import { BrokersPage } from "../../src/modules/data-brokers/BrokersPage";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented values only: .test domains (CLAUDE.md rule 6). The upstream body is built from the
// shipped catalog's own rows so the plan sees the real list as "unchanged" except three edits.

vi.mock("../../src/modules/data-brokers/ipc", () => ({
  tavilyKeyStatus: async () => ({ stored: false }),
  tavilySetKey: vi.fn(),
  tavilyClearKey: vi.fn(),
  tavilySearch: vi.fn(),
  readExport: vi.fn(),
  fetchCatalog: vi.fn(),
}));

const registered = BROKER_CATALOG.filter((b) => b.kind === "registered_broker");
const REMOVED = registered[0];
const CHANGED = registered[1];
const TOTAL = BROKER_CATALOG.length;

function upstreamBody(): string {
  const brokers: Record<string, unknown> = {};
  for (const b of registered) {
    if (b.id === REMOVED.id) continue;
    brokers[b.id] = {
      name: b.name,
      website: b.domain,
      email: b.id === CHANGED.id ? `new-contact@${b.domain}` : b.privacy_email,
      rights_url: b.opt_out_url,
      source: "california registry",
    };
  }
  brokers["newbroker-test"] = {
    name: "Newbroker Data Test",
    website: "newbroker.test",
    email: "privacy@newbroker.test",
    source: "texas registry",
  };
  brokers["platform-one"] = { name: "Platform One", website: "platform.test", source: "platforms" };
  return JSON.stringify({
    sources: {
      ca: { last_modified: "2026-01-01" },
      or: { last_modified: "2026-01-02" },
      tx: { captured: "2026-01-03" },
    },
    brokers,
  });
}

let t: TestDb;
const fetchMock = vi.mocked(fetchCatalog);
const pageProps = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

beforeEach(() => {
  t = openTestDb();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(upstreamBody());
});
afterEach(() => {
  cleanup();
  t.close();
});

async function openReview(user: ReturnType<typeof userEvent.setup>) {
  render(<BrokersPage {...pageProps()} />);
  await user.click(await screen.findByRole("button", { name: "Refresh catalog" }));
  return await screen.findByRole("dialog");
}

describe("Brokers page catalog refresh", () => {
  it("shows the review with counts and defaults, as plain text", async () => {
    const user = userEvent.setup();
    const dialog = await openReview(user);
    expect(within(dialog).getByRole("heading", { name: "Added (1)" })).toBeTruthy();
    expect(within(dialog).getByRole("heading", { name: "No longer registered (1)" })).toBeTruthy();
    expect(within(dialog).getByRole("heading", { name: "Contact changed (1)" })).toBeTruthy();
    const box = (name: string) =>
      within(dialog).getByRole("checkbox", { name }) as HTMLInputElement;
    expect(box("Newbroker Data Test").checked).toBe(true);
    expect(box(REMOVED.name).checked).toBe(true);
    expect(box(CHANGED.name).checked).toBe(false);
    expect(within(dialog).getByRole("button", { name: "Apply 2 changes" })).toBeTruthy();
    expect(within(dialog).getByText(/new-contact@/)).toBeTruthy();
    // Upstream text is never a link.
    expect(dialog.querySelectorAll("a").length).toBe(0);
    // Non-registry rows are counted, not imported.
    await user.click(within(dialog).getByText(/^Not imported/));
    expect(within(dialog).getByText("platforms: 1")).toBeTruthy();
  });

  it("applies the ticked changes, keeps an unticked removal, and updates the page", async () => {
    const user = userEvent.setup();
    const dialog = await openReview(user);
    await user.click(within(dialog).getByRole("checkbox", { name: REMOVED.name }));
    await user.click(within(dialog).getByRole("button", { name: "Apply 1 change" }));
    expect(
      await screen.findByText(
        "Catalog updated: 1 added, 0 registered again, 0 no longer registered, 0 changed.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText(new RegExp(`of ${TOTAL + 1} brokers are on`))).toBeTruthy();
    expect(screen.getByText(/^Catalog updated [A-Z][a-z]+day, /)).toBeTruthy();
    expect(activeCatalog().some((b) => b.id === "newbroker-test")).toBe(true);
    expect(unregisteredIds().has(REMOVED.id)).toBe(false);
    expect((await t.repos.privacyCatalog.lastRefresh())?.added).toBe(1);
  });

  it("marks a removed broker as no longer registered", async () => {
    const user = userEvent.setup();
    const dialog = await openReview(user);
    await user.click(within(dialog).getByRole("button", { name: "Apply 2 changes" }));
    await screen.findByText(/Catalog updated: 1 added, 0 registered again, 1 no longer/);
    expect(unregisteredIds().has(REMOVED.id)).toBe(true);
    expect(screen.getAllByText("No longer registered").length).toBeGreaterThan(0);
  });

  it("writes nothing on Cancel", async () => {
    const user = userEvent.setup();
    const dialog = await openReview(user);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
    expect(await t.repos.privacyCatalog.lastRefresh()).toBeNull();
    expect(screen.getByText("Catalog from the app (never refreshed)")).toBeTruthy();
  });

  it.each([
    [{ code: "offline", message: "Could not reach Tavily" }, /Could not reach the broker list/],
    [{ code: "too_large", message: "Tavily sent too much" }, /larger than fin-app can read/],
    [{ code: "rejected", message: "Tavily said no" }, /did not send the list/],
  ])("shows plain text for a fetch error and writes nothing", async (err, text) => {
    fetchMock.mockRejectedValue(err);
    const user = userEvent.setup();
    render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Refresh catalog" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(text);
    expect(alert.textContent).not.toMatch(/Tavily/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
  });

  it("shows plain text for an unusable upstream list", async () => {
    fetchMock.mockResolvedValue(JSON.stringify({ brokers: {}, sources: { ca: {}, or: {} } }));
    const user = userEvent.setup();
    render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Refresh catalog" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/missing one of the three/);
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
  });

  it("says the catalog is up to date when nothing changes", async () => {
    const user = userEvent.setup();
    const body = JSON.parse(upstreamBody()) as { brokers: Record<string, unknown> };
    for (const b of registered) {
      body.brokers[b.id] = {
        name: b.name,
        website: b.domain,
        email: b.privacy_email,
        rights_url: b.opt_out_url,
        source: "california registry",
      };
    }
    delete body.brokers["newbroker-test"];
    fetchMock.mockResolvedValue(JSON.stringify(body));
    const dialog = await openReview(user);
    expect(within(dialog).getByText("The catalog is up to date.")).toBeTruthy();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Close" })).toBeTruthy());
  });

  it.each([
    ["shape", JSON.stringify([1, 2, 3]), /not in the format fin-app expects/],
    [
      "too_small",
      JSON.stringify({
        sources: { ca: {}, or: {}, tx: {} },
        brokers: {
          "only-one-test": { name: "Only One", website: "only.test", source: "texas registry" },
        },
      }),
      /far fewer registered brokers/,
    ],
  ])("shows plain text for a %s upstream list and writes nothing", async (_code, body, text) => {
    fetchMock.mockResolvedValue(body);
    const user = userEvent.setup();
    render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Refresh catalog" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(text);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await t.repos.privacyCatalog.list()).toEqual([]);
  });

  it("says a check is already running when the fetch is busy", async () => {
    fetchMock.mockRejectedValue({ code: "busy", message: "Tavily is busy" });
    const user = userEvent.setup();
    render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Refresh catalog" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/already running/);
    expect(alert.textContent).not.toMatch(/Tavily/);
  });

  it("a saved list that cannot be read says so on the page too (CR-8), and fetches nothing", async () => {
    const user = userEvent.setup();
    render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Refresh catalog" }));
    // A first refresh loads fine; now the stored overlay is tampered with.
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    fetchMock.mockClear();
    vi.spyOn(t.repos.privacyCatalog, "list").mockRejectedValue(new Error("tampered overlay"));
    await user.click(screen.getByRole("button", { name: "Refresh catalog" }));
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBe(2));
    for (const alert of screen.getAllByRole("alert")) {
      expect(alert.textContent).toMatch(/saved broker list could not be read/);
      expect(alert.textContent).not.toMatch(/tampered/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the review open and shows the error when Apply fails", async () => {
    const user = userEvent.setup();
    const dialog = await openReview(user);
    vi.spyOn(t.repos.privacyCatalog, "applyRefresh").mockRejectedValue(new Error("disk full"));
    await user.click(within(dialog).getByRole("button", { name: "Apply 2 changes" }));
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBeGreaterThan(0));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(await t.repos.privacyCatalog.lastRefresh()).toBeNull();
  });

  it("Escape does not close the review while Apply is running (CR-13)", async () => {
    const user = userEvent.setup();
    const dialog = await openReview(user);
    let release: () => void = () => {};
    let started = false;
    const real = t.repos.privacyCatalog.applyRefresh.bind(t.repos.privacyCatalog);
    vi.spyOn(t.repos.privacyCatalog, "applyRefresh").mockImplementation(async (...args) => {
      started = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return real(...args);
    });
    await user.click(within(dialog).getByRole("button", { name: "Apply 2 changes" }));
    await waitFor(() => expect(started).toBe(true));
    // Escape (the dialog's keydown) and the native cancel event both try to close it.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    release();
    await screen.findByText(/Catalog updated: 1 added/);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
