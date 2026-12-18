// Loopback-only stand-in for a local Ollama server, used only while capture.sh takes screenshots,
// so the Ask page shows its ready state (a demo model, no setup notice) instead of "no model".
//
//   node scripts/site-screenshots/ollama-stub.mjs [port]   (default 11434)
//
// It answers only the metadata calls the app's readiness check makes (GET /api/version,
// GET /api/tags, POST /api/show, GET /api/ps) with one fictitious model, "demo-model:latest".
// Everything else, including /api/chat and /api/generate, gets 404 with no content: the stub never
// produces a model answer. It binds 127.0.0.1 only and logs each request line to stdout.
// Node built-ins only.
import http from "node:http";

const HOST = "127.0.0.1";
const PORT = Number(process.argv[2] ?? 11434);
const MODEL = "demo-model:latest";
const DETAILS = {
  format: "gguf",
  family: "demo",
  parameter_size: "3B",
  quantization_level: "Q4_K_M",
};
// A small size so the app's "largest installed tool-capable model that fits" fallback picks it on
// any machine.
const SIZE_BYTES = 2_000_000_000;

const TAGS = {
  models: [
    {
      name: MODEL,
      model: MODEL,
      modified_at: "2026-01-01T00:00:00Z",
      size: SIZE_BYTES,
      digest: "0".repeat(64),
      details: DETAILS,
    },
  ],
};
const SHOW = {
  license: "Demo model for screenshots",
  details: DETAILS,
  model_info: { "demo.context_length": 32768 },
  capabilities: ["completion", "tools"],
};

function send(res, status, body) {
  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (data.length < 64 * 1024) data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(""));
  });
}

const server = http.createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0];
  const body = await readBody(req);
  console.log(`${req.method} ${path}`);
  if (req.method === "GET" && path === "/api/version") return send(res, 200, { version: "0.0.0" });
  if (req.method === "GET" && path === "/api/tags") return send(res, 200, TAGS);
  if (req.method === "GET" && path === "/api/ps") return send(res, 200, { models: [] });
  if (req.method === "POST" && path === "/api/show") {
    let name = "";
    try {
      const parsed = JSON.parse(body);
      name = String(parsed.model ?? parsed.name ?? "");
    } catch {
      // fall through to 404
    }
    if (name === MODEL || name === "demo-model") return send(res, 200, SHOW);
    return send(res, 404, { error: "model not found" });
  }
  // /api/chat, /api/generate and anything else: no content, ever.
  return send(res, 404, { error: "not available in the screenshot stub" });
});

server.on("error", (error) => {
  console.error(`ollama-stub: ${error.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => console.log(`ollama-stub listening on http://${HOST}:${PORT}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
