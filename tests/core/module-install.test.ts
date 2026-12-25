import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getModuleInstalled,
  isModuleRemoved,
  moduleInstalledKey,
  setModuleInstalled,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// All values are invented; the book is a temporary in-memory database.
let t: TestDb;
afterEach(() => t.close());

const yes = async () => true;
const no = async () => false;

it("moduleInstalledKey names the per-book install key", () => {
  t = openTestDb();
  expect(moduleInstalledKey("business")).toBe("modules.business.installed");
});

describe("getModuleInstalled", () => {
  it("lets a stored choice win over the data probe", async () => {
    t = openTestDb();
    const probe = vi.fn(yes);
    await setModuleInstalled(t.repos.bookSettings, "business", false);
    expect(await getModuleInstalled(t.repos.bookSettings, "business", probe)).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    await setModuleInstalled(t.repos.bookSettings, "business", true);
    expect(await getModuleInstalled(t.repos.bookSettings, "business", no)).toBe(true);
  });

  it("treats the legacy off key as not installed, but a stored choice still wins", async () => {
    t = openTestDb();
    await t.repos.bookSettings.set("modules.data-brokers.off", true);
    expect(await getModuleInstalled(t.repos.bookSettings, "data-brokers", yes)).toBe(false);
    await setModuleInstalled(t.repos.bookSettings, "data-brokers", true);
    expect(await getModuleInstalled(t.repos.bookSettings, "data-brokers", no)).toBe(true);
  });

  it("derives from the probe on every check and never persists the derived value", async () => {
    t = openTestDb();
    let hasData = false;
    const probe = vi.fn(async () => hasData);
    expect(await getModuleInstalled(t.repos.bookSettings, "investments", probe)).toBe(false);
    hasData = true; // data added later reveals the module
    expect(await getModuleInstalled(t.repos.bookSettings, "investments", probe)).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(await t.repos.bookSettings.getAll()).toEqual({});
  });

  it("ignores a stored value that is not a boolean", async () => {
    t = openTestDb();
    await t.repos.bookSettings.set(moduleInstalledKey("business"), "yes");
    expect(await getModuleInstalled(t.repos.bookSettings, "business", yes)).toBe(true);
    expect(await isModuleRemoved(t.repos.bookSettings, "business")).toBe(false);
  });

  it("fails closed when the probe throws, and without settings", async () => {
    t = openTestDb();
    const boom = async (): Promise<boolean> => {
      throw new Error("probe failed");
    };
    expect(await getModuleInstalled(t.repos.bookSettings, "business", boom)).toBe(false);
    expect(await getModuleInstalled(undefined, "business", yes)).toBe(false);
  });
});

describe("setModuleInstalled and isModuleRemoved", () => {
  it("stores the boolean under the installed key and never writes the legacy key", async () => {
    t = openTestDb();
    await setModuleInstalled(t.repos.bookSettings, "business", true);
    await setModuleInstalled(t.repos.bookSettings, "business", false);
    expect(await t.repos.bookSettings.getAll()).toEqual({ "modules.business.installed": false });
  });

  it("is removed only for a stored false or the legacy off key", async () => {
    t = openTestDb();
    expect(await isModuleRemoved(t.repos.bookSettings, "business")).toBe(false);
    expect(await isModuleRemoved(undefined, "business")).toBe(false);
    await setModuleInstalled(t.repos.bookSettings, "business", false);
    expect(await isModuleRemoved(t.repos.bookSettings, "business")).toBe(true);
    await setModuleInstalled(t.repos.bookSettings, "business", true);
    expect(await isModuleRemoved(t.repos.bookSettings, "business")).toBe(false);
    await t.repos.bookSettings.set("modules.data-brokers.off", true);
    expect(await isModuleRemoved(t.repos.bookSettings, "data-brokers")).toBe(true);
  });

  it("deletes no rows from any table when a module is removed", async () => {
    t = openTestDb();
    await t.repos.privacyMembers.create({
      full_name: "Avery Example",
      consent: "self",
      addresses: [],
      phones: [],
      emails: [],
      relatives: [],
      other_names: [],
      birth_year: null,
    });
    const tables = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'book_settings'",
    );
    const counts = async () =>
      Promise.all(
        tables.map(async ({ name }) => {
          const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`);
          return [name, rows[0].n] as const;
        }),
      );
    const before = await counts();
    await setModuleInstalled(t.repos.bookSettings, "data-brokers", false);
    expect(await counts()).toEqual(before);
  });
});
