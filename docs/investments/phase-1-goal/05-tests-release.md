# Task 05: End-to-end tests and release notes

```yaml
writes:
  - tests/core/investments-flow.test.ts
  - tests/modules/investments-module.test.tsx
  - CHANGELOG.md
  - package.json
  - package-lock.json
  - src-tauri/Cargo.toml
  - src-tauri/Cargo.lock
  - src-tauri/tauri.conf.json
depends_on: ["01-schema", "02-core-contract", "03-core-operations", "04-ui-module"]
owner: test-writer
rewrite_semantics: targeted-insertion
eval_depth: light
```

## Requirements

- [ ] Flow test: open v33 book, upgrade, create brokerage, buy, dividend reinvest, split,
      partial sale, check lots, gains, holdings and market value (invented values only).
- [ ] Version bump (0.31.0 unless main moved) with CHANGELOG section and the shared-book
      upgrade note, in the existing format.

## Acceptance Criteria

1. Full suite green: `npm test && cargo test --manifest-path src-tauri/Cargo.toml` (rung 3,
   via `terminal`) — verification: command output.
