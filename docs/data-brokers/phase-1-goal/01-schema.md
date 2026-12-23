# Task 01: Data-broker schema (migration 0039)

## Objective

The book can hold household members with consent, per-book broker choices and letter
wording, and a record of every letter sent, without changing any existing row.

```yaml
# --- task ownership contract ---
writes:
  - src-tauri/migrations/0039_data_brokers.sql
  - src-tauri/src/db.rs
reads:
  - src-tauri/migrations/0038_metal_products.sql
  - docs/data-brokers/README.md
depends_on: []
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # contract task: every later task builds on these tables
```

## Requirements

- [ ] `privacy_members`: id, full_name, other_names (JSON array text), birth_year (nullable integer), addresses (JSON: city, state, street?, postal_code?), phones, emails, relatives (JSON arrays), consent (`self`/`agreed`/`guardian`/`none`, CHECK), created_at, archived (0/1).
- [ ] `privacy_settings`: one row per book: residence_state (2 letters), reply_to (nullable), letter_intro, letter_closing (nullable text), enabled_brokers and disabled_brokers (JSON arrays of catalog ids).
- [ ] `privacy_letters`: id, member_id → privacy_members (ON DELETE RESTRICT), broker_id (catalog id), kind (`direct`), legal_basis, law_state (nullable), state (`queued`/`sent`/`failed`), queued_at, sent_at, due_at, message_id (nullable); UNIQUE (member_id, broker_id, kind).
- [ ] Additive only; migration registered after 38 in `db.rs` with the latest-version assertion updated to 39.

## Acceptance Criteria

1. All 39 migrations apply to an empty database with foreign keys on and `PRAGMA foreign_key_check` returns no rows — verification: command output (script prints pass/fail and counts only).
2. A book at schema 38 with rows upgrades to 39 with every existing row unchanged — verification: Rust test.
3. The CHECK and UNIQUE constraints refuse a bad consent value and a second letter for the same member, broker and kind — verification: Rust test.
