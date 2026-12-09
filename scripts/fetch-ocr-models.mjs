#!/usr/bin/env node
// Fetch the pinned `ocrs` OCR models (same list as src-tauri/src/ocr.rs; a Rust unit test keeps
// them equal). Usage: node scripts/fetch-ocr-models.mjs [--out <dir>]
// Default out dir: <os.tmpdir()>/fin-app-ocr-models. Idempotent; exits non-zero on any mismatch.
// Node >= 20, no npm deps.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Source: ocrs 0.14.0 examples/download-models.sh; size and SHA-256 computed 2026-12-09.
const MODELS = [
  {
    name: "text-detection.onnx",
    url: "https://ocrs-models.s3-accelerate.amazonaws.com/text-detection.onnx",
    bytes: 2_499_479,
    sha256: "a917b23dbd9524b465df7e922641b3ff2981623df4ded5a0234004ef2fee7cfe",
  },
  {
    name: "text-recognition.onnx",
    url: "https://ocrs-models.s3-accelerate.amazonaws.com/text-recognition.onnx",
    bytes: 9_713_177,
    sha256: "86c145c2edb96c8caed5b1ebb8f44d706408922211451c309c625157dd6061c5",
  },
];

function fail(msg) {
  console.error(`fetch-ocr-models: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  let out = join(tmpdir(), "fin-app-ocr-models");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") {
      out = argv[++i];
      if (!out) fail("--out needs a directory");
    } else {
      fail(`unknown argument ${argv[i]}`);
    }
  }
  return resolve(out);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function main() {
  const dir = parseArgs(process.argv.slice(2));
  mkdirSync(dir, { recursive: true });
  for (const m of MODELS) {
    const target = join(dir, m.name);
    if (existsSync(target) && sha256(readFileSync(target)) === m.sha256) {
      console.log(`ok (cached) ${m.name}`);
      continue;
    }
    console.log(`downloading ${m.name}`);
    const res = await fetch(m.url, { redirect: "follow" });
    if (!res.ok) fail(`${m.name}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length !== m.bytes) fail(`${m.name}: size ${buf.length} != ${m.bytes}`);
    if (sha256(buf) !== m.sha256) fail(`checksum mismatch for ${m.name}`);
    const part = `${target}.part`;
    writeFileSync(part, buf);
    rmSync(target, { force: true });
    renameSync(part, target);
    console.log(`installed ${m.name}`);
  }
  console.log(`models ready in ${dir}`);
}

main().catch((e) => fail(e.message));
