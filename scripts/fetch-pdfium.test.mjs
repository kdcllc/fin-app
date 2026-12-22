// Tests for scripts/fetch-pdfium.mjs against a local HTTP server and an invented archive.
// Run: node --test scripts/fetch-pdfium.test.mjs (Node's built-in runner, no npm packages).
// All files live in temp dirs; no real network or real PDFium is used.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./fetch-pdfium.mjs", import.meta.url));
const LICENSE_TEXT = "Invented licence text for the test archive.\n";

let root;
let server;
let baseUrl;
let archiveSha;
let badArchiveSha;

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function makeArchive(name, files) {
  const src = join(root, `src-${name}`);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(src, rel, ".."), { recursive: true });
    writeFileSync(join(src, rel), text);
  }
  const out = join(root, name);
  const r = spawnSync("tar", ["-czf", out, "-C", src, ...Object.keys(files)]);
  assert.equal(r.status, 0, String(r.stderr));
  return readFileSync(out);
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "fin-fetch-pdfium-test-"));
  const good = makeArchive("pdfium-linux-x64.tgz", {
    "lib/libpdfium.so": "invented library bytes",
    LICENSE: LICENSE_TEXT,
  });
  // Same asset name served from another path: no LICENSE, so tar extraction fails.
  const bad = makeArchive("no-license.tgz", { "lib/libpdfium.so": "invented library bytes" });
  archiveSha = sha(good);
  badArchiveSha = sha(bad);
  server = createServer((req, res) => {
    const body = req.url?.startsWith("/bad/") ? bad : good;
    res.writeHead(200);
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

// Async spawn: the in-process HTTP server must keep serving while the script runs.
function run(args, tmp) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, "--target", "linux-x64", ...args], {
      env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

describe("fetch-pdfium", () => {
  test("installs the library and LICENSE together, stamp outside the bundled folder", async () => {
    const base = mkdtempSync(join(root, "ok-"));
    const out = join(base, "pdfium");
    const r = await run(["--out", out, "--base-url", baseUrl, "--expect-sha256", archiveSha], base);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(out).sort(), ["LICENSE", "libpdfium.so"]);
    assert.equal(readFileSync(join(out, "LICENSE"), "utf8"), LICENSE_TEXT);
    const stamp = join(base, "pdfium-stamp", "libpdfium.so.stamp.json");
    assert.ok(existsSync(stamp), "stamp is written next to, not inside, the output dir");
    assert.equal(JSON.parse(readFileSync(stamp, "utf8")).archiveSha256, archiveSha);
  });

  test("a second run skips when library, LICENSE and stamp are present", async () => {
    const base = mkdtempSync(join(root, "skip-"));
    const out = join(base, "pdfium");
    const args = ["--out", out, "--base-url", baseUrl, "--expect-sha256", archiveSha];
    assert.equal((await run(args, base)).status, 0);
    const again = await run(args, base);
    assert.equal(again.status, 0);
    assert.match(again.stdout, /skipped/);
  });

  test("a run with a missing LICENSE is not skipped as already installed", async () => {
    const base = mkdtempSync(join(root, "nolic-"));
    const out = join(base, "pdfium");
    const args = ["--out", out, "--base-url", baseUrl, "--expect-sha256", archiveSha];
    assert.equal((await run(args, base)).status, 0);
    rmSync(join(out, "LICENSE"));
    const again = await run(args, base);
    assert.equal(again.status, 0);
    assert.match(again.stdout, /installed/);
    assert.ok(existsSync(join(out, "LICENSE")));
  });

  test("the temp work dir is removed when tar fails", async () => {
    const base = mkdtempSync(join(root, "tarfail-"));
    const tmp = join(base, "tmp");
    mkdirSync(tmp);
    const r = await run(
      [
        "--out",
        join(base, "pdfium"),
        "--base-url",
        `${baseUrl}/bad`,
        "--expect-sha256",
        badArchiveSha,
      ],
      tmp,
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /tar extraction failed/);
    assert.deepEqual(readdirSync(tmp), [], "no fin-pdfium-* work dir left behind");
    assert.ok(!existsSync(join(base, "pdfium", "libpdfium.so")));
  });
});
