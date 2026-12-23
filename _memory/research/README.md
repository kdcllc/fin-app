# Research briefs

The research skill and the feature archive step maintain this index: one row per
`_memory/research/<topic>.md` brief, added or updated whenever a brief is written or its
status changes.

| Topic | Status | Date | Re-check by | Summary |
|-------|--------|------|-------------|---------|
| [local-llm-agent](local-llm-agent.md) | shipped | 2026-12-07 | 2027-03-07 | Local Ollama agent: TS tool loop + Rust transport, read-only cents-exact tools, proposal-only writes, math-gated PDF statement import, hardware-aware model profiles |
| [plugin-architecture](plugin-architecture.md) | shipped | 2026-12-13 | 2027-06-13 | Core plus add-ons: built-in modules behind a registry first (Business, then Non-profit); funds need a core dimension on splits; no third-party runtime code yet |
| [ocr-engine-comparison](ocr-engine-comparison.md) | ingested | 2026-12-15 | 2027-06-15 | Keep `ocrs` for scanned statements and repair misread thousands separators first (money 100/200 strict, 192/200 repaired); revisit PP-OCR on ONNX Runtime (200/200, about 5x slower) only for blurred or low-resolution scans |
| [investment-module](investment-module.md) | ingested | 2026-12-21 | 2027-03-21 | Investments as GnuCash-style quantities in the ledger (additive migration 0034), BigInt valuation, realized gains posted and unrealized computed; live prices from Tiingo and goldprice.dev with the user's own keys, Alpha Vantage fallback |
| [app-security-at-rest](app-security-at-rest.md) | shipped | 2026-12-22 | 2027-06-22 | Encryption at rest: SQLCipher with a raw DEK in an envelope key header (Argon2id passphrase + printed recovery key slots, OS keychain/Hello as per-device cache), idle lock; no Microsoft-account escrow; spike `VACUUM INTO` (shared sync) first |
