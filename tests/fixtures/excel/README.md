# Excel importer fixtures

These fixtures are the judgeable source of truth for Goal 02 importer tests.

## Files

- `task-02-1-reader.xlsx`: sample workbook used by Rust xlsx reader tests.
- `cell-parser-conservation.json`: representative payment-cell inputs with known parsed/unparsed behavior.
- `payee-normalization.json`: deterministic payee normalization and grouping expectations.
- `base.json`: baseline import candidate set for idempotency tests.
- `one-cell-extended.json`: baseline plus exactly one additional valid candidate.
- `import-review-ui-happy-path.json`: workbook payload fixture for review UI integration tests.

## Invariants these fixtures support

- Parser conservation: for each tested sheet/cell-set, `parsed_cells + unparsed_cells == non_empty_data_cells`.
- Deterministic normalization outputs for representative real-world labels.
- Re-import idempotency: same fixture twice creates zero new payments on second pass.
- One-cell growth behavior: extended variant produces exactly one additional proposed/imported payment.
- Review gating: unresolved unparsed/duplicate decisions block commit and no rows are written pre-commit.
- Atomic commit behavior: injected failures roll back all importer writes including `import_log`.

## display-variants.xlsx

Used by `src-tauri/src/xlsx_upgrade_regression_tests.rs` to pin the exact text the xlsx reader
returns for each cell type (the importer receives the reader's `Display` text).

Provenance: generated once with a stdlib-only Python script (`zipfile` writing minimal OOXML
parts; no openpyxl, no network). Parsed successfully by the Rust reader and by Python
`zipfile` + `xml.etree` (every part is well-formed XML). One sheet named `2026`, column A only:

| Cell | Content |
|------|---------|
| A1 | boolean TRUE |
| A2 | boolean FALSE |
| A3 | error `#DIV/0!` |
| A4 | error `#N/A` |
| A5 | number 48.58 |
| A6 | number 1200 (stored as float) |
| A7 | serial 46030 with date format (2026-01-08) |
| A8 | serial 46030.5625 with `yyyy-mm-dd hh:mm:ss` format (2026-01-08 13:30) |
| A9 | shared string `Shared text` |
| A10 | inline string `Inline text` |
| A11 | shared string `007` (numeric-looking text) |
| A12 | shared string `1200` (numeric-looking text) |
