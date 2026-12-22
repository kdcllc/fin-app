#!/usr/bin/env node
// Fetch the pinned PDFium shared library (bblanchon/pdfium-binaries) into src-tauri/pdfium/.
// Usage: node scripts/fetch-pdfium.mjs [--target linux-x64|win-x64|mac-arm64|mac-x64]
//                                      [--out <dir>] [--stamp-dir <dir>] [--expect-sha256 <hex>]
//                                      [--soft] [--base-url <url>]
// --soft: for automatic runs (npm postinstall, `npm run pdfium:dev` before `tauri dev`). It does
//   nothing when CI is set (to anything but "", "0" or "false") or FIN_SKIP_PDFIUM=1, and any
//   download, hash, extraction, platform or install failure prints a warning with the retry
//   command and exits 0 instead of 1. Argument errors still exit 1.
// --base-url: for tests only; replaces the release base URL the archive is fetched from. The
//   pinned SHA-256 is still enforced for every base URL.
// The archive's LICENSE is extracted next to the library (the folder is bundled whole). The
//   install stamp is written outside that folder: src-tauri/target/pdfium-stamp/ by default, a
//   sibling `<out>-stamp` directory when --out is given, or --stamp-dir.
// Node >= 20, no npm deps; extraction uses the system `tar` (on Windows the OS bsdtar in
//   %SystemRoot%\System32, because GNU tar from Git for Windows misreads `C:` paths).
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
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "chromium/7543";
const BASE = `https://github.com/bblanchon/pdfium-binaries/releases/download/${TAG}`;

/** Per-target pinned archive, SHA-256 of the archive, and the library path inside it. */
const TARGETS = {
  "linux-x64": {
    asset: "pdfium-linux-x64.tgz",
    sha256: "9329a3c4b19b3c8d0a93af5440f44be84e4bd879a204e47b1a7a160e96809da4",
    inner: "lib/libpdfium.so",
    license: "LICENSE",
    lib: "libpdfium.so",
  },
  "win-x64": {
    asset: "pdfium-win-x64.tgz",
    sha256: "0b08b606792a6cc593426efdefc6622611bce446d9e0270743846956ea1554ca",
    inner: "bin/pdfium.dll",
    license: "LICENSE",
    lib: "pdfium.dll",
  },
  "mac-arm64": {
    asset: "pdfium-mac-arm64.tgz",
    sha256: "41c269723b4711793de70ff34e65c00fa79907d6c023741837579e906b846faa",
    inner: "lib/libpdfium.dylib",
    license: "LICENSE",
    lib: "libpdfium.dylib",
  },
  "mac-x64": {
    asset: "pdfium-mac-x64.tgz",
    sha256: "2510460ac106f14b884598a0da3f53a99e23d79512acf027c5e101c2bb2f26cb",
    inner: "lib/libpdfium.dylib",
    license: "LICENSE",
    lib: "libpdfium.dylib",
  },
};

function fail(msg) {
  console.error(`fetch-pdfium: ${msg}`);
  process.exit(1);
}

/** A failure after argument parsing: exit 1 through fail() in strict mode, a warning in --soft. */
class InstallError extends Error {}

function stop(msg) {
  throw new InstallError(msg);
}

const errorMessage = (e) => (e instanceof Error ? e.message : String(e));

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (
      a === "--target" ||
      a === "--out" ||
      a === "--stamp-dir" ||
      a === "--expect-sha256" ||
      a === "--base-url"
    ) {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      opts[a.slice(2)] = v;
    } else if (a === "--soft") {
      opts.soft = true;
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
  return stop(`unsupported platform ${platform}/${arch}; pass --target`);
}

/** Why a --soft run should do nothing here, or null. */
function softSkipReason(env) {
  const ci = env.CI;
  if (ci !== undefined && !["", "0", "false"].includes(ci.toLowerCase())) {
    return `CI is set to "${ci}"; CI fetches PDFium in its own step`;
  }
  if (env.FIN_SKIP_PDFIUM === "1") return "FIN_SKIP_PDFIUM=1";
  return null;
}

/** The tar to run: the OS bsdtar on Windows (Git's GNU tar misreads `C:` paths), else `tar`. */
function tarCommand(env = process.env, platform = process.platform) {
  if (platform === "win32" && env.SystemRoot) {
    const system = join(env.SystemRoot, "System32", "tar.exe");
    if (existsSync(system)) return system;
  }
  return "tar";
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const opts = parseArgs(process.argv.slice(2));
const soft = opts.soft === true;

async function install() {
  const targetName = opts.target ?? detectTarget();
  const target = TARGETS[targetName];
  if (!target) fail(`unknown --target ${targetName}; expected ${Object.keys(TARGETS).join("|")}`);

  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = resolve(opts.out ?? join(root, "src-tauri", "pdfium"));
  const expected = (opts["expect-sha256"] ?? target.sha256).toLowerCase();
  const libPath = join(outDir, target.lib);
  const licensePath = join(outDir, target.license);
  const stampDir = resolve(
    opts["stamp-dir"] ??
      (opts.out
        ? join(dirname(outDir), `${basename(outDir)}-stamp`)
        : join(root, "src-tauri", "target", "pdfium-stamp")),
  );
  const stampPath = join(stampDir, `${target.lib}.stamp.json`);

  // Idempotence: skip when the library is present and matches the recorded hash for this pin.
  if (existsSync(libPath) && existsSync(licensePath) && existsSync(stampPath)) {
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

  const base = (opts["base-url"] ?? BASE).replace(/\/+$/, "");
  const url = `${base}/${target.asset}`;
  console.log(`fetch-pdfium: downloading ${url}`);
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    stop(`download failed: ${errorMessage(e)}`);
  }
  if (!res.ok) stop(`download failed: HTTP ${res.status} for ${url}`);
  let archive;
  try {
    archive = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    stop(`download failed: ${errorMessage(e)}`);
  }

  const actual = sha256(archive);
  if (actual !== expected) {
    stop(`SHA-256 mismatch for ${target.asset}: expected ${expected}, got ${actual}`);
  }

  const work = mkdtempSync(join(tmpdir(), "fin-pdfium-"));
  let copied = false;
  try {
    const archivePath = join(work, target.asset);
    writeFileSync(archivePath, archive);
    try {
      execFileSync(tarCommand(), ["-xzf", archivePath, "-C", work, target.inner, target.license], {
        stdio: "pipe",
      });
    } catch (e) {
      stop(`tar extraction failed: ${errorMessage(e)}`);
    }
    mkdirSync(outDir, { recursive: true });
    copied = true;
    copyFileSync(join(work, target.inner), libPath);
    copyFileSync(join(work, target.license), licensePath);
    mkdirSync(stampDir, { recursive: true });
    // The stamp is written only after the library is copied, so a later run never skips a
    // partial install.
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
  } catch (e) {
    if (copied) {
      for (const p of [libPath, licensePath, stampPath]) {
        try {
          rmSync(p, { force: true });
        } catch {
          // keep the original error; a leftover that is not a valid stamp never makes a run skip
        }
      }
    }
    throw e;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// --soft skip rule: checked before platform detection and before any network call.
const skipReason = soft ? softSkipReason(process.env) : null;
if (skipReason) {
  console.log(`fetch-pdfium: skipped (${skipReason})`);
} else {
  try {
    await install();
  } catch (e) {
    const reason = e instanceof InstallError ? e.message : `install failed: ${errorMessage(e)}`;
    if (!soft) fail(reason);
    console.error(
      `fetch-pdfium: could not install PDFium (${reason}). PDF statement import won't work until ` +
        "it is installed. Retry with: node scripts/fetch-pdfium.mjs",
    );
  }
}
