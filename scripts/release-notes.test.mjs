// Tests for scripts/release-notes.mjs and the real CHANGELOG.md.
// Run: node --test scripts/release-notes.test.mjs (Node's built-in runner, no npm packages).
// Paths resolve from this file, so the tests run from any cwd. Tests write only to temp dirs.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { extractSection, listVersions, parseChangelog } from "./release-notes.mjs";

const SCRIPT = fileURLToPath(new URL("./release-notes.mjs", import.meta.url));
const REAL_CHANGELOG = fileURLToPath(new URL("../CHANGELOG.md", import.meta.url));

const SAMPLE = [
  "# Changelog",
  "",
  "Intro text that belongs to no section.",
  "",
  "## [1.2.0] - 2026-03-04",
  "",
  "### What's new",
  "",
  "#### Big feature",
  "- first item",
  "",
  "#### Second feature",
  "- second item",
  "",
  "",
  "## [1.1.0-beta.2] - 2026-02-01",
  "",
  "- beta note",
  "",
  "## [1.0.1]",
  "",
  "- no date here",
  "",
  "## [1.0.0] - 2026-01-01",
  "",
  "",
  "## [0.9.0] - 2025-12-31",
  "- oldest",
  "",
].join("\n");

const BODY_120 = [
  "### What's new",
  "",
  "#### Big feature",
  "- first item",
  "",
  "#### Second feature",
  "- second item",
].join("\n");

/** Compare two X.Y.Z strings numerically; negative when a < b. */
function compareSemver(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

describe("parseChangelog", () => {
  test("returns sections in file order with versions and dates", () => {
    const sections = parseChangelog(SAMPLE);
    assert.deepEqual(
      sections.map((s) => s.version),
      ["1.2.0", "1.1.0-beta.2", "1.0.1", "1.0.0", "0.9.0"],
    );
    assert.deepEqual(
      sections.map((s) => s.date),
      ["2026-03-04", "2026-02-01", null, "2026-01-01", "2025-12-31"],
    );
  });

  test("date is null when the heading has none", () => {
    const [s] = parseChangelog("## [2.0.0]\n- x\n");
    assert.equal(s.version, "2.0.0");
    assert.equal(s.date, null);
    assert.equal(s.body, "- x");
  });

  test("trims leading and trailing blank lines from the body but keeps inner ones", () => {
    const sections = parseChangelog(SAMPLE);
    assert.equal(sections[0].body, BODY_120);
    assert.equal(sections[2].body, "- no date here");
    assert.equal(sections[4].body, "- oldest");
  });

  test("an empty section has an empty body", () => {
    const s = parseChangelog(SAMPLE).find((x) => x.version === "1.0.0");
    assert.ok(s, "precondition: 1.0.0 section parsed");
    assert.equal(s.body, "");
  });

  test("#### subsections stay inside their section", () => {
    const sections = parseChangelog(SAMPLE);
    assert.equal(sections.length, 5);
    assert.match(sections[0].body, /#### Big feature/);
    assert.match(sections[0].body, /#### Second feature\n- second item$/);
    assert.ok(!sections[1].body.includes("####"));
  });

  test("text before the first section and non-version ## headings are not sections", () => {
    const text =
      "# T\nintro\n## [1.0.0] - 2026-01-01\n- a\n## Notes\n- not a release\n## [0.1.0] - 2025-01-01\n- b\n";
    const sections = parseChangelog(text);
    assert.deepEqual(
      sections.map((s) => [s.version, s.body]),
      [
        ["1.0.0", "- a"],
        ["0.1.0", "- b"],
      ],
    );
  });

  test("CRLF input parses the same as LF input, with no carriage returns left", () => {
    const crlf = SAMPLE.replace(/\n/g, "\r\n");
    assert.ok(crlf.includes("\r\n"), "precondition: input has CRLF line endings");
    const sections = parseChangelog(crlf);
    assert.deepEqual(sections, parseChangelog(SAMPLE));
    assert.equal(sections[0].body, BODY_120);
    for (const s of sections) assert.ok(!s.body.includes("\r"), `no CR in ${s.version}`);
  });

  test("a duplicate version throws", () => {
    const text = "## [1.0.0] - 2026-01-01\n- a\n## [1.0.0] - 2026-01-02\n- b\n";
    assert.throws(() => parseChangelog(text), /duplicate changelog section for version 1\.0\.0/);
  });

  test("an empty changelog has no sections", () => {
    assert.deepEqual(parseChangelog(""), []);
    assert.deepEqual(listVersions("# Changelog\n\nnothing yet\n"), []);
  });
});

describe("extractSection", () => {
  test("returns the body of a present version", () => {
    assert.equal(extractSection(SAMPLE, "1.2.0"), BODY_120);
    assert.equal(extractSection(SAMPLE, "0.9.0"), "- oldest");
  });

  test("returns null for an absent version", () => {
    assert.equal(extractSection(SAMPLE, "3.0.0"), null);
    assert.equal(extractSection("", "1.0.0"), null);
  });

  test("accepts a leading v", () => {
    assert.equal(extractSection(SAMPLE, "v1.2.0"), BODY_120);
    assert.equal(extractSection(SAMPLE, "v9.9.9"), null);
  });

  test("finds a prerelease version", () => {
    assert.equal(extractSection(SAMPLE, "1.1.0-beta.2"), "- beta note");
    assert.equal(extractSection(SAMPLE, "1.1.0"), null);
  });

  test("returns an empty string for an empty section", () => {
    assert.equal(extractSection(SAMPLE, "1.0.0"), "");
  });

  test("works on CRLF input", () => {
    assert.equal(extractSection(SAMPLE.replace(/\n/g, "\r\n"), "1.0.1"), "- no date here");
  });
});

describe("listVersions", () => {
  test("lists versions in file order", () => {
    assert.deepEqual(listVersions(SAMPLE), ["1.2.0", "1.1.0-beta.2", "1.0.1", "1.0.0", "0.9.0"]);
  });
});

describe("CLI", () => {
  /** @type {string} */
  let dir;
  /** @type {string} */
  let changelog;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "release-notes-test-"));
    changelog = join(dir, "CHANGELOG.md");
    writeFileSync(changelog, SAMPLE);
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Run the script with cwd set to the temp dir. */
  function run(...args) {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(r.error, undefined, "spawn succeeded");
    return r;
  }

  test("extract prints the body and exits 0", () => {
    const r = run("extract", "--version", "1.2.0", "--changelog", changelog);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${BODY_120}\n`);
    assert.ok(!r.stdout.includes("## ["), "heading is not printed");
  });

  test("extract accepts a v prefix and defaults to CHANGELOG.md in the cwd", () => {
    const r = run("extract", "--version", "v1.1.0-beta.2");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "- beta note\n");
  });

  test("extract --out writes the body to the file and nothing to stdout", () => {
    const out = join(dir, "notes.md");
    assert.ok(!existsSync(out), "precondition: output file does not exist yet");
    const r = run("extract", "--version", "0.9.0", "--changelog", changelog, "--out", out);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal(readFileSync(out, "utf8"), "- oldest\n");
  });

  test("extract of an absent version exits 3 with empty stdout", () => {
    const r = run("extract", "--version", "3.0.0", "--changelog", changelog);
    assert.equal(r.status, 3);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /no section for 3\.0\.0/);
  });

  test("extract of an empty section exits 3 with empty stdout", () => {
    const r = run("extract", "--version", "1.0.0", "--changelog", changelog);
    assert.equal(r.status, 3);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /empty section for 1\.0\.0/);
  });

  test("check of a present version exits 0 with no ::error::", () => {
    const r = run("check", "--version", "1.2.0", "--changelog", changelog);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes("::error::"));
  });

  test("check of an absent version exits 1 with a ::error:: line", () => {
    const r = run("check", "--version", "v3.0.0", "--changelog", changelog);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^::error::CHANGELOG\.md has no section for 3\.0\.0/m);
  });

  test("check of an empty section exits 1 with a ::error:: line", () => {
    const r = run("check", "--version", "1.0.0", "--changelog", changelog);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /::error::.*1\.0\.0/);
  });

  test("list prints one version per line in file order", () => {
    const r = run("list", "--changelog", changelog);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "1.2.0\n1.1.0-beta.2\n1.0.1\n1.0.0\n0.9.0\n");
  });

  test("an unknown command exits 2 with usage", () => {
    const r = run("publish", "--version", "1.2.0", "--changelog", changelog);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /unknown command: publish/);
    assert.match(r.stderr, /usage:/);
  });

  test("a missing command exits 2", () => {
    const r = run();
    assert.equal(r.status, 2);
    assert.match(r.stderr, /missing command/);
  });

  test("a missing --version or unknown option exits 2", () => {
    assert.equal(run("extract", "--changelog", changelog).status, 2);
    assert.equal(run("check", "--version").status, 2);
    assert.equal(run("list", "--version", "1.2.0", "--changelog", changelog).status, 2);
  });

  test("an unreadable changelog exits 2 for every command", () => {
    const missing = join(dir, "does-not-exist.md");
    for (const args of [
      ["extract", "--version", "1.2.0"],
      ["check", "--version", "1.2.0"],
      ["list"],
    ]) {
      const r = run(...args, "--changelog", missing);
      assert.equal(r.status, 2, `${args[0]} exit code`);
      assert.equal(r.stdout, "", `${args[0]} stdout`);
      assert.match(r.stderr, /cannot read/);
    }
  });

  test("a changelog with a duplicate version exits 2", () => {
    const dup = join(dir, "dup.md");
    writeFileSync(dup, "## [1.0.0] - 2026-01-01\n- a\n## [1.0.0]\n- b\n");
    const r = run("extract", "--version", "1.0.0", "--changelog", dup);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /invalid changelog/);
  });

  test("a CRLF changelog extracts without carriage returns", () => {
    const crlf = join(dir, "crlf.md");
    writeFileSync(crlf, SAMPLE.replace(/\n/g, "\r\n"));
    const r = run("extract", "--version", "1.2.0", "--changelog", crlf);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${BODY_120}\n`);
  });
});

describe("real CHANGELOG.md", () => {
  const text = readFileSync(REAL_CHANGELOG, "utf8");
  const sections = parseChangelog(text);
  const released = [
    "0.2.0",
    "0.3.0",
    "0.4.0",
    "0.5.0",
    "0.5.1",
    "0.6.0",
    "0.7.0",
    "0.8.0",
    "0.9.0",
    "0.9.1",
    "0.9.2",
    "0.10.0",
    "0.11.0",
    "0.12.0",
    "0.13.0",
    "0.14.0",
  ];

  test("has at least 16 version sections", () => {
    assert.ok(sections.length >= 16, `found ${sections.length}`);
  });

  test("has a section for every released version 0.2.0 to 0.14.0", () => {
    const versions = new Set(sections.map((s) => s.version));
    for (const v of released) assert.ok(versions.has(v), `missing ${v}`);
  });

  test("versions are in descending semver order", () => {
    for (let i = 1; i < sections.length; i++) {
      const prev = sections[i - 1].version;
      const cur = sections[i].version;
      assert.ok(compareSemver(prev, cur) > 0, `${prev} should be above ${cur}`);
    }
  });

  test("every section has an ISO date and a non-empty body", () => {
    for (const s of sections) {
      assert.match(s.date ?? "", /^\d{4}-\d{2}-\d{2}$/, `${s.version} date`);
      assert.ok(s.body.trim().length > 0, `${s.version} body is empty`);
    }
  });

  test("extract works for each released version on the real file", () => {
    for (const v of released) {
      const body = extractSection(text, `v${v}`);
      assert.ok(body && body.length > 0, `${v} extract`);
    }
  });
});
