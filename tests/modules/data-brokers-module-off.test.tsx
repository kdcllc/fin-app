// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Invented data only. Only the IPC boundary and the app-settings store are faked.
const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("../../src/settings", () => ({
  loadSettings: () => Promise.resolve({ bookPath: null, backups: { retention: 3 } }),
}));

import { useActiveModules } from "../../src/modules/use-active-modules";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { DataBrokersSettingsCard } from "../../src/modules/data-brokers/SettingsCard";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
const order: string[] = [];

beforeEach(() => {
  t = openTestDb();
  order.length = 0;
  h.invoke.mockReset();
  h.invoke.mockImplementation((cmd) => {
    order.push(cmd);
    if (cmd === "data_brokers_tavily_key_status") return Promise.resolve({ stored: true });
    if (cmd === "backup_now") {
      return Promise.resolve({ fileName: "b.db", path: "/b", createdAt: "x", sizeBytes: 1 });
    }
    return Promise.resolve(undefined);
  });
});
afterEach(() => {
  cleanup();
  t.close();
});

async function addMember() {
  await t.repos.privacyMembers.create({
    full_name: "Sam Testperson",
    consent: "self",
    addresses: [],
    phones: [],
    emails: [],
    relatives: [],
    other_names: [],
    birth_year: null,
  });
}

describe("Data brokers off switch", () => {
  it("hides the module while off and restores it when on, calling the re-check", async () => {
    await addMember();
    const onModuleChanged = vi.fn();
    const user = userEvent.setup();
    const active = renderHook(() => useActiveModules(t.repos, [dataBrokersModule]));
    await waitFor(() => expect(active.result.current.activeIds.has("data-brokers")).toBe(true));

    render(<DataBrokersSettingsCard repos={t.repos} onModuleChanged={onModuleChanged} />);
    await user.click(await screen.findByRole("button", { name: "Turn off Data brokers" }));
    await screen.findByRole("button", { name: "Turn on Data brokers" });
    expect(onModuleChanged).toHaveBeenCalledTimes(1);
    expect(await t.repos.privacyMembers.list()).toHaveLength(1);

    active.result.current.refresh();
    await waitFor(() => expect(active.result.current.activeIds.has("data-brokers")).toBe(false));

    await user.click(screen.getByRole("button", { name: "Turn on Data brokers" }));
    expect(onModuleChanged).toHaveBeenCalledTimes(2);
    active.result.current.refresh();
    await waitFor(() => expect(active.result.current.activeIds.has("data-brokers")).toBe(true));
  });
});

describe("Delete all Data brokers data", () => {
  it("needs DELETE typed, backs up first, deletes, clears the key and turns the module off", async () => {
    await addMember();
    const onModuleChanged = vi.fn();
    const user = userEvent.setup();
    render(<DataBrokersSettingsCard repos={t.repos} onModuleChanged={onModuleChanged} />);
    await user.click(await screen.findByRole("button", { name: /Delete all Data brokers data/ }));

    const confirm = screen.getByRole("button", { name: "Delete everything" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "delete");
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.clear(screen.getByLabelText("Type DELETE to confirm"));
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    await user.click(confirm);

    await waitFor(() => expect(onModuleChanged).toHaveBeenCalled());
    expect(await t.repos.privacyMembers.list(true)).toHaveLength(0);
    expect(order.indexOf("backup_now")).toBeGreaterThanOrEqual(0);
    expect(order).toContain("data_brokers_tavily_clear_key");
    expect(h.invoke.mock.calls.find(([c]) => c === "backup_now")?.[1]).toEqual({ retention: 3 });

    const active = renderHook(() => useActiveModules(t.repos, [dataBrokersModule]));
    await waitFor(() => expect(active.result.current.activeIds.size).toBe(0));
  });

  it("deletes nothing when the backup fails", async () => {
    await addMember();
    h.invoke.mockImplementation((cmd) =>
      cmd === "backup_now"
        ? Promise.reject(new Error("disk full"))
        : Promise.resolve({ stored: false }),
    );
    const user = userEvent.setup();
    render(<DataBrokersSettingsCard repos={t.repos} />);
    await user.click(await screen.findByRole("button", { name: /Delete all Data brokers data/ }));
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
    await user.click(screen.getByRole("button", { name: "Delete everything" }));
    await screen.findByText(/disk full/);
    expect(await t.repos.privacyMembers.list()).toHaveLength(1);
  });
});
