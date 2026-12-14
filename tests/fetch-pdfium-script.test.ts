// Tests for the --soft and --base-url modes of scripts/fetch-pdfium.mjs.
// Every download goes to a closed local port (127.0.0.1:9), so no case reaches the internet, and
// every case writes only under a fresh temp dir that is removed afterwards.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "../scripts/fetch-pdfium.mjs");
const CLOSED_PORT = "http://127.0.0.1:9";
const RETRY = "Retry with: node scripts/fetch-pdfium.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh, not yet created --out dir inside a new temp dir. */
function freshOut(): string {
  const dir = mkdtempSync(join(tmpdir(), "fetch-pdfium-test-"));
  tempDirs.push(dir);
  return join(dir, "pdfium");
}

/** Run the script with CI and FIN_SKIP_PDFIUM removed from the env unless `extraEnv` sets them. */
function run(args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.FIN_SKIP_PDFIUM;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env,
    encoding: "utf8",
    timeout: 20000,
  });
  expect(r.error, "spawn succeeded").toBeUndefined();
  return r;
}

function holdsNothing(out: string): boolean {
  return !existsSync(out) || readdirSync(out).length === 0;
}

describe("fetch-pdfium.mjs --soft", () => {
  it("a failed download warns with the retry command and exits 0, leaving no library or stamp", () => {
    const out = freshOut();
    const r = run(["--soft", "--target", "linux-x64", "--base-url", CLOSED_PORT, "--out", out]);
    // Precondition: the download was attempted at the --base-url.
    expect(r.stdout).toContain(`downloading ${CLOSED_PORT}/pdfium-linux-x64.tgz`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("could not install PDFium");
    expect(r.stderr).toContain(RETRY);
    expect(existsSync(join(out, "libpdfium.so"))).toBe(false);
    expect(existsSync(join(out, "libpdfium.so.stamp.json"))).toBe(false);
  }, 30000);

  it("without --soft the same failure exits 1", () => {
    const out = freshOut();
    const r = run(["--target", "linux-x64", "--base-url", CLOSED_PORT, "--out", out]);
    expect(r.stdout).toContain(`downloading ${CLOSED_PORT}/pdfium-linux-x64.tgz`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("download failed");
    expect(r.stderr).not.toContain("could not install PDFium");
  }, 30000);

  it("skips when CI is set", () => {
    const out = freshOut();
    const r = run(["--soft", "--target", "linux-x64", "--base-url", CLOSED_PORT, "--out", out], {
      CI: "true",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("skipped (");
    expect(r.stdout).toContain("CI");
    expect(r.stdout).not.toContain("downloading");
    expect(holdsNothing(out)).toBe(true);
  }, 30000);

  it("skips when FIN_SKIP_PDFIUM=1", () => {
    const out = freshOut();
    const r = run(["--soft", "--target", "linux-x64", "--base-url", CLOSED_PORT, "--out", out], {
      FIN_SKIP_PDFIUM: "1",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("skipped (");
    expect(r.stdout).toContain("FIN_SKIP_PDFIUM");
    expect(r.stdout).not.toContain("downloading");
    expect(holdsNothing(out)).toBe(true);
  }, 30000);

  it("an unknown --target still exits 1", () => {
    const out = freshOut();
    const r = run(["--soft", "--target", "bogus", "--out", out]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown --target bogus");
    expect(holdsNothing(out)).toBe(true);
  }, 30000);

  it("CI=false does not skip", () => {
    const out = freshOut();
    const r = run(["--soft", "--target", "linux-x64", "--base-url", CLOSED_PORT, "--out", out], {
      CI: "false",
    });
    expect(r.stdout).not.toContain("skipped");
    expect(r.stdout).toContain(`downloading ${CLOSED_PORT}/pdfium-linux-x64.tgz`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("could not install PDFium");
  }, 30000);
});
