// @vitest-environment node
// Safety tests for scripts/fetch-pdfium.mjs: an archive that fails the pinned SHA-256 is never
// installed, even when it comes from a --base-url, in --soft mode or not.
// A local node:http server on 127.0.0.1 (port 0) serves bytes that are not the pinned archive, so
// no case reaches the internet, and every case writes only under a fresh temp dir that is removed
// afterwards.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "../scripts/fetch-pdfium.mjs");
const ASSET_PATH = "/pdfium-linux-x64.tgz";
const BOGUS_ARCHIVE = Buffer.from("not the archive");
const TEST_TIMEOUT_MS = 30000;
const KILL_AFTER_MS = 20000;

let server: Server;
let baseUrl: string;
const requests: string[] = [];
const tempDirs: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
    if (req.method === "GET" && req.url === ASSET_PATH) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(BOGUS_ARCHIVE);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((done, failed) => server.close((e) => (e ? failed(e) : done())));
});

beforeEach(() => {
  requests.length = 0;
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh, empty temp dir used as --out. */
function freshOut(): string {
  const dir = mkdtempSync(join(tmpdir(), "fetch-pdfium-safety-"));
  tempDirs.push(dir);
  return dir;
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the script without blocking the event loop (the local server answers from this process),
 * with CI and FIN_SKIP_PDFIUM removed from the env, killing it after KILL_AFTER_MS.
 */
function run(args: string[]): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.FIN_SKIP_PDFIUM;
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      failed(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, stdout, stderr });
    });
  });
}

function expectNothingInstalled(out: string): void {
  expect(existsSync(join(out, "libpdfium.so"))).toBe(false);
  expect(existsSync(join(out, "libpdfium.so.stamp.json"))).toBe(false);
}

describe("fetch-pdfium.mjs refuses an archive that fails the pinned SHA-256", () => {
  it(
    "--soft with --base-url: warns, exits 0 and installs nothing",
    async () => {
      const out = freshOut();
      const r = await run(["--soft", "--target", "linux-x64", "--base-url", baseUrl, "--out", out]);
      expect(r.signal, "child was not killed").toBeNull();
      // Precondition: the archive was fetched from the local server, once.
      expect(requests).toEqual([`GET ${ASSET_PATH}`]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("could not install PDFium");
      expect(r.stderr).toContain("SHA-256 mismatch");
      expectNothingInstalled(out);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "without --soft: exits 1 with the mismatch and installs nothing",
    async () => {
      const out = freshOut();
      const r = await run(["--target", "linux-x64", "--base-url", baseUrl, "--out", out]);
      expect(r.signal, "child was not killed").toBeNull();
      expect(requests).toEqual([`GET ${ASSET_PATH}`]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("SHA-256 mismatch");
      expect(r.stderr).not.toContain("could not install PDFium");
      expectNothingInstalled(out);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "--base-url with a trailing slash requests the same path and gets the same result",
    async () => {
      const out = freshOut();
      const r = await run([
        "--soft",
        "--target",
        "linux-x64",
        "--base-url",
        `${baseUrl}/`,
        "--out",
        out,
      ]);
      expect(r.signal, "child was not killed").toBeNull();
      expect(requests).toEqual([`GET ${ASSET_PATH}`]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("could not install PDFium");
      expect(r.stderr).toContain("SHA-256 mismatch");
      expectNothingInstalled(out);
    },
    TEST_TIMEOUT_MS,
  );
});
