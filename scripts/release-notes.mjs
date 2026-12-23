#!/usr/bin/env node
// Read release notes from CHANGELOG.md (one `## [X.Y.Z] - YYYY-MM-DD` section per version).
// Usage: node scripts/release-notes.mjs extract --version <v> [--changelog <path>] [--out <path>]
//        node scripts/release-notes.mjs check   --version <v> [--changelog <path>]
//        node scripts/release-notes.mjs list    [--changelog <path>]
//   extract  print the section body (no heading) to stdout or --out; exit 3 if absent or empty
//   check    exit 0 if the section exists and is non-empty, else a `::error::` line and exit 1
//   list     print one version per line, in file order
// A leading `v` on --version is accepted. --changelog defaults to CHANGELOG.md in the cwd.
// Exit codes: 0 ok, 1 check failed, 2 usage / unreadable or invalid changelog, 3 section absent.
// Also importable: parseChangelog, extractSection, listVersions (no side effects on import).
// Node >= 20, no npm deps. Changelog text is data: it is never evaluated or passed to a shell.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXIT_OK = 0;
const EXIT_CHECK_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_ABSENT = 3;

const HEADING = /^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\](?: - (\d{4}-\d{2}-\d{2}))?\s*$/;

const USAGE = [
  "usage: node scripts/release-notes.mjs extract --version <v> [--changelog <path>] [--out <path>]",
  "       node scripts/release-notes.mjs check --version <v> [--changelog <path>]",
  "       node scripts/release-notes.mjs list [--changelog <path>]",
].join("\n");

/**
 * @typedef {object} ChangelogSection
 * @property {string} version  version from the heading, e.g. "0.14.0"
 * @property {string | null} date  ISO date from the heading, or null when absent
 * @property {string} body  text under the heading, without leading/trailing blank lines
 */

/**
 * Drop whitespace-only lines from both ends of a list of lines.
 * @param {string[]} lines
 * @returns {string}
 */
function trimBlankLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start++;
  while (end > start && lines[end - 1].trim() === "") end--;
  return lines.slice(start, end).join("\n");
}

/**
 * Parse a changelog into its version sections, in file order.
 * A section starts at a `## [X.Y.Z]` heading (optional ` - YYYY-MM-DD`) and ends before
 * the next `## ` line or end of file.
 * @param {string} text  changelog contents (LF or CRLF line endings)
 * @returns {ChangelogSection[]}
 * @throws {Error} when the same version heading appears twice
 */
export function parseChangelog(text) {
  const normalised = String(text).replace(/\r\n/g, "\n");
  const lines = normalised.split("\n");
  /** @type {ChangelogSection[]} */
  const sections = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {{ version: string, date: string | null, lines: string[] } | null} */
  let current = null;

  const close = () => {
    if (current) {
      sections.push({
        version: current.version,
        date: current.date,
        body: trimBlankLines(current.lines),
      });
      current = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith("## ")) {
      close();
      const m = HEADING.exec(line);
      if (m) {
        const version = m[1];
        if (seen.has(version)) {
          throw new Error(`duplicate changelog section for version ${version}`);
        }
        seen.add(version);
        current = { version, date: m[2] ?? null, lines: [] };
      }
    } else if (current) {
      current.lines.push(line);
    }
  }
  close();
  return sections;
}

/**
 * Strip one leading `v` from a version string (`v0.14.0` -> `0.14.0`).
 * @param {string} version
 * @returns {string}
 */
function normaliseVersion(version) {
  const v = String(version).trim();
  return v.startsWith("v") ? v.slice(1) : v;
}

/**
 * Return the trimmed body of one version's section, or null when the version is absent.
 * An empty section returns "".
 * @param {string} text  changelog contents
 * @param {string} version  e.g. "0.14.0" or "v0.14.0"
 * @returns {string | null}
 */
export function extractSection(text, version) {
  const wanted = normaliseVersion(version);
  const section = parseChangelog(text).find((s) => s.version === wanted);
  return section ? section.body : null;
}

/**
 * List the versions that have a section, in file order.
 * @param {string} text  changelog contents
 * @returns {string[]}
 */
export function listVersions(text) {
  return parseChangelog(text).map((s) => s.version);
}

/**
 * Escape a value for a GitHub Actions workflow command, so it stays on one line.
 * @param {string} s
 * @returns {string}
 */
function escapeWorkflowData(s) {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/**
 * @param {string} msg
 * @returns {number}
 */
function usage(msg) {
  console.error(`release-notes: ${msg}`);
  console.error(USAGE);
  return EXIT_USAGE;
}

/** Options each command accepts. */
const COMMAND_OPTIONS = {
  extract: ["--version", "--changelog", "--out"],
  check: ["--version", "--changelog"],
  list: ["--changelog"],
};

/**
 * Run the CLI.
 * @param {string[]} argv  arguments after the script path
 * @returns {number} exit code
 */
function main(argv) {
  const [command, ...rest] = argv;
  if (command === undefined || !Object.hasOwn(COMMAND_OPTIONS, command)) {
    return usage(command === undefined ? "missing command" : `unknown command: ${command}`);
  }
  const allowed = COMMAND_OPTIONS[/** @type {keyof typeof COMMAND_OPTIONS} */ (command)];

  /** @type {Record<string, string>} */
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!allowed.includes(a)) return usage(`unknown argument for ${command}: ${a}`);
    const v = rest[++i];
    if (v === undefined || v === "") return usage(`${a} needs a value`);
    opts[a.slice(2)] = v;
  }
  if (command !== "list" && opts.version === undefined) {
    return usage(`${command} needs --version <v>`);
  }

  const changelogPath = resolve(process.cwd(), opts.changelog ?? "CHANGELOG.md");
  let text;
  try {
    text = readFileSync(changelogPath, "utf8");
  } catch (e) {
    console.error(
      `release-notes: cannot read ${changelogPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return EXIT_USAGE;
  }

  /** @type {ChangelogSection[]} */
  let sections;
  try {
    sections = parseChangelog(text);
  } catch (e) {
    console.error(
      `release-notes: invalid changelog ${changelogPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return EXIT_USAGE;
  }

  if (command === "list") {
    for (const s of sections) console.log(s.version);
    return EXIT_OK;
  }

  const version = normaliseVersion(opts.version);
  const body = sections.find((s) => s.version === version)?.body ?? null;
  const present = body !== null && body !== "";

  if (command === "check") {
    if (present) {
      console.log(`release-notes: CHANGELOG.md has a section for ${version}`);
      return EXIT_OK;
    }
    const v = escapeWorkflowData(version);
    console.log(
      `::error::CHANGELOG.md has no section for ${v} (or it is empty). ` +
        `Add "## [${v}] - YYYY-MM-DD" with release notes to CHANGELOG.md in the PR that bumps the version.`,
    );
    return EXIT_CHECK_FAILED;
  }

  // extract
  if (!present) {
    console.error(
      `release-notes: ${body === null ? "no section" : "empty section"} for ${version} in ${changelogPath}`,
    );
    return EXIT_ABSENT;
  }
  if (opts.out !== undefined) {
    const outPath = resolve(process.cwd(), opts.out);
    try {
      writeFileSync(outPath, `${body}\n`);
    } catch (e) {
      console.error(
        `release-notes: cannot write ${outPath}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return EXIT_USAGE;
    }
  } else {
    process.stdout.write(`${body}\n`);
  }
  return EXIT_OK;
}

/**
 * True when this file is the process entry point (not imported).
 * @returns {boolean}
 */
function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(entry)) === realpathSync(self);
  } catch {
    return resolve(entry) === self;
  }
}

if (isEntryPoint()) {
  process.exitCode = main(process.argv.slice(2));
}
