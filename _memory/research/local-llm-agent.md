---
title: "Local agentic platform on Ollama: ledger chat, PDF statements, hardware-aware models"
topic: local-llm-agent
date: 2026-12-07
status: shipped
recheck_by: 2027-03-07
shipped_in: []
goals: [local-llm-agent]
supersedes: []
memory: [20261207T232430Z-4ea218e2]
---

# Local agentic platform on Ollama: ledger chat, PDF statements, hardware-aware models

## Question

How to turn fin-app (Tauri 2, TS core over SQLite, integer cents, double-entry) into an
agentic app driven by **local** Ollama models. It should (1) answer questions about the
books, especially tax prep (US individual); (2) import PDF bank and card statements and
reconcile from them; (3) choose models from the user's hardware, with this default
profile: RTX 4000 Ada Laptop 12 GB VRAM, i9-13980HX, 62 GB RAM, Ollama 0.40.19. All of
this without breaking local-only data, exact cents, SQL only in core, or the rule that
importers never drop data silently.

Scratch: `_memory/work/research/local-llm-agent/` (prompt, report, review).

## Load-bearing conclusions

- **Transport in Rust, agent loop in TS.** A Rust client calls Ollama's native
  `/api/chat` on loopback only, with redirects off, and streams to the UI through Tauri
  events. The hand-written tool loop (about 300–500 lines) lives in TS beside the core layer,
  so tools call core functions and SQL stays in core. No framework and no Tauri HTTP plugin.
- **Typed read-only tool catalog, not text-to-SQL or RAG.** About 12–18 tools shaped like
  questions. Tools do every sum in integer cents and return
  `{cents, display}` plus provenance ids. The answer copies `display` strings, and the UI
  renders citations from the ids. Embeddings are only for fuzzy payee and category lookup.
- **Tools must aggregate ledger splits, not `report-queries`.** Reports count only
  payment-shaped transactions, so multi-split items such as mortgage interest and escrow
  property tax would be missed (see review).
- **The model never writes.** `propose_*` tools stage a ChangeSet that has no amount
  fields for edits. The user reviews a diff, and the commit goes through core atomically
  with undo. Reconcile proposals are staged outside `splits` and become `c` only on
  acceptance.
- **PDF import is deterministic first.** PDFium text with coordinates feeds per-bank
  templates or heuristics. OCR (`ocrs`) handles scans, and a vision model (`gemma4:26b` /
  `qwen3.6:35b`) is the fallback. Every path is accepted only when opening + Σ lines =
  closing, the running balance chains, and every text run is classified (anything unparsed
  is shown to the user). Layouts learned with LLM help are saved like CSV mappings. Avoid
  MuPDF (AGPL), Poppler (GPL), and Python tools (Docling, Marker).
- **Hardware-aware setup.** `sysinfo` + NVML / DXGI / Metal probes give the hardware;
  Ollama's `/api/show` capabilities and `/api/ps` `size_vram` are the ground truth. A
  30–90 s first-run self-test picks the model and pins its digest.
- **Prompt-injection posture.** Capability limits (no network tools, no direct writes);
  data is delimited; the extractor runs without tools; model output is never rendered as
  HTML or links (CSP is currently `null`).
- **Ollama local-only mode** (`OLLAMA_NO_CLOUD=1`) must be checked. Refuse `-cloud` and
  remote models; show a privacy badge.

## Per-question findings

Confidence: **high** = documented by an official source · **medium** = several
independent sources agree · **low** = inferred or single community source.

### A. Runtime
- Native API covers streaming + tool calls + JSON-Schema `format` [1][2] — high.
  Cancel by dropping the request — low (verify in a spike).
- Don't bundle a runtime or embed llama.cpp; Ollama primary, OpenAI-compatible adapter for
  LM Studio/llama-server — medium.
- Loopback bind default, no auth, cloud models reachable via the local API when signed in;
  `OLLAMA_NO_CLOUD=1` / `disable_ollama_cloud` [3] — high (cloud reachability: low, single source).

### B. Agent
- Text-to-SQL on BIRD is about 40–55% for local 7–32B models [4] — low/medium (date of
  citation inconsistent); benchmarks are noisy [5].
- Tool catalog and result shape (money, totals, truncation, provenance, 2–4k token cap) —
  medium (design consensus).
- Proposal → review → commit → undo; plan-then-execute and dual-LLM patterns [6] — high.
- Context: set `num_ctx` per request; KV q8_0 halves cache — high.
- Tax: map tax concepts to ledger queries; optional per-account `tax_line` using TXF codes
  like GnuCash [7]; the agent assists and never advises; year limits come from a
  versioned data file sourced from IRS instructions — medium. Tax figures in the report
  come from secondary sources — low.

### C. PDF statements
- Hybrid with a math gate, as in the prior art (Monopoly, bankstatementparser,
  pdf-bank-statement-parser) [8] — medium.
- Library licenses: pdfium-render/PDFium is permissive (verify the crate license); ocrs
  code is Apache/MIT, but its models were trained partly on CC-BY-SA data — medium.
- No published local-VLM benchmark for statement transactions; render at 200–300 DPI —
  medium.

### D. Hardware / models (default profile, verified locally 2026-12-07)
- Installed and Apache-2.0 per `/api/show`: `qwen3.6:35b` (MoE, vision+tools+thinking,
  Q4_K_M), `gemma4:26b` (vision+tools+thinking), `qwen3.5:9b` (vision+tools+thinking),
  `gpt-oss:20b` (tools+thinking, MXFP4) — high.
- Roles: `qwen3.6:35b` primary agent (partial offload); `qwen3.5:9b` fast tier for
  extraction and categorization, fully on GPU; `gemma4:26b` vision fallback;
  `nomic-embed-text` for embeddings — medium (speeds are estimates).
- `gpt-oss` measured 11.3 GB total, 10.1 GB on GPU at ctx 65536 — high (local).
- This server runs `MAX_LOADED_MODELS=1`, `KEEP_ALIVE=-1`, ctx 65536, KV q8_0, flash
  attention on, which means switching models per task is costly — high (local).

### E. Testing / UX
- Three test tiers: deterministic (PR), replay against a mock Ollama (PR), live golden
  set (nightly/manual) with numeric exactness as a hard fail — medium.
- UX: a "how I got this" panel, citation chips, coverage statements, "verify this" →
  saved account view or report, and graceful fallback when no model is present — medium.

## Decisions

- **Adopted:** goal `local-llm-agent` (2026-12-08): Ollama runtime (loopback-only, cloud refusal), hardware profile + tier recommendation, strict CSP, persisted chat, app-defined tax lines, split-based read-only tool catalog + TS agent loop, opt-in read-only SQL tool. PDF import, proposals, embeddings, benchmark deferred to later goals.
  user's go-ahead.
- **Rejected (by the report, pending confirmation):** bundling or sidecar runtimes,
  text-to-SQL as the default path, RAG for totals, WebView-side Ollama calls, AGPL/GPL PDF
  libraries, Python extraction tools.

## Open questions

- First slice: read-only tax Q&A or deterministic PDF import?
- Statement corpus: which banks; redacted samples for synthetic fixtures.
- One resident model vs several, given `MAX_LOADED_MODELS=1`.
- Tax taxonomy (TXF as-is vs app-defined); reading GnuCash tax slots needs a
  `gnucash-data-model` skill update.
- Extending `AccountStatement` with an opening balance, method and checks (new
  migration).
- PDFium packaging (dynamic vs static); acceptability of the `ocrs` model license.
- Opt-in SQL tool: ship it or not. Enabling `OLLAMA_NO_CLOUD` on this machine.
- Spikes: real tok/s on the default profile; whether cancellation actually stops
  generation.

## Sources

1. [Ollama docs: Structured outputs](https://docs.ollama.com/capabilities/structured-outputs) — Ollama, accessed 2026-12-07
2. [Ollama blog: Streaming responses with tool calling](https://registry.ollama.ai/blog/streaming-tool) — Ollama, May 2025
3. [Ollama FAQ](https://docs.ollama.com/faq) — Ollama, accessed 2026-12-07
4. [How far do on-premises open LLMs get on Text-to-SQL?](https://arxiv.org/pdf/2606.29733) — arXiv, 2026
5. [Pervasive Annotation Errors Break Text-to-SQL Benchmarks](https://arxiv.org/abs/2601.08778v1) — arXiv, Jan 2026
6. [Design Patterns for Securing LLM Agents against Prompt Injections](https://arxiv.org/html/2506.08837v3) — arXiv, 2025
7. [GnuCash manual: Setting tax report options](https://code.gnucash.org/docs/C/gnucash-manual/set-tax-options.html) — GnuCash
8. [Monopoly](https://github.com/benjamin-awd/monopoly), [bankstatementparser](https://github.com/sebastienrousseau/bankstatementparser) — GitHub, accessed 2026-12-07

Full source list: `_memory/work/research/local-llm-agent/report.md` § Sources.
