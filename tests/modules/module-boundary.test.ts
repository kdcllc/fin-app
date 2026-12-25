import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Starting ESLint and scanning src/ can pass the 5 s default on a loaded machine.
const TEST_TIMEOUT = 20_000;
vi.setConfig({ testTimeout: TEST_TIMEOUT });

const ROOT = path.resolve(__dirname, "../..");

/** An installable module: a core folder and a UI folder, both private to it. */
interface ModuleDef {
  id: string;
  label: string;
  core: string;
  ui: string;
}

export const MODULES: readonly ModuleDef[] = [
  { id: "business", label: "Business", core: "src/core/business", ui: "src/modules/business" },
  {
    id: "data-brokers",
    label: "Privacy",
    core: "src/core/privacy",
    ui: "src/modules/data-brokers",
  },
  {
    id: "investments",
    label: "Investments",
    core: "src/core/investments",
    ui: "src/modules/investments",
  },
];

function inFolder(p: string, folder: string): boolean {
  return p === folder || p.startsWith(`${folder}/`);
}

const strip = (rel: string) => rel.replace(/\\/g, "/").replace(/\.(tsx?|css)$/, "");

/** True when the repo-relative path is inside the module's core or UI folder. */
export function isOwnedBy(m: ModuleDef, rel: string): boolean {
  const p = strip(rel);
  return inFolder(p, m.core) || inFolder(p, m.ui);
}

interface Imp {
  specifier: string;
  names: string[]; // imported names (original names), empty for side-effect or namespace imports
  typeOnly: boolean; // erased at runtime
  whole: boolean; // namespace import, export *, dynamic import() or bare import("...") type: the whole module
  exports: string[]; // names an export-from statement adds to this file's public surface
  star: boolean; // plain `export * from`
}

function collectImports(text: string): Imp[] {
  const sf = ts.createSourceFile("x.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Imp[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names: string[] = [];
      let allTypes = !!clause?.isTypeOnly;
      let whole = false;
      if (clause) {
        if (clause.name) names.push("default");
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) whole = true;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) names.push((el.propertyName ?? el.name).text);
          if (!clause.isTypeOnly && !clause.name && nb.elements.every((e) => e.isTypeOnly))
            allTypes = true;
        }
      }
      out.push({
        specifier: node.moduleSpecifier.text,
        names,
        typeOnly: allTypes,
        whole,
        exports: [],
        star: false,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const names: string[] = [];
      const exports: string[] = [];
      let whole = false;
      let star = false;
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const el of clause.elements) {
          names.push((el.propertyName ?? el.name).text);
          exports.push(el.name.text);
        }
      } else {
        whole = true;
        if (clause && ts.isNamespaceExport(clause)) exports.push(clause.name.text);
        else star = true;
      }
      out.push({
        specifier: node.moduleSpecifier.text,
        names,
        typeOnly: node.isTypeOnly,
        whole,
        exports,
        star,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      out.push({
        specifier: node.arguments[0].text,
        names: [],
        typeOnly: false,
        whole: true,
        exports: [],
        star: false,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      let left: ts.EntityName | undefined = node.qualifier;
      while (left && ts.isQualifiedName(left)) left = left.left;
      out.push({
        specifier: node.argument.literal.text,
        names: left ? [left.text] : [],
        typeOnly: true,
        whole: !left,
        exports: [],
        star: false,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Resolve a relative specifier to an extension-less repo-relative path; null for packages. */
function resolveSpecifier(fromRel: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  return path.posix
    .normalize(path.posix.join(path.posix.dirname(fromRel), specifier))
    .replace(/\.tsx?$/, "");
}

/** Names exported from a src/core file or folder barrel (recursing through `export *`). */
function exportedNames(rel: string, seen = new Set<string>()): string[] {
  if (seen.has(rel)) return [];
  seen.add(rel);
  let text: string;
  try {
    text = readFileSync(path.join(ROOT, `${rel}.ts`), "utf8");
  } catch {
    // A folder resolves to its barrel.
    try {
      rel = `${rel}/index`;
      text = readFileSync(path.join(ROOT, `${rel}.ts`), "utf8");
    } catch {
      return [];
    }
  }
  const sf = ts.createSourceFile(`${rel}.ts`, text, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) names.push(el.name.text);
      } else if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const target = resolveSpecifier(rel, st.moduleSpecifier.text);
        if (target) names.push(...exportedNames(target, seen));
      }
      continue;
    }
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    if (!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name)) names.push(d.name.text);
    } else if ("name" in st && st.name && ts.isIdentifier(st.name as ts.Node)) {
      names.push((st.name as ts.Identifier).text);
    }
  }
  return names;
}

/** Names the src/core barrel re-exports from a module's core folder; pass barrel text to test samples. */
export function moduleBarrelNames(
  m: ModuleDef,
  text = readFileSync(path.join(ROOT, "src/core/index.ts"), "utf8"),
): Set<string> {
  const names = new Set<string>();
  for (const imp of collectImports(text)) {
    const target = resolveSpecifier("src/core/index.ts", imp.specifier);
    if (!target || !inFolder(target, m.core)) continue;
    // Plain imports stay internal to the barrel; only export-from statements are public.
    for (const n of imp.exports) names.add(n);
    if (imp.star) for (const n of exportedNames(target)) names.add(n);
  }
  return names;
}

export function allBarrels(text?: string): Record<string, Set<string>> {
  return Object.fromEntries(MODULES.map((m) => [m.id, moduleBarrelNames(m, text)]));
}

/**
 * Names a module's core folder exports that another module may still import, because both
 * use them today. Keep this list short; each entry says why.
 */
export const SHARED_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {};

export interface Violation {
  file: string;
  name: string;
  reason: string;
}

const isExempt = (rel: string) => rel === "src/core/index.ts" || rel === "src/modules/built-in.ts";

/** Scan one file's text; `rel` is its repo-relative path. */
export function scanSource(
  rel: string,
  text: string,
  barrels: Record<string, Set<string>>,
  shared: Readonly<Record<string, Readonly<Record<string, string>>>> = SHARED_NAMES,
): Violation[] {
  const out: Violation[] = [];
  const inModules = rel.startsWith("src/modules/");
  const inCore = rel.startsWith("src/core/");
  for (const imp of collectImports(text)) {
    const target = resolveSpecifier(rel, imp.specifier);
    if (!target) continue;
    for (const m of MODULES) {
      if (isOwnedBy(m, rel)) continue;
      if (inFolder(target, m.core) && rel !== "src/core/index.ts") {
        out.push({ file: rel, name: imp.specifier, reason: `imports a ${m.label} core file` });
      } else if (inFolder(target, m.ui) && rel !== "src/modules/built-in.ts") {
        out.push({ file: rel, name: imp.specifier, reason: `imports a ${m.label} module file` });
      } else if ((target === "src/core" || target === "src/core/index") && !isExempt(rel)) {
        for (const n of imp.names) {
          if (barrels[m.id]?.has(n) && shared[m.id]?.[n] === undefined)
            out.push({ file: rel, name: n, reason: `imports a ${m.label} name through src/core` });
        }
      }
    }
    if ((target === "src/core" || target === "src/core/index") && imp.whole && !isExempt(rel)) {
      out.push({
        file: rel,
        name: "*",
        reason: "imports the whole src/core barrel, so module names cannot be checked",
      });
    }
    if (inModules && !imp.typeOnly && (target === "src/shell" || target.startsWith("src/shell/"))) {
      out.push({ file: rel, name: imp.specifier, reason: "module imports src/shell at runtime" });
    }
    if (inCore && (target === "src/modules" || target.startsWith("src/modules/"))) {
      out.push({ file: rel, name: imp.specifier, reason: "src/core imports src/modules" });
    }
  }
  return out;
}

function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, acc);
    else if (/\.(ts|tsx)$/.test(e.name)) acc.push(rel);
  }
  return acc;
}

describe("module boundary: repository scan", () => {
  it(
    "no file imports another module's code, files or core names",
    () => {
      const barrels = allBarrels();
      expect(barrels.business.size).toBeGreaterThan(20);
      expect(barrels.business.has("computeTotals")).toBe(true);
      expect(barrels["data-brokers"].size).toBeGreaterThan(5);
      expect(barrels.investments.size).toBeGreaterThan(10);
      expect(barrels.investments.has("deleteInvestmentTransaction")).toBe(true);
      const violations = walk("src").flatMap((rel) =>
        scanSource(rel, readFileSync(path.join(ROOT, rel), "utf8"), barrels),
      );
      expect(violations.map((v) => `${v.file}: ${v.name} (${v.reason})`)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it("lists only shared names that a module really exports and another file really uses", () => {
    const barrels = allBarrels();
    for (const [id, names] of Object.entries(SHARED_NAMES)) {
      for (const name of Object.keys(names))
        expect(barrels[id].has(name), `${id}.${name}`).toBe(true);
    }
  });
});

describe("module boundary: scanner proves it can fail", () => {
  const barrels = {
    business: new Set(["computeTotals", "InvoiceRow"]),
    "data-brokers": new Set(["listBrokerSightings"]),
    investments: new Set(["recordBuy", "Holding"]),
  };

  it("flags a direct import of a module file, for each module", () => {
    const biz = scanSource(
      "src/pages/RegisterPage.tsx",
      `import { InvoicesPage } from "../modules/business/pages/InvoicesPage";`,
      barrels,
    );
    expect(biz.map((v) => v.name)).toEqual(["../modules/business/pages/InvoicesPage"]);
    expect(
      scanSource(
        "src/pages/RegisterPage.tsx",
        `import { x } from "../modules/investments/data";`,
        barrels,
      ),
    ).toHaveLength(1);
    expect(
      scanSource(
        "src/pages/DashboardPage.tsx",
        `import { x } from "../modules/data-brokers/ipc";`,
        barrels,
      ),
    ).toHaveLength(1);
  });

  it("flags a core module folder imported directly, for each module", () => {
    for (const spec of ["./business/agent-business-tools", "./privacy/x", "./investments/y"]) {
      expect(
        scanSource("src/core/agent-loop.ts", `import { x } from "${spec}";`, barrels),
      ).toHaveLength(1);
    }
  });

  it("does not flag core files that only look like module files", () => {
    expect(
      scanSource(
        "src/core/statement-import.ts",
        `import { createStatementsRepo } from "./repositories/statements";\nimport { r } from "./repositories/recurring-bills";`,
        barrels,
      ),
    ).toEqual([]);
  });

  it("flags module names imported through the barrel, and lists each name", () => {
    const v = scanSource(
      "src/pages/DashboardPage.tsx",
      `import { computeTotals, type InvoiceRow, getLedger as g, listBrokerSightings, recordBuy } from "../core";`,
      barrels,
    );
    expect(v.map((x) => x.name)).toEqual([
      "computeTotals",
      "InvoiceRow",
      "listBrokerSightings",
      "recordBuy",
    ]);
    expect(v[0].file).toBe("src/pages/DashboardPage.tsx");
  });

  it("flags an Investments name imported by RegisterPage and by the Business module", () => {
    const files: Record<string, string> = {
      "src/pages/RegisterPage.tsx": "../core",
      "src/modules/business/pages/X.tsx": "../../../core",
    };
    for (const [rel, core] of Object.entries(files)) {
      expect(
        scanSource(rel, `import { recordBuy } from "${core}";`, barrels).map((x) => x.name),
      ).toEqual(["recordBuy"]);
    }
  });

  it("flags one module importing another module's files", () => {
    expect(
      scanSource(
        "src/modules/business/pages/X.tsx",
        `import { y } from "../../investments/data";`,
        barrels,
      ),
    ).toHaveLength(1);
    expect(
      scanSource(
        "src/modules/investments/data.ts",
        `import { x } from "../business/pages";`,
        barrels,
      ),
    ).toHaveLength(1);
    expect(
      scanSource(
        "src/modules/data-brokers/X.tsx",
        `import { x } from "../../core/business/receivables";`,
        barrels,
      ),
    ).toHaveLength(1);
  });

  it("lets a module name listed as shared through, and only that name", () => {
    const shared = { investments: { Holding: "used by the sample" } };
    const v = scanSource(
      "src/modules/business/pages/X.tsx",
      `import { Holding, recordBuy } from "../../../core";`,
      barrels,
      shared,
    );
    expect(v.map((x) => x.name)).toEqual(["recordBuy"]);
  });

  it("passes a clean file", () => {
    expect(
      scanSource(
        "src/pages/DashboardPage.tsx",
        `import { createRepositories } from "../core";\nimport React from "react";`,
        barrels,
      ),
    ).toEqual([]);
  });

  it("flags a whole-barrel import in each form", () => {
    const forms: Record<string, string> = {
      namespace: `import * as c from "../core";`,
      "export star": `export * from "../core";`,
      "export star as": `export * as c from "../core";`,
      "dynamic import": `const c = await import("../core");`,
      "import type": `type T = import("../core");`,
    };
    for (const [form, code] of Object.entries(forms)) {
      const v = scanSource("src/pages/DashboardPage.tsx", code, barrels);
      expect(
        v.map((x) => x.name),
        form,
      ).toEqual(["*"]);
    }
  });

  it("flags a module name reached through an import type with a qualifier", () => {
    const v = scanSource(
      "src/pages/DashboardPage.tsx",
      `type T = import("../core").computeTotals; type U = import("../core").getLedger;`,
      barrels,
    );
    expect(v.map((x) => x.name)).toEqual(["computeTotals"]);
  });

  it("flags a direct module import type and an extension-bearing specifier", () => {
    expect(
      scanSource(
        "src/shell/Sidebar.tsx",
        `type T = import("../modules/business/pages/InvoicesPage").InvoicesPage;`,
        barrels,
      ),
    ).toHaveLength(1);
    expect(
      scanSource(
        "src/core/ledger.ts",
        `import { x } from "./business/agent-business-tools.ts";`,
        barrels,
      ),
    ).toHaveLength(1);
  });

  it("collects barrel names from named re-exports, aliases and export star", () => {
    const names = moduleBarrelNames(
      MODULES[0],
      [
        `export { isOpenInvoice, type InvoiceRow as Row } from "./business/receivables";`,
        `export * as invoiceMath from "./business/invoice-math";`,
        `export * from "./business/estimates";`,
        `export { createLedgerRepo } from "./repositories/ledger";`,
        `import { createInvoicesRepo } from "./business/repositories/invoices";`,
      ].join("\n"),
    );
    expect(names.has("isOpenInvoice")).toBe(true);
    expect(names.has("Row")).toBe(true);
    expect(names.has("invoiceMath")).toBe(true);
    expect(names.has("InvoiceRow")).toBe(false);
    expect(names.has("createLedgerRepo")).toBe(false);
    expect(names.has("createInvoicesRepo")).toBe(false);
  });

  it("collects Privacy and Investments barrel names from their own folders only", () => {
    const text = [
      `export { listSightings } from "./privacy/data-broker-sightings";`,
      `export { recordBuy } from "./investments/investments";`,
    ].join("\n");
    expect([...moduleBarrelNames(MODULES[1], text)]).toEqual(["listSightings"]);
    expect([...moduleBarrelNames(MODULES[2], text)]).toEqual(["recordBuy"]);
  });

  it("lets built-in.ts, core/index.ts and a module's own files import the module's code", () => {
    expect(
      scanSource("src/modules/built-in.ts", `import { m } from "./business";`, barrels),
    ).toEqual([]);
    expect(scanSource("src/core/index.ts", `export * from "./privacy";`, barrels)).toEqual([]);
    expect(
      scanSource(
        "src/modules/business/pages/InvoicesPage.tsx",
        `import { computeTotals } from "../../../core";`,
        barrels,
      ),
    ).toEqual([]);
  });

  it("flags a runtime src/shell import from a module, but not a type import", () => {
    const rt = scanSource(
      "src/modules/registry.ts",
      `import { PAGES } from "../shell/pages";`,
      barrels,
    );
    expect(rt).toHaveLength(1);
    expect(
      scanSource(
        "src/modules/registry.ts",
        `import type { PageDef } from "../shell/pages";`,
        barrels,
      ),
    ).toEqual([]);
    expect(
      scanSource(
        "src/modules/registry.ts",
        `import { type PageDef } from "../shell/pages";`,
        barrels,
      ),
    ).toEqual([]);
  });

  it("flags src/core importing src/modules", () => {
    const v = scanSource(
      "src/core/ledger.ts",
      `import type { AppModule } from "../modules/types";`,
      barrels,
    );
    expect(v).toHaveLength(1);
  });
});

describe("module boundary: ESLint no-restricted-imports", () => {
  const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: path.join(ROOT, "eslint.config.js") });

  async function reports(filePath: string, specifier: string): Promise<string[]> {
    const code = `import * as x from "${specifier}";\nexport { x };\n`;
    const [res] = await eslint.lintText(code, { filePath: path.join(ROOT, filePath) });
    return res.messages.filter((m) => m.ruleId === "no-restricted-imports").map((m) => m.message);
  }

  it.each([
    ["src/pages/RegisterPage.tsx", "../core/ledger"],
    ["src/modules/business/pages/InvoicesPage.tsx", "../../../core/ledger"],
    ["src/modules/built-in.ts", "../core/ledger"],
    ["src/pages/RegisterPage.tsx", "../modules/business/pages/InvoicesPage"],
    ["src/shell/Sidebar.tsx", "../modules/business/pages/InvoicesPage"],
    ["src/core/agent-loop.ts", "./business/agent-business-tools"],
    ["src/core/repositories/ledger.ts", "../business/invoices"],
    ["src/core/repositories/ledger.ts", "../business"],
    ["src/core/adapters/rust-sqlite.ts", "../business/repositories/invoices"],
    ["src/core/ledger.ts", "../modules/business/invoice-files"],
    ["src/core/agent-loop.ts", "./business/agent-business-tools.ts"],
    // Privacy
    ["src/pages/DashboardPage.tsx", "../modules/data-brokers/ipc"],
    ["src/pages/DashboardPage.tsx", "../core/privacy/data-broker-send"],
    ["src/core/ledger.ts", "./privacy/data-broker-send"],
    ["src/modules/registry.ts", "./data-brokers"],
    ["src/modules/investments/data.ts", "../data-brokers/ipc"],
    ["src/core/investments/investments.ts", "../privacy/data-broker-send"],
    // Investments
    ["src/pages/DashboardPage.tsx", "../modules/investments/data"],
    ["src/shell/Sidebar.tsx", "../modules/investments"],
    ["src/modules/registry.ts", "./investments"],
    ["src/modules/investments/data.ts", "../../core/ledger"],
    ["src/modules/investments/data.ts", "../business/pages"],
    ["src/modules/business/pages/X.tsx", "../../investments/data"],
    ["src/core/business/invoices.ts", "../investments/investments"],
    ["src/core/ledger.ts", "./investments/investments"],
    ["src/pages/RegisterPage.tsx", "../modules/investments/InvestmentEditDialog"],
  ])("reports %s importing %s", async (file, spec) => {
    expect((await reports(file, spec)).length).toBeGreaterThan(0);
  });

  it.each([
    ["src/pages/DashboardPage.tsx", "../core"],
    ["src/pages/RegisterPage.tsx", "../modules/registry"],
    ["src/modules/built-in.ts", "./business"],
    ["src/modules/built-in.ts", "./data-brokers"],
    ["src/modules/built-in.ts", "./investments"],
    ["src/core/statement-import.ts", "./repositories/statements"],
    ["src/core/statement-import.ts", "./repositories/recurring-bills"],
    ["src/core/index.ts", "./business"],
    ["src/core/index.ts", "./privacy"],
    ["src/core/index.ts", "./investments"],
    ["src/core/repositories/ledger.ts", "./statements"],
    ["src/core/privacy/data-broker-send.ts", "../db"],
    ["src/core/business/invoices.ts", "../db"],
    ["src/core/business/invoices.ts", "./repositories/invoices"],
    ["src/core/investments/investments.ts", "./repositories/lots"],
    ["src/modules/investments/index.tsx", "./data"],
    ["src/modules/investments/data.ts", "../../core"],
    ["src/modules/data-brokers/ipc.ts", "../../core"],
    ["src/modules/business/pages/X.tsx", "../../invoice-files"],
    ["src/help/topics/index.ts", "./data-brokers"],
  ])("reports nothing for %s importing %s", async (file, spec) => {
    expect(await reports(file, spec)).toEqual([]);
  });

  it("points module-import reports at src/modules/", async () => {
    const msgs = await reports(
      "src/pages/RegisterPage.tsx",
      "../modules/business/pages/InvoicesPage",
    );
    expect(msgs.join(" ")).toContain("src/modules/");
  });

  it("covers every module-owned file on disk from a page, a top-level core file and a nested core file", async () => {
    const importers = [
      "src/pages/RegisterPage.tsx",
      "src/core/ledger.ts",
      "src/core/repositories/ledger.ts",
    ];
    for (const m of MODULES) {
      const files = walk("src").filter((f) => isOwnedBy(m, f));
      expect(files.length, m.id).toBeGreaterThan(10);
      const missed: string[] = [];
      for (const target of files) {
        for (const importer of importers) {
          let spec = path.posix
            .relative(path.posix.dirname(importer), target)
            .replace(/\.tsx?$/, "");
          if (!spec.startsWith(".")) spec = `./${spec}`;
          const msgs = await reports(importer, spec);
          // A page importing a core file deeply is reported by the core-deep rule instead.
          const deepCore = importer.startsWith("src/pages/") && target.startsWith("src/core/");
          if (!(deepCore ? msgs.length > 0 : msgs.some((x) => x.includes("src/modules/"))))
            missed.push(`${importer} -> ${spec}`);
        }
      }
      expect(missed, m.id).toEqual([]);
    }
  }, 120_000);
});
