#!/usr/bin/env node
// Fetch the pinned PDFium shared library (bblanchon/pdfium-binaries) into src-tauri/pdfium/.
// Usage: node scripts/fetch-pdfium.mjs [--target linux-x64|win-x64|mac-arm64|mac-x64]
//                                      [--out <dir>] [--expect-sha256 <hex>]
// Node >= 20, no npm deps; extraction uses the system `tar`.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "chromium/7543";
const BASE = `https://github.com/bblanchon/pdfium-binaries/releases/download/${TAG}`;

/** Per-target pinned archive, SHA-256 of the archive, and the library path inside it. */
const TARGETS = {
  "linux-x64": {
    asset: "pdfium-linux-x64.tgz",
    sha256: "9329a3c4b19b3c8d0a93af5440f44be84e4bd879a204e47b1a7a160e96809da4",
    inner: "lib/libpdfium.so",
    lib: "libpdfium.so",
  },
  "win-x64": {
    asset: "pdfium-win-x64.tgz",
    sha256: "0b08b606792a6cc593426efdefc6622611bce446d9e0270743846956ea1554ca",
    inner: "bin/pdfium.dll",
    lib: "pdfium.dll",
  },
  "mac-arm64": {
    asset: "pdfium-mac-arm64.tgz",
    sha256: "41c269723b4711793de70ff34e65c00fa79907d6c023741837579e906b846faa",
    inner: "lib/libpdfium.dylib",
    lib: "libpdfium.dylib",
  },
  "mac-x64": {
    asset: "pdfium-mac-x64.tgz",
    sha256: "2510460ac106f14b884598a0da3f53a99e23d79512acf027c5e101c2bb2f26cb",
    inner: "lib/libpdfium.dylib",
    lib: "libpdfium.dylib",
  },
};

function fail(msg) {
  console.error(`fetch-pdfium: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target" || a === "--out" || a === "--expect-sha256") {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      opts[a.slice(2)] = v;
    } else {
      fail(`unknown argument: ${a}`);
    }
  }
  return opts;
}

function detectTarget() {
  const { platform, arch } = process;
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "win32" && arch === "x64") return "win-x64";
  if (platform === "darwin" && arch === "arm64") return "mac-arm64";
  if (platform === "darwin" && arch === "x64") return "mac-x64";
  return fail(`unsupported platform ${platform}/${arch}; pass --target`);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const opts = parseArgs(process.argv.slice(2));
const targetName = opts.target ?? detectTarget();
const target = TARGETS[targetName];
if (!target) fail(`unknown --target ${targetName}; expected ${Object.keys(TARGETS).join("|")}`);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(opts.out ?? join(root, "src-tauri", "pdfium"));
const expected = (opts["expect-sha256"] ?? target.sha256).toLowerCase();
const libPath = join(outDir, target.lib);
const stampPath = join(outDir, `${target.lib}.stamp.json`);

// Idempotence: skip when the library is present and matches the recorded hash for this pin.
if (existsSync(libPath) && existsSync(stampPath)) {
  try {
    const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
    if (
      stamp.tag === TAG &&
      stamp.archiveSha256 === expected &&
      stamp.libSha256 === sha256(readFileSync(libPath))
    ) {
      console.log(`fetch-pdfium: skipped, ${libPath} already present (${TAG}, hash matches)`);
      process.exit(0);
    }
  } catch {
    // unreadable stamp: fall through and re-download
  }
}

const url = `${BASE}/${target.asset}`;
console.log(`fetch-pdfium: downloading ${url}`);
let archive;
try {
  const res = await fetch(url);
  if (!res.ok) fail(`download failed: HTTP ${res.status} for ${url}`);
  archive = Buffer.from(await res.arrayBuffer());
} catch (e) {
  fail(`download failed: ${e instanceof Error ? e.message : String(e)}`);
}

const actual = sha256(archive);
if (actual !== expected) {
  fail(`SHA-256 mismatch for ${target.asset}: expected ${expected}, got ${actual}`);
}

const work = mkdtempSync(join(tmpdir(), "fin-pdfium-"));
try {
  const archivePath = join(work, target.asset);
  writeFileSync(archivePath, archive);
  try {
    execFileSync("tar", ["-xzf", archivePath, "-C", work, target.inner], { stdio: "pipe" });
  } catch (e) {
    fail(`tar extraction failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  mkdirSync(outDir, { recursive: true });
  copyFileSync(join(work, target.inner), libPath);
  writeFileSync(
    stampPath,
    JSON.stringify(
      {
        tag: TAG,
        asset: target.asset,
        archiveSha256: actual,
        libSha256: sha256(readFileSync(libPath)),
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`fetch-pdfium: installed ${libPath}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
