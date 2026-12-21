// Settings stored in the book: the core repository against a real migrated in-memory book, and
// the merge/import/save rules of `src/book-settings.ts`. All values are invented.
import { afterEach, describe, expect, it, vi } from "vitest";

// Never touch a real settings file: `src/settings.ts` builds a store at import time.
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
      save: async () => {},
    };
  }),
}));

import {
  BookReadOnlyError,
  hasBookKeys,
  loadBookSettings,
  mergeBookSettings,
  saveBookSettings,
  splitSettingsPatch,
} from "../src/book-settings";
import { DEFAULT_BACKUPS, type AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
afterEach(() => t?.close());

const COMPUTER_A = {
  defaultYear: 2031,
  backups: { enabled: true, retention: 9, intervalDays: 3, lastBackupAt: null },
  ui: { theme: "dark" as const, density: "compact" as const },
};
const COMPUTER_B = {
  defaultYear: 2040,
  backups: { enabled: false, retention: 4, intervalDays: 30, lastBackupAt: null },
  ui: { theme: "light" as const, density: "comfortable" as const },
};

describe("book settings repository", () => {
  it("round-trips values and updates in place", async () => {
    t = openTestDb();
    const repo = t.repos.bookSettings;
    expect(await repo.getAll()).toEqual({});
    await repo.set("defaultYear", 2033);
    await repo.setMany({ ui: { theme: "dark", density: "compact" }, flag: [1, "a", null] });
    await repo.set("defaultYear", 2034);
    expect(await repo.get("defaultYear")).toBe(2034);
    expect(await repo.getAll()).toEqual({
      defaultYear: 2034,
      ui: { theme: "dark", density: "compact" },
      flag: [1, "a", null],
    });
    expect(await repo.get("missing")).toBeUndefined();
    expect(await t.db.select("SELECT key FROM book_settings")).toHaveLength(3);
  });

  it("skips a row holding invalid JSON instead of throwing", async () => {
    t = openTestDb();
    await t.db.execute("INSERT INTO book_settings (key, value) VALUES ('ui', '{broken')");
    await t.repos.bookSettings.set("defaultYear", 2033);
    expect(await t.repos.bookSettings.getAll()).toEqual({ defaultYear: 2033 });
    expect(await t.repos.bookSettings.get("ui")).toBeUndefined();
  });
});

describe("loadBookSettings", () => {
  it("copies this computer's values in once, with a marker, and returns them", async () => {
    t = openTestDb();
    const first = await loadBookSettings(t.repos, COMPUTER_A, { readOnly: false });
    expect(first).toEqual(COMPUTER_A);
    const stored = await t.repos.bookSettings.getAll();
    expect(stored.defaultYear).toBe(2031);
    expect(stored.backups).toEqual(COMPUTER_A.backups);
    expect(stored.ui).toEqual(COMPUTER_A.ui);
    expect(typeof stored.importedFromComputer).toBe("string");
  });

  it("does not import again after the book values change; a second computer sees the book's", async () => {
    t = openTestDb();
    await loadBookSettings(t.repos, COMPUTER_A, { readOnly: false });
    await saveBookSettings(t.repos, { defaultYear: 2032 }, { readOnly: false });

    const onB = await loadBookSettings(t.repos, COMPUTER_B, { readOnly: false });
    expect(onB).toEqual({ ...COMPUTER_A, defaultYear: 2032 });
    expect((await t.repos.bookSettings.getAll()).defaultYear).toBe(2032);
  });

  it("falls back to defaults per key for invalid stored values", async () => {
    t = openTestDb();
    await t.repos.bookSettings.setMany({
      defaultYear: "soon",
      backups: { retention: 5 },
      ui: { theme: "neon" },
      importedFromComputer: "2031-01-01T00:00:00Z",
    });
    expect(await loadBookSettings(t.repos, COMPUTER_B, { readOnly: false })).toEqual({
      defaultYear: null,
      backups: { ...DEFAULT_BACKUPS, retention: 5 },
      ui: { theme: "system", density: "comfortable" },
    });
  });

  it("read-only: returns this computer's values without importing or writing", async () => {
    t = openTestDb();
    const before = t.calls.length;
    expect(await loadBookSettings(t.repos, COMPUTER_A, { readOnly: true })).toEqual(COMPUTER_A);
    expect(await t.repos.bookSettings.getAll()).toEqual({});
    expect(t.calls.slice(before).every((c) => /^\s*SELECT/i.test(c.sql))).toBe(true);
  });

  it("read-only: returns the stored values when the book has them", async () => {
    t = openTestDb();
    await loadBookSettings(t.repos, COMPUTER_A, { readOnly: false });
    expect(await loadBookSettings(t.repos, COMPUTER_B, { readOnly: true })).toEqual(COMPUTER_A);
  });

  it("never fails an open: a stub without the store, or a throwing store, gives local values", async () => {
    expect(await loadBookSettings({}, COMPUTER_A, { readOnly: false })).toEqual(COMPUTER_A);
    const broken = {
      bookSettings: {
        getAll: async () => {
          throw new Error("disk gone");
        },
      },
    } as never;
    expect(await loadBookSettings(broken, COMPUTER_A, { readOnly: false })).toEqual(COMPUTER_A);
  });
});

describe("saveBookSettings", () => {
  it("writes only the keys present in the patch", async () => {
    t = openTestDb();
    await loadBookSettings(t.repos, COMPUTER_A, { readOnly: false });
    const stamp = async () =>
      (
        await t.db.select<{ key: string; value: string }>("SELECT key, value FROM book_settings")
      ).reduce((m, r) => ({ ...m, [r.key]: r.value }), {} as Record<string, string>);
    const before = await stamp();
    const stored = await saveBookSettings(
      t.repos,
      { ui: { theme: "light", density: "compact" } },
      { readOnly: false },
    );
    expect(stored).toBe(true);
    const after = await stamp();
    expect(JSON.parse(after.ui)).toEqual({ theme: "light", density: "compact" });
    expect(after.defaultYear).toBe(before.defaultYear);
    expect(after.backups).toBe(before.backups);
  });

  it("read-only: refuses with a typed error and writes nothing", async () => {
    t = openTestDb();
    await loadBookSettings(t.repos, COMPUTER_A, { readOnly: false });
    const before = await t.repos.bookSettings.getAll();
    await expect(
      saveBookSettings(t.repos, { defaultYear: 2099 }, { readOnly: true }),
    ).rejects.toBeInstanceOf(BookReadOnlyError);
    expect(await t.repos.bookSettings.getAll()).toEqual(before);
  });

  it("returns false (nothing stored) when the book has no settings store", async () => {
    expect(await saveBookSettings({}, { defaultYear: 2031 }, { readOnly: false })).toBe(false);
  });
});

describe("merging", () => {
  const local: AppSettings = {
    bookPath: "/tmp/invented/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    ...COMPUTER_B,
  };

  it("lays the book's values over this computer's and caches a changed theme", async () => {
    t = openTestDb();
    await loadBookSettings(t.repos, COMPUTER_A, { readOnly: false });
    const cacheUi = vi.fn(async () => undefined);
    const merged = await mergeBookSettings(local, t.repos, { readOnly: false, cacheUi });
    expect(merged).toMatchObject({ bookPath: local.bookPath, ...COMPUTER_A });
    expect(cacheUi).toHaveBeenCalledWith(COMPUTER_A.ui);

    cacheUi.mockClear();
    await mergeBookSettings({ ...local, ui: COMPUTER_A.ui }, t.repos, { readOnly: false, cacheUi });
    expect(cacheUi).not.toHaveBeenCalled();
  });

  it("splits a patch into the book part and the per-computer part", () => {
    const patch = { defaultYear: 2031, bookPath: "/x/fin-app.db", ui: COMPUTER_A.ui };
    expect(hasBookKeys(patch)).toBe(true);
    expect(hasBookKeys({ bookPath: "/x" })).toBe(false);
    expect(splitSettingsPatch(patch)).toEqual({
      book: { defaultYear: 2031, ui: COMPUTER_A.ui },
      local: { bookPath: "/x/fin-app.db" },
    });
  });
});
