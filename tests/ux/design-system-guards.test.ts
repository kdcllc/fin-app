import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = join(ROOT, "src");

export const COLOUR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
export const INLINE_STYLE = /style=\{\{/;
export const LUCIDE_NAMESPACE = /import\s+\*\s+as\s+\w+\s+from\s+["']lucide-react["']/;
export const CORE_DEEP_IMPORT = /(?:from\s+|import\s*\(?\s*)["'](?:\.\.?\/)+core\/[^"']+["']/;
export const CSS_IMPORT = /@import\s+(?:url\()?["']([^"']+)["']/g;

/** SC1 carve-out: chart palette and PDF output need literal colours. */
const COLOUR_ALLOWED = new Set(["src/pages/report-charts.ts", "src/pages/ReportsPage.tsx"]);

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(full);
  }
  return out;
}

const rel = (f: string) => relative(ROOT, f).split("\\").join("/");

/** Returns `file:line: text` for each line of `text` matching `re`. */
export function findLines(text: string, re: RegExp, file = "<memory>"): string[] {
  return text
    .split("\n")
    .flatMap((line, i) => (re.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
}

function scan(files: string[], re: RegExp): string[] {
  return files.flatMap((f) => findLines(readFileSync(f, "utf8"), re, rel(f)));
}

/** Lists `@import` targets of a stylesheet that are missing on disk. */
export function missingImports(cssPath: string, css: string, exists = existsSync): string[] {
  const missing: string[] = [];
  for (const m of css.matchAll(CSS_IMPORT)) {
    if (!exists(resolve(dirname(cssPath), m[1]))) missing.push(m[1]);
  }
  return missing;
}

/** Lists page stylesheets whose basename is not imported by the index. */
export function unimportedPages(pageFiles: string[], indexCss: string): string[] {
  const imported = [...indexCss.matchAll(CSS_IMPORT)].map((m) => m[1]);
  return pageFiles.filter((f) => !imported.some((i) => i.endsWith(`pages/${f}`)));
}

const tsxFiles = walk(SRC, [".tsx"]);
const cssFiles = walk(join(SRC, "styles"), [".css"]);
const appCss = join(SRC, "App.css");

describe("design-system guards (source scan)", () => {
  it("scans a non-trivial set of files (guards are not vacuous)", () => {
    expect(tsxFiles.length).toBeGreaterThan(20);
    expect(cssFiles.length).toBeGreaterThan(10);
  });

  it("has no colour literals outside tokens.css and the SC1 chart/PDF carve-out", () => {
    const files = [
      ...cssFiles.filter((f) => rel(f) !== "src/styles/tokens.css"),
      ...tsxFiles.filter((f) => !COLOUR_ALLOWED.has(rel(f))),
    ];
    expect(scan(files, COLOUR_LITERAL)).toEqual([]);
  });

  it("keeps the colour carve-out limited to files that exist", () => {
    for (const f of COLOUR_ALLOWED) expect(existsSync(join(ROOT, f))).toBe(true);
  });

  it("has no inline style props in tsx", () => {
    expect(scan(tsxFiles, INLINE_STYLE)).toEqual([]);
  });

  it("has no namespace imports from lucide-react", () => {
    const all = [...tsxFiles, ...walk(SRC, [".ts"])];
    expect(scan(all, LUCIDE_NAMESPACE)).toEqual([]);
  });

  it("imports core only through the barrel in pages, shell and components", () => {
    const files = ["pages", "shell", "components"].flatMap((d) =>
      walk(join(SRC, d), [".ts", ".tsx"]),
    );
    expect(files.length).toBeGreaterThan(20);
    expect(scan(files, CORE_DEEP_IMPORT)).toEqual([]);
  });

  it("has an App.css whose @import targets all exist", () => {
    const css = readFileSync(appCss, "utf8");
    expect([...css.matchAll(CSS_IMPORT)].length).toBeGreaterThan(5);
    expect(missingImports(appCss, css)).toEqual([]);
  });

  it("imports every src/styles/pages/*.css from App.css", () => {
    const pages = readdirSync(join(SRC, "styles/pages")).filter((f) => f.endsWith(".css"));
    expect(pages.length).toBeGreaterThan(5);
    expect(unimportedPages(pages, readFileSync(appCss, "utf8"))).toEqual([]);
  });
});

describe("design-system guard matchers", () => {
  it.each([
    ["hex6", "color: #1a2b3c;"],
    ["hex3", "border: 1px solid #fff;"],
    ["hex8", "fill: #11223344;"],
    ["rgb", "background: rgb(1, 2, 3);"],
    ["rgba", "background: rgba(1, 2, 3, 0.5);"],
    ["hsl", "color: hsl(10 20% 30%);"],
    ["hsla", "color: hsla(10, 20%, 30%, 1);"],
  ])("detects a %s colour literal", (_n, sample) => {
    expect(findLines(`a\n${sample}\n`, COLOUR_LITERAL, "x.css")).toEqual([`x.css:2: ${sample}`]);
  });

  it("does not flag token references or ids as colour literals", () => {
    expect(findLines('color: var(--text); href="#main"; x: #zzz', COLOUR_LITERAL)).toEqual([]);
  });

  it("detects an inline style prop", () => {
    expect(findLines('<div style={{ color: "red" }} />', INLINE_STYLE)).toHaveLength(1);
    expect(findLines("<div className={x} />", INLINE_STYLE)).toEqual([]);
  });

  it("detects a lucide-react namespace import but not named imports", () => {
    expect(findLines('import * as Icons from "lucide-react";', LUCIDE_NAMESPACE)).toHaveLength(1);
    expect(findLines('import { Plus } from "lucide-react";', LUCIDE_NAMESPACE)).toEqual([]);
  });

  it("detects a deep core import but not the barrel", () => {
    expect(findLines('import { x } from "../core/ledger";', CORE_DEEP_IMPORT)).toHaveLength(1);
    expect(findLines('import { x } from "../../core/db";', CORE_DEEP_IMPORT)).toHaveLength(1);
    expect(findLines('import { x } from "../core";', CORE_DEEP_IMPORT)).toEqual([]);
    expect(findLines('import "../core";', CORE_DEEP_IMPORT)).toEqual([]);
    expect(findLines('const m = import("../core");', CORE_DEEP_IMPORT)).toEqual([]);
    expect(findLines('import { x } from "./core-utils";', CORE_DEEP_IMPORT)).toEqual([]);
  });

  it("detects a side-effect deep core import", () => {
    expect(findLines('import "../core/ledger";', CORE_DEEP_IMPORT)).toHaveLength(1);
  });

  it("detects a dynamic deep core import", () => {
    expect(findLines('const m = await import("../../core/db");', CORE_DEEP_IMPORT)).toHaveLength(1);
  });

  it("detects an @import pointing at a missing file", () => {
    const css = '@import "./styles/a.css";\n@import "./styles/gone.css";';
    const exists = (p: string) => p.endsWith("a.css");
    expect(missingImports("/r/App.css", css, exists)).toEqual(["./styles/gone.css"]);
    expect(missingImports("/r/App.css", '@import "./styles/a.css";', exists)).toEqual([]);
  });

  it("detects a page stylesheet that App.css does not import", () => {
    const index = '@import "./styles/pages/a.css";';
    expect(unimportedPages(["a.css", "orphan.css"], index)).toEqual(["orphan.css"]);
    expect(unimportedPages(["a.css"], index)).toEqual([]);
  });
});
