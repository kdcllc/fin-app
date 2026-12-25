import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Starting ESLint and scanning src/ can pass the 5 s default on a loaded machine.
const TEST_TIMEOUT = 20_000;
vi.setConfig({ testTimeout: TEST_TIMEOUT });

const ROOT = path.resolve(__dirname, "../..");

/** True when the extension-less, repo-relative path is a Business-owned file or directory. */
export function isBusinessOwned(rel: string): boolean {
  const p = rel.replace(/\\/g, "/").replace(/\.(tsx?|css)$/, "");
  if (p === "src/modules/business" || p.startsWith("src/modules/business/")) return true;
  if (p.startsWith("src/pages/business/")) return true;
  if (p === "src/pages/settings/BusinessSettingsSection") return true;
  if (p === "src/pages/chat/BusinessActionCard") return true;
  if (p === "src/invoice-files") return true;
  // Business core lives in its own folder (barrel included): src/core/business/**.
  if (p === "src/core/business" || p.startsWith("src/core/business/")) return true;
  return false;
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

/** Names the src/core barrel re-exports from Business-owned files; pass barrel text to test samples. */
export function businessBarrelNames(
  text = readFileSync(path.join(ROOT, "src/core/index.ts"), "utf8"),
): Set<string> {
  const names = new Set<string>();
  for (const imp of collectImports(text)) {
    const target = resolveSpecifier("src/core/index.ts", imp.specifier);
    if (!target || !isBusinessOwned(target)) continue;
    // Plain imports stay internal to the barrel; only export-from statements are public.
    for (const n of imp.exports) names.add(n);
    if (imp.star) for (const n of exportedNames(target)) names.add(n);
  }
  return names;
}

export interface Violation {
  file: string;
  name: string;
  reason: string;
}

const EXEMPT = new Set(["src/modules/built-in.ts", "src/core/index.ts"]);

/** Scan one file's text; `rel` is its repo-relative path. */
export function scanSource(rel: string, text: string, barrelNames: Set<string>): Violation[] {
  const out: Violation[] = [];
  const fromBusiness = isBusinessOwned(rel) || EXEMPT.has(rel);
  const inModules = rel.startsWith("src/modules/");
  const inCore = rel.startsWith("src/core/");
  for (const imp of collectImports(text)) {
    const target = resolveSpecifier(rel, imp.specifier);
    if (!target) continue;
    if (!fromBusiness) {
      if (isBusinessOwned(target)) {
        out.push({ file: rel, name: imp.specifier, reason: "imports a Business-owned file" });
      } else if (target === "src/core" || target === "src/core/index") {
        if (imp.whole) {
          out.push({
            file: rel,
            name: "*",
            reason: "imports the whole src/core barrel, so Business names cannot be checked",
          });
        }
        for (const n of imp.names) {
          if (barrelNames.has(n))
            out.push({ file: rel, name: n, reason: "imports a Business name through src/core" });
        }
      }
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
    "no non-Business file imports Business code",
    () => {
      const barrel = businessBarrelNames();
      expect(barrel.size).toBeGreaterThan(20);
      expect(barrel.has("computeTotals")).toBe(true);
      const violations = walk("src").flatMap((rel) =>
        scanSource(rel, readFileSync(path.join(ROOT, rel), "utf8"), barrel),
      );
      expect(violations.map((v) => `${v.file}: ${v.name} (${v.reason})`)).toEqual([]);
    },
    TEST_TIMEOUT,
  );
});

describe("module boundary: scanner proves it can fail", () => {
  const barrel = new Set(["computeTotals", "InvoiceRow"]);

  it("flags a direct import of a Business file", () => {
    const v = scanSource(
      "src/pages/RegisterPage.tsx",
      `import { InvoicesPage } from "./business/InvoicesPage";`,
      barrel,
    );
    expect(v).toHaveLength(1);
    expect(v[0].name).toBe("./business/InvoicesPage");
  });

  it("flags a Business core file imported directly", () => {
    const v = scanSource(
      "src/core/agent-loop.ts",
      `import { x } from "./business/agent-business-tools";`,
      barrel,
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag core files that only look like Business files", () => {
    expect(
      scanSource(
        "src/core/statement-import.ts",
        `import { createStatementsRepo } from "./repositories/statements";\nimport { r } from "./repositories/recurring-bills";`,
        barrel,
      ),
    ).toEqual([]);
  });

  it("flags Business names imported through the barrel, and lists each name", () => {
    const v = scanSource(
      "src/pages/DashboardPage.tsx",
      `import { computeTotals, type InvoiceRow, getLedger as g } from "../core";`,
      barrel,
    );
    expect(v.map((x) => x.name)).toEqual(["computeTotals", "InvoiceRow"]);
    expect(v[0].file).toBe("src/pages/DashboardPage.tsx");
  });

  it("passes a clean file", () => {
    expect(
      scanSource(
        "src/pages/DashboardPage.tsx",
        `import { createRepositories } from "../core";\nimport React from "react";`,
        barrel,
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
      const v = scanSource("src/pages/DashboardPage.tsx", code, barrel);
      expect(
        v.map((x) => x.name),
        form,
      ).toEqual(["*"]);
    }
  });

  it("flags a Business name reached through an import type with a qualifier", () => {
    const v = scanSource(
      "src/pages/DashboardPage.tsx",
      `type T = import("../core").computeTotals; type U = import("../core").getLedger;`,
      barrel,
    );
    expect(v.map((x) => x.name)).toEqual(["computeTotals"]);
  });

  it("flags a direct Business import type and an extension-bearing specifier", () => {
    expect(
      scanSource(
        "src/shell/Sidebar.tsx",
        `type T = import("../pages/business/InvoicesPage").InvoicesPage;`,
        barrel,
      ),
    ).toHaveLength(1);
    expect(
      scanSource(
        "src/core/ledger.ts",
        `import { x } from "./business/agent-business-tools.ts";`,
        barrel,
      ),
    ).toHaveLength(1);
  });

  it("collects barrel names from named re-exports, aliases and export star", () => {
    const names = businessBarrelNames(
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

  it("lets installed.ts and Business files import Business code", () => {
    expect(
      scanSource("src/modules/built-in.ts", `import { m } from "./business";`, barrel),
    ).toEqual([]);
    expect(
      scanSource(
        "src/pages/business/InvoicesPage.tsx",
        `import { computeTotals } from "../../core";`,
        barrel,
      ),
    ).toEqual([]);
  });

  it("flags a runtime src/shell import from a module, but not a type import", () => {
    const rt = scanSource(
      "src/modules/registry.ts",
      `import { PAGES } from "../shell/pages";`,
      barrel,
    );
    expect(rt).toHaveLength(1);
    expect(
      scanSource(
        "src/modules/registry.ts",
        `import type { PageDef } from "../shell/pages";`,
        barrel,
      ),
    ).toEqual([]);
    expect(
      scanSource(
        "src/modules/registry.ts",
        `import { type PageDef } from "../shell/pages";`,
        barrel,
      ),
    ).toEqual([]);
  });

  it("flags src/core importing src/modules", () => {
    const v = scanSource(
      "src/core/ledger.ts",
      `import type { AppModule } from "../modules/types";`,
      barrel,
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
    ["src/pages/business/InvoicesPage.tsx", "../../core/ledger"],
    ["src/modules/built-in.ts", "../core/ledger"],
    ["src/pages/RegisterPage.tsx", "./business/InvoicesPage"],
    ["src/shell/Sidebar.tsx", "../pages/business/InvoicesPage"],
    ["src/core/agent-loop.ts", "./business/agent-business-tools"],
    ["src/core/repositories/ledger.ts", "../business/invoices"],
    ["src/core/repositories/ledger.ts", "../business"],
    ["src/core/adapters/rust-sqlite.ts", "../business/repositories/invoices"],
    ["src/core/ledger.ts", "../invoice-files"],
    ["src/core/agent-loop.ts", "./business/agent-business-tools.ts"],
  ])("reports %s importing %s", async (file, spec) => {
    expect((await reports(file, spec)).length).toBeGreaterThan(0);
  });

  it.each([
    ["src/pages/DashboardPage.tsx", "../core"],
    ["src/modules/built-in.ts", "./business"],
    ["src/core/statement-import.ts", "./repositories/statements"],
    ["src/core/statement-import.ts", "./repositories/recurring-bills"],
    ["src/core/index.ts", "./business"],
    ["src/core/repositories/ledger.ts", "./statements"],
    ["src/core/privacy/data-broker-send.ts", "../db"],
    ["src/core/business/invoices.ts", "../db"],
    ["src/core/business/invoices.ts", "./repositories/invoices"],
  ])("reports nothing for %s importing %s", async (file, spec) => {
    expect(await reports(file, spec)).toEqual([]);
  });

  it("points Business-import reports at src/modules/", async () => {
    const msgs = await reports("src/pages/RegisterPage.tsx", "./business/InvoicesPage");
    expect(msgs.join(" ")).toContain("src/modules/");
  });

  it(
    "covers every Business-owned file on disk from a page, a top-level core file and a nested core file",
    async () => {
      const files = walk("src").filter((f) => isBusinessOwned(f));
      expect(files.length).toBeGreaterThan(50);
      const importers = [
        "src/pages/RegisterPage.tsx",
        "src/core/ledger.ts",
        "src/core/repositories/ledger.ts",
      ];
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
          if (!(deepCore ? msgs.length > 0 : msgs.some((m) => m.includes("src/modules/"))))
            missed.push(`${importer} -> ${spec}`);
        }
      }
      expect(missed).toEqual([]);
    },
    TEST_TIMEOUT,
  );
});

// ---- Investments module: a separate isolation check (src/modules/README.md) -------------

/** Files allowed to import Investments module code from outside it. */
const INVESTMENTS_IMPORTERS = new Set(["src/modules/built-in.ts", "src/pages/RegisterPage.tsx"]);

function isInvestmentsFile(rel: string): boolean {
  const p = rel.replace(/\\/g, "/").replace(/\.(tsx?|css)$/, "");
  return p === "src/modules/investments" || p.startsWith("src/modules/investments/");
}

/** Imports of Investments module code from a file outside it and not a named importer. */
export function scanInvestments(rel: string, text: string): Violation[] {
  if (isInvestmentsFile(rel) || INVESTMENTS_IMPORTERS.has(rel)) return [];
  const out: Violation[] = [];
  for (const imp of collectImports(text)) {
    const target = resolveSpecifier(rel, imp.specifier);
    if (target !== null && isInvestmentsFile(target)) {
      out.push({ file: rel, name: imp.specifier, reason: "imports Investments module code" });
    }
  }
  return out;
}

describe("module boundary: Investments module", () => {
  it("is imported only by installed.ts and RegisterPage.tsx", () => {
    const violations = walk("src").flatMap((rel) =>
      scanInvestments(rel, readFileSync(path.join(ROOT, rel), "utf8")),
    );
    expect(violations.map((v) => `${v.file}: ${v.name}`)).toEqual([]);
  });

  it("flags another page importing the module, and lets the named importers through", () => {
    expect(
      scanInvestments(
        "src/pages/DashboardPage.tsx",
        `import { x } from "../modules/investments/data";`,
      ),
    ).toHaveLength(1);
    expect(
      scanInvestments(
        "src/modules/registry.ts",
        `import { investmentsModule } from "./investments";`,
      ),
    ).toHaveLength(1);
    expect(
      scanInvestments(
        "src/pages/RegisterPage.tsx",
        `import { x } from "../modules/investments/data";`,
      ),
    ).toEqual([]);
    expect(
      scanInvestments("src/modules/built-in.ts", `import { m } from "./investments";`),
    ).toEqual([]);
  });

  it("does not let the module import Business code", () => {
    const v = scanSource(
      "src/modules/investments/data.ts",
      `import { x } from "../business/pages";`,
      new Set(),
    );
    expect(v).toHaveLength(1);
  });

  describe("ESLint", () => {
    const eslint = new ESLint({
      cwd: ROOT,
      overrideConfigFile: path.join(ROOT, "eslint.config.js"),
    });

    async function reports(filePath: string, specifier: string): Promise<string[]> {
      const code = `import * as x from "${specifier}";\nexport { x };\n`;
      const [res] = await eslint.lintText(code, { filePath: path.join(ROOT, filePath) });
      return res.messages.filter((m) => m.ruleId === "no-restricted-imports").map((m) => m.message);
    }

    it.each([
      ["src/pages/DashboardPage.tsx", "../modules/investments/data"],
      ["src/shell/Sidebar.tsx", "../modules/investments"],
      ["src/modules/registry.ts", "./investments"],
      ["src/modules/investments/data.ts", "../../core/ledger"],
      ["src/modules/investments/data.ts", "../business/pages"],
    ])("reports %s importing %s", async (file, spec) => {
      expect((await reports(file, spec)).length).toBeGreaterThan(0);
    });

    it.each([
      ["src/pages/RegisterPage.tsx", "../modules/investments/data"],
      ["src/modules/built-in.ts", "./investments"],
      ["src/modules/investments/index.tsx", "./data"],
      ["src/modules/investments/data.ts", "../../core"],
    ])("reports nothing for %s importing %s", async (file, spec) => {
      expect(await reports(file, spec)).toEqual([]);
    });
  });
});
