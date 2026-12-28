// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { Settings } from "lucide-react";
import type { Repositories } from "../../src/core";
import type { AppModule } from "../../src/modules/types";
import { useInstalledModules } from "../../src/modules/use-installed-modules";
import { allPages, pageDef, sidebarGroups } from "../../src/shell/page-registry";
import { LEGACY_IMPORT_PAGE_IDS, PAGES, isCorePageId, resolvePageId } from "../../src/shell/pages";

afterEach(cleanup);

const BUSINESS_IDS = [
  "invoices",
  "estimates",
  "customers",
  "time-log",
  "deposit-matching",
  "receivables",
  "receipts",
  "business-reports",
  "business-settings",
];

describe("core pages", () => {
  it("holds core pages only", () => {
    expect(PAGES.map((p) => p.id)).toEqual([
      "dashboard",
      "accounts",
      "bills",
      "payments",
      "search",
      "reports",
      "ask",
      "proposals",
      "import",
      "export",
      "entities",
      "help",
      "settings",
    ]);
    expect(PAGES.some((p) => p.group === "Business")).toBe(false);
    expect(isCorePageId("dashboard")).toBe(true);
    expect(isCorePageId("invoices")).toBe(false);
  });

  it("drops the old import pages from the sidebar and keeps the Import label", () => {
    const labels = PAGES.map((p) => p.label);
    for (const gone of ["Statements", "GnuCash", "QuickBooks"]) expect(labels).not.toContain(gone);
    expect(PAGES.find((p) => p.id === "import")?.label).toBe("Import");
    for (const id of ["statements", "gnucash", "quickbooks"]) expect(isCorePageId(id)).toBe(false);
  });
});

describe("resolvePageId", () => {
  it("opens Import for the old Statements, GnuCash and QuickBooks page ids", () => {
    expect([...LEGACY_IMPORT_PAGE_IDS].sort()).toEqual(["gnucash", "quickbooks", "statements"]);
    expect(resolvePageId("statements")).toBe("import");
    expect(resolvePageId("gnucash")).toBe("import");
    expect(resolvePageId("quickbooks")).toBe("import");
  });

  it("leaves every other id unchanged", () => {
    for (const id of [
      "import",
      "dashboard",
      "search",
      "settings",
      "invoices",
      "nope",
      "Statements",
    ]) {
      expect(resolvePageId(id)).toBe(id);
    }
  });
});

describe("page registry", () => {
  it("orders groups Overview, Books, Business, Insights, Data when the module is active", () => {
    expect(sidebarGroups(new Set(["business"])).map((g) => g.label)).toEqual([
      "Overview",
      "Books",
      "Business",
      "Bills & insurance",
      "Insights",
      "Data",
    ]);
    const business = sidebarGroups(new Set(["business"])).find((g) => g.label === "Business");
    expect(business?.pages.map((p) => p.id)).toEqual(BUSINESS_IDS);
  });

  it("puts Investments after Business and Bills & insurance (install order) when active", () => {
    const groups = sidebarGroups(new Set(["business", "investments"]));
    expect(groups.map((g) => g.label)).toEqual([
      "Overview",
      "Books",
      "Business",
      "Bills & insurance",
      "Investments",
      "Insights",
      "Data",
    ]);
    expect(groups.find((g) => g.label === "Investments")?.pages.map((p) => p.id)).toEqual([
      "investments-portfolio",
      "investments-securities",
      "investments-retirement",
      "investments-metals",
      "investments-reports",
      "investments-settings",
    ]);
  });

  it("hides module groups by default and for inactive modules, keeping a group that holds core pages", () => {
    for (const groups of [sidebarGroups(), sidebarGroups(new Set(["other"]))]) {
      expect(groups.map((g) => g.label)).toEqual([
        "Overview",
        "Books",
        "Bills & insurance",
        "Insights",
        "Data",
      ]);
      const bills = groups.find((g) => g.label === "Bills & insurance");
      expect(bills?.pages.map((p) => p.id)).toEqual(["bills"]);
    }
  });

  it("lists Bills Grid and Insurance under Bills & insurance when the module is active", () => {
    const bills = sidebarGroups(new Set(["bills"])).find((g) => g.label === "Bills & insurance");
    expect(bills?.pages.map((p) => p.id)).toEqual(["bills", "insurance"]);
  });

  it("lists every page in palette order with Help and Settings last", () => {
    const ids = allPages().map((p) => p.id);
    expect(ids.slice(0, 4)).toEqual(["dashboard", "accounts", "payments", "search"]);
    expect(ids.slice(4, 13)).toEqual(BUSINESS_IDS);
    expect(ids.slice(13)).toEqual([
      "bills",
      "insurance",
      "investments-portfolio",
      "investments-securities",
      "investments-retirement",
      "investments-metals",
      "investments-reports",
      "investments-settings",
      "reports",
      "ask",
      "proposals",
      "data-brokers-family",
      "data-brokers-brokers",
      "data-brokers-letters",
      "data-brokers-replies",
      "data-brokers-sightings",
      "data-brokers-settings",
      "import",
      "export",
      "entities",
      "help",
      "settings",
    ]);
  });

  it("looks up module pages and falls back to the Dashboard for an unknown id", () => {
    expect(pageDef("invoices").label).toBe("Invoices");
    expect(pageDef("invoices").moduleId).toBe("business");
    expect(pageDef("nope").id).toBe("dashboard");
  });
});

describe("page registry load", () => {
  it("rejects an inconsistent installed list on load", async () => {
    vi.resetModules();
    vi.doMock("../../src/modules/built-in", () => ({
      BUILT_IN_MODULES: [{ ...mod("bad", async () => true), pages: [{ id: "dashboard" }] }],
    }));
    try {
      await expect(import("../../src/shell/page-registry")).rejects.toThrow(/dashboard/);
    } finally {
      vi.doUnmock("../../src/modules/built-in");
      vi.resetModules();
    }
  });
});

function mod(id: string, hasData: (repos: Repositories) => Promise<boolean>): AppModule {
  return {
    id,
    navGroup: { label: id, after: "Books" },
    pages: [{ id: `${id}-page`, label: id, icon: Settings, component: () => null }],
    install: { name: id, description: "Test module.", hasData },
  };
}

/** Repositories whose book has no stored install choice, so each module is derived by `hasData`. */
const repos = (): Repositories =>
  ({ bookSettings: { get: async () => undefined } }) as unknown as Repositories;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("useInstalledModules", () => {
  it("checks each module once on open and once per refresh", async () => {
    const a = vi.fn(async () => true);
    const b = vi.fn(async () => false);
    const modules = [mod("a", a), mod("b", b)];
    const r = repos();
    const { result } = renderHook(() => useInstalledModules(r, modules));
    await flush();
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
    expect([...result.current.installedIds]).toEqual(["a"]);
    act(() => result.current.refresh());
    await flush();
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([2, 2]);
  });

  it("hides only a module whose check rejects or throws", async () => {
    const modules = [
      mod("ok", async () => true),
      mod("rejects", () => Promise.reject(new Error("x"))),
      mod("throws", () => {
        throw new Error("y");
      }),
    ];
    const r = repos();
    const { result } = renderHook(() => useInstalledModules(r, modules));
    await flush();
    expect([...result.current.installedIds]).toEqual(["ok"]);
  });

  it("applies only the latest request", async () => {
    let first: (v: boolean) => void = () => {};
    const check = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>((res) => (first = res)))
      .mockResolvedValue(false);
    const modules = [mod("a", check)];
    const r = repos();
    const { result } = renderHook(() => useInstalledModules(r, modules));
    act(() => result.current.refresh());
    await flush();
    await act(async () => first(true));
    await flush();
    expect(result.current.installedIds.size).toBe(0);
  });

  it("ignores results for an earlier repos", async () => {
    let first: (v: boolean) => void = () => {};
    const check = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>((res) => (first = res)))
      .mockResolvedValue(false);
    const modules = [mod("a", check)];
    const r1 = repos();
    const r2 = repos();
    const { result, rerender } = renderHook(({ r }) => useInstalledModules(r, modules), {
      initialProps: { r: r1 },
    });
    rerender({ r: r2 });
    await flush();
    await act(async () => first(true));
    await flush();
    expect(result.current.installedIds.size).toBe(0);
  });
});

describe("useInstalledModules install state", () => {
  it("lets a stored choice win over the probe and includes modules without an install block", async () => {
    const stored: Record<string, unknown> = {
      "modules.a.installed": false,
      "modules.b.installed": true,
    };
    const r = {
      bookSettings: { get: async (key: string) => stored[key] },
    } as unknown as Repositories;
    const probe = vi.fn(async () => true);
    const always: AppModule = {
      id: "always",
      navGroup: { label: "always", after: "Books" },
      pages: [],
    };
    const modules = [mod("a", probe), mod("b", async () => false), always];
    const { result } = renderHook(() => useInstalledModules(r, modules));
    await flush();
    expect([...result.current.installedIds].sort()).toEqual(["always", "b"]);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("useInstalledModules after a book change", () => {
  it("ignores a refresh that still belongs to the earlier repos", async () => {
    const r1 = repos();
    const r2 = repos();
    const modules = [mod("a", async (r) => r === r1)];
    const { result, rerender } = renderHook(({ r }) => useInstalledModules(r, modules), {
      initialProps: { r: r1 },
    });
    await flush();
    const oldRefresh = result.current.refresh;
    rerender({ r: r2 });
    await flush();
    act(() => oldRefresh());
    await flush();
    expect(result.current.installedIds.size).toBe(0);
  });
});

describe("App", () => {
  it("imports nothing from Business", () => {
    const src = readFileSync("src/App.tsx", "utf8");
    expect(src).not.toMatch(/from "\.\/pages\/business\//);
    expect(src).not.toMatch(/modules\/business/);
  });
});
