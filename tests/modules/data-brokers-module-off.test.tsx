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

import { setModuleInstalled } from "../../src/core";
import { useInstalledModules } from "../../src/modules/use-installed-modules";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { DataBrokersSettingsPage } from "../../src/modules/data-brokers/DataBrokersSettingsPage";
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

describe("Data brokers install state", () => {
  it("has no on/off toggle on its settings card; Remove (stored false) hides the module and keeps its data", async () => {
    await addMember();
    render(
      <DataBrokersSettingsPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={vi.fn()}
      />,
    );
    await screen.findByRole("button", { name: /Delete all Data brokers data/ });
    expect(screen.queryByRole("button", { name: /Turn (on|off) Data brokers/ })).toBeNull();

    const active = renderHook(() => useInstalledModules(t.repos, [dataBrokersModule]));
    await waitFor(() => expect(active.result.current.installedIds.has("data-brokers")).toBe(true));

    await setModuleInstalled(t.repos.bookSettings, "data-brokers", false);
    active.result.current.refresh();
    await waitFor(() => expect(active.result.current.installedIds.has("data-brokers")).toBe(false));
    expect(await t.repos.privacyMembers.list()).toHaveLength(1);

    await setModuleInstalled(t.repos.bookSettings, "data-brokers", true);
    active.result.current.refresh();
    await waitFor(() => expect(active.result.current.installedIds.has("data-brokers")).toBe(true));
  });
});

describe("Delete all Data brokers data", () => {
  it("needs DELETE typed, backs up first, deletes, clears the key and keeps the install choice", async () => {
    await addMember();
    await setModuleInstalled(t.repos.bookSettings, "data-brokers", true);
    const onModuleChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <DataBrokersSettingsPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={onModuleChanged}
      />,
    );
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

    const active = renderHook(() => useInstalledModules(t.repos, [dataBrokersModule]));
    // The module stays as the user set it (installed), even with its data gone.
    await waitFor(() => expect(active.result.current.installedIds.has("data-brokers")).toBe(true));
  });

  it("deletes nothing when the backup fails", async () => {
    await addMember();
    h.invoke.mockImplementation((cmd) =>
      cmd === "backup_now"
        ? Promise.reject(new Error("disk full"))
        : Promise.resolve({ stored: false }),
    );
    const user = userEvent.setup();
    render(
      <DataBrokersSettingsPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={vi.fn()}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /Delete all Data brokers data/ }));
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
    await user.click(screen.getByRole("button", { name: "Delete everything" }));
    await screen.findByText(/Something went wrong\. Try again\./);
    expect(screen.queryByText(/disk full/)).toBeNull();
    expect(await t.repos.privacyMembers.list()).toHaveLength(1);
  });
});
