# Bills and insurance fixtures

Every value in this folder is invented: payees (Northwind Power, Lakeside Water,
Example Mutual Insurance), amounts, dates, hashes and page text. Nothing comes from a real
statement, book or file. Do not add real data here.

- `backfill-tree.json`: a 20-entry invented backfill folder (10 recognised names including a
  misspelling, a different case and a year-first name; 6 unrecognised; 4 skipped). Each entry has
  an invented `sha256` and the invented text of each page (`""` = a scanned page with no text).
- `insurance-docs.json`: two invented insurance documents with page text.
- `fake-library.ts`: a temp-free, in-memory stand-in for the Rust `bills_*`, `pdf_extract_text` and
  `ocr_pdf_page` commands, installed on the mocked Tauri `invoke`.
