import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "../../src");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

/** Money text formatters whose output would bypass <Money> (and its tabular digits). */
const RAW_MONEY_FORMAT = /\bformat(?:Cents|Money|Currency)\s*\(/;

const FILES = [
  "pages/DashboardPage.tsx",
  "pages/ProposalsPage.tsx",
  ...readdirSync(join(SRC, "pages/proposals"))
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => `pages/proposals/${f}`),
];

describe("money uses tabular digits on Dashboard and Proposals", () => {
  it(".ui-money sets tabular-nums", () => {
    expect(read("styles/components.css")).toMatch(
      /\.ui-money\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    );
  });

  it.each(FILES)("%s renders amounts through <Money>, never a raw formatter", (file) => {
    const source = read(file);
    expect(source).not.toMatch(RAW_MONEY_FORMAT);
  });

  it("Dashboard and the proposal item table do render <Money>", () => {
    expect(read("pages/DashboardPage.tsx")).toContain("<Money");
    expect(read("pages/proposals/ItemTable.tsx")).toContain("<Money");
  });
});
