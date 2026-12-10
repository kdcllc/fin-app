/**
 * Adoption guard: every date field in the UI goes through the themed
 * `DateInput` component, never a native `type="date"` input (audit rows
 * 05#13, 06#3-6, 07#3-5, 09#1-2, 10#2).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = join(ROOT, "src");

/** Matches `type="date"`, `type='date'` and `type={"date"}` JSX attributes. */
const NATIVE_DATE = /\btype\s*=\s*(?:\{\s*)?["'`]date["'`]/;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

function findNativeDateInputs(text: string, file: string): string[] {
  return text
    .split("\n")
    .flatMap((line, i) => (NATIVE_DATE.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
}

describe("DateInput adoption", () => {
  it("scanner true positive: flags native date inputs in every attribute spelling", () => {
    for (const sample of [
      '<input type="date" value={v} />',
      "<input type='date' />",
      '<TextInput type={"date"} />',
      '<input\n  type = "date"\n/>',
    ]) {
      expect(findNativeDateInputs(sample, "sample.tsx").length).toBeGreaterThan(0);
    }
  });

  it("scanner true negative: ignores other input types and DateInput usage", () => {
    const clean = [
      '<input type="text" />',
      '<TextInput type="search" />',
      "<DateInput value={d} onChange={set} />",
      '<input type="datetime-local" />',
    ].join("\n");
    expect(findNativeDateInputs(clean, "sample.tsx")).toEqual([]);
  });

  it("finds src tsx files to scan, including DateInput itself", () => {
    const files = walk(SRC).map((f) => relative(ROOT, f).split("\\").join("/"));
    expect(files.length).toBeGreaterThan(20);
    expect(files).toContain("src/components/DateInput.tsx");
    expect(files).toContain("src/pages/RegisterPage.tsx");
  });

  it('no src/**/*.tsx uses a native type="date" input', () => {
    const offenders = walk(SRC).flatMap((f) =>
      findNativeDateInputs(readFileSync(f, "utf8"), relative(ROOT, f).split("\\").join("/")),
    );
    expect(offenders).toEqual([]);
  });
});
