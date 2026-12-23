# Task 05: Tests, help and release notes

## Objective

The module is covered end to end with invented data, documented in Help and the README,
and the version and CHANGELOG are bumped.

```yaml
# --- task ownership contract ---
writes:
  - tests/modules/data-brokers-flow.test.tsx
  - src/help/
  - README.md
  - CHANGELOG.md
  - package.json
  - src-tauri/Cargo.toml
  - src-tauri/tauri.conf.json
reads:
  - docs/data-brokers/README.md
depends_on: ["03-module-ui", "04-sending"]
owner: test-writer
rewrite_semantics: targeted-insertion
eval_depth: light
```

## Requirements

- [ ] A flow test: a fictional household (`.test` domains, 555-01xx phones) with an adult and a minor, letters previewed with the right legal basis, two sent through a fake Outlook, nothing sent twice.
- [ ] A Help topic for the module; a README line in "What you can do"; version bump and a CHANGELOG section (non-negotiable 7).

## Acceptance Criteria

1. Full suite, typecheck, lint, Prettier, Rust tests and clippy pass — verification: command output.
2. `grep` finds no real-looking email domain outside `.test` in the new tests and fixtures — verification: command output.
