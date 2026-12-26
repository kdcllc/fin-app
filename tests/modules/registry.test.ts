import { describe, expect, it } from "vitest";
import {
  assistantForTool,
  assistants,
  categorySettings,
  dashboardCards,
  exporters,
  findModulePage,
  installedOnly,
  modulePages,
  registerActions,
  validateModules,
} from "../../src/modules/registry";
import type {
  AppModule,
  ModuleAssistant,
  ModuleCategorySetting,
  ModuleExporter,
  ModulePage,
} from "../../src/modules/types";

const Stub = () => null;
const icon = Stub as unknown as ModulePage["icon"];

function page(id: string): ModulePage {
  return { id, label: id, icon, component: Stub };
}

function assistant(toolPrefix: string): ModuleAssistant {
  return {
    toolPrefix,
    prompt: "p",
    exampleHint: "h",
    createTools: () => [],
    isAvailable: async () => true,
    isAction: () => false,
    historyLine: () => null,
    ActionCard: Stub,
  };
}

function mod(id: string, extra: Partial<AppModule> = {}): AppModule {
  return {
    id,
    navGroup: { label: `Group ${id}`, after: "Books" },
    pages: [],
    ...extra,
  };
}

describe("installedOnly", () => {
  const installable = (id: string): AppModule =>
    mod(id, { install: { name: id, description: "Test module.", hasData: async () => true } });

  it("keeps modules without an install block and the installed ones, in order", () => {
    const modules = [installable("a"), mod("always"), installable("b")];
    expect(installedOnly(modules, new Set(["b"])).map((m) => m.id)).toEqual(["always", "b"]);
    expect(installedOnly(modules, new Set())).toEqual([modules[1]]);
  });

  it("makes a removed module contribute no page, card, action, setting or assistant", () => {
    const removed: AppModule = {
      ...installable("gone"),
      pages: [{ id: "gone-page", label: "Gone", icon, component: Stub }],
      dashboardCards: [{ id: "gone-card", component: Stub }],
      registerActions: [{ id: "gone-action", component: Stub }],
    };
    const shown = installedOnly([removed], new Set());
    expect(modulePages(shown)).toEqual([]);
    expect(findModulePage(shown, "gone-page")).toBeNull();
    expect(dashboardCards(shown)).toEqual([]);
    expect(registerActions(shown)).toEqual([]);
    expect(modulePages(installedOnly([removed], new Set(["gone"])))).toHaveLength(1);
  });
});

describe("modulePages / findModulePage", () => {
  const a = mod("a", { pages: [page("a1"), page("a2")] });
  const b = mod("b", { pages: [page("b1")] });
  it("flattens pages in module order", () => {
    expect(modulePages([a, b]).map((p) => p.id)).toEqual(["a1", "a2", "b1"]);
    expect(modulePages([])).toEqual([]);
  });
  it("finds a page by id, null when unknown", () => {
    expect(findModulePage([a, b], "b1")?.id).toBe("b1");
    expect(findModulePage([a, b], "zzz")).toBeNull();
  });
});

describe("optional slot collectors", () => {
  const card = (id: string) => ({ id, component: Stub });
  const action = (id: string) => ({ id, component: Stub });
  const full = mod("full", {
    dashboardCards: [card("c1"), card("c2")],
    registerActions: [action("r1")],
  });
  const full2 = mod("full2", {
    dashboardCards: [card("c3")],
    registerActions: [action("r2")],
  });
  const bare = mod("bare");

  it("preserve module then declaration order", () => {
    expect(dashboardCards([full, full2]).map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
    expect(registerActions([full, full2]).map((c) => c.id)).toEqual(["r1", "r2"]);
  });
  it("treat absent fields as none", () => {
    expect(dashboardCards([bare])).toEqual([]);
    expect(registerActions([bare])).toEqual([]);
    expect(assistants([bare])).toEqual([]);
    expect(dashboardCards([bare, full]).map((c) => c.id)).toEqual(["c1", "c2"]);
  });
});

describe("assistants / assistantForTool", () => {
  const x = assistant("biz_");
  const y = assistant("other_");
  const mods = [mod("m1", { assistant: x }), mod("m2"), mod("m3", { assistant: y })];
  it("lists assistants in module order", () => {
    expect(assistants(mods)).toEqual([x, y]);
  });
  it("matches by tool-name prefix, null when none", () => {
    expect(assistantForTool(mods, "biz_create")).toBe(x);
    expect(assistantForTool(mods, "other_x")).toBe(y);
    expect(assistantForTool(mods, "core_tool")).toBeNull();
    expect(assistantForTool([], "biz_create")).toBeNull();
  });
  it("returns null when the prefix is contained but not at the start", () => {
    expect(assistantForTool(mods, "xbiz_create")).toBeNull();
  });
});

describe("validateModules", () => {
  it("accepts a valid list and an empty list", () => {
    expect(() => validateModules([], ["dashboard"])).not.toThrow();
    expect(() =>
      validateModules(
        [mod("a", { pages: [page("a1")], assistant: assistant("biz_") })],
        ["dashboard"],
        ["query_x"],
      ),
    ).not.toThrow();
  });
  it("rejects repeated module ids", () => {
    expect(() =>
      validateModules(
        [mod("dup"), mod("dup", { navGroup: { label: "Other", after: "Data" } })],
        [],
      ),
    ).toThrow(/dup/);
  });
  it("rejects page ids repeated across modules", () => {
    expect(() =>
      validateModules(
        [mod("a", { pages: [page("same")] }), mod("b", { pages: [page("same")] })],
        [],
      ),
    ).toThrow(/same/);
  });
  it("rejects page ids colliding with core pages", () => {
    expect(() => validateModules([mod("a", { pages: [page("settings")] })], ["settings"])).toThrow(
      /settings/,
    );
  });
  it("rejects repeated nav group labels", () => {
    const g = { label: "Shared", after: "Books" as const };
    expect(() =>
      validateModules([mod("a", { navGroup: g }), mod("b", { navGroup: g })], []),
    ).toThrow(/Shared/);
  });
  it("rejects a settingsPageId that is not one of the module's own pages", () => {
    const install = (settingsPageId: string) => ({
      name: "Zq",
      description: "d",
      hasData: async () => false,
      settingsPageId,
    });
    expect(() =>
      validateModules([mod("a", { pages: [page("a1")], install: install("a1") })], []),
    ).not.toThrow();
    expect(() =>
      validateModules(
        [
          mod("a", { pages: [page("a1")] }),
          mod("b", { pages: [page("b1")], install: install("a1") }),
        ],
        [],
      ),
    ).toThrow(/a1/);
  });
  it("rejects an empty assistant tool prefix", () => {
    expect(() => validateModules([mod("emptymod", { assistant: assistant("") })], [])).toThrow(
      /prefix.*emptymod|emptymod.*prefix/i,
    );
  });
  it("rejects a prefix that is a prefix of another", () => {
    expect(() =>
      validateModules(
        [mod("a", { assistant: assistant("biz_") }), mod("b", { assistant: assistant("biz_x_") })],
        [],
      ),
    ).toThrow(/biz_/);
  });
  it("rejects identical prefixes", () => {
    expect(() =>
      validateModules(
        [mod("a", { assistant: assistant("biz_") }), mod("b", { assistant: assistant("biz_") })],
        [],
      ),
    ).toThrow(/biz_/);
  });
  it("rejects a prefix of a core tool name", () => {
    expect(() =>
      validateModules([mod("a", { assistant: assistant("query_") })], [], ["query_transactions"]),
    ).toThrow(/query_/);
  });
});

describe("categorySettings", () => {
  const setting = (id: string): ModuleCategorySetting => ({
    id,
    label: id,
    component: Stub,
    loadLabels: async () => new Map(),
  });

  it("flattens the settings in module order", () => {
    const a = mod("a", { categorySettings: [setting("a1")] });
    const b = mod("b", { categorySettings: [setting("b1"), setting("b2")] });
    expect(categorySettings([a, mod("c"), b]).map((s) => s.id)).toEqual(["a1", "b1", "b2"]);
  });

  it("rejects a duplicate id, also across modules", () => {
    const a = mod("a", { categorySettings: [setting("same")] });
    const b = mod("b", { categorySettings: [setting("same")] });
    expect(() => validateModules([a, b], [])).toThrow("Duplicate category setting id: same");
    expect(() => validateModules([a], [])).not.toThrow();
  });
});

describe("module exporter hook", () => {
  const hook: ModuleExporter = { skipAccounts: async () => [{ id: 1, reason: "r" }] };

  it("collects the hooks of the given modules in order", () => {
    const modules = [mod("a", { exporter: hook }), mod("b"), mod("c", { exporter: {} })];
    expect(exporters(modules)).toEqual([hook, {}]);
  });

  it("a module that is not installed contributes no hook", () => {
    const m = mod("opt", {
      exporter: hook,
      install: { name: "opt", description: "d", hasData: async () => true },
    });
    expect(exporters(installedOnly([m], new Set()))).toEqual([]);
    expect(exporters(installedOnly([m], new Set(["opt"])))).toEqual([hook]);
  });

  it("validateModules accepts a hook and rejects a non-function slot", () => {
    expect(() => validateModules([mod("a", { exporter: hook })], [])).not.toThrow();
    const bad = mod("bad", {
      exporter: { skipAccounts: "x" as unknown as ModuleExporter["skipAccounts"] },
    });
    expect(() => validateModules([bad], [])).toThrow("exporter.skipAccounts must be a function");
  });
});
