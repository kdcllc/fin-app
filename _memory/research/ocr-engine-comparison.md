---
title: "OCR engine comparison: ocrs vs PP-OCR on ONNX Runtime"
topic: ocr-engine-comparison
date: 2026-12-15
status: ingested
recheck_by: 2027-06-15
shipped_in: []
goals: [statement-import-redesign]
supersedes: []
memory: []
---

# OCR engine comparison: `ocrs` 0.14 vs PP-OCR (rapidocr + ONNX Runtime)

Date: 2026-12-15. Task 06 of statement-import-redesign. Nothing in the app was changed.
Every number below comes from `ocr-results.json` (pooled counts in `pooled_counts`), written by `ocr-compare.py`. Both stay with the goal's local evidence and are not in the repository.

## Method

- **Inputs (synthetic only):** `bank-columns-scan.pdf` and `card-scan.pdf` rendered at 200 dpi
  (`pdftoppm`), plus four degraded copies of each: `rot1` (1 degree rotation), `blur` (Gaussian
  radius 1.5), `jpegnoise` (Gaussian noise sigma 12, then JPEG quality 25), `up120` (rendered at
  120 dpi, upscaled to the 200 dpi size). Seeded, so reruns give identical images. 10 images.
- **Ground truth:** the text twin's `.runs.json` (`bank-columns.runs.json`, `card.runs.json`),
  split on whitespace. Scoring is a multiset exact-token match (case and punctuation count).
  Money tokens match `\d[\d,]*\.\d{2}` with optional `$`/`(`/`-`/`)`; date tokens are `MM/DD[/YYYY]`.
- **Current engine:** `ocrs-cli` 0.14.0 (matches `ocrs 0.14.0` in `src-tauri/Cargo.lock`) with the two
  pinned models from `scripts/fetch-ocr-models.mjs` (sha256 verified by that script).
- **ONNX engine:** `rapidocr` 3.10.1 + `onnxruntime` 1.32.0, CPU only, Python 3.12, default settings.
  Its bundled models are PP-OCRv6 "small" detection and recognition (the wheel's mobile-class models).
- **Hardware limits:** processes pinned to 16 of 32 cores (`taskset`).

| Engine / model file | Bytes |
| --- | ---: |
| ocrs `text-detection.onnx` | 2,499,479 |
| ocrs `text-recognition.onnx` | 9,713,177 |
| ocrs total | 12,212,656 |
| rapidocr `PP-OCRv6_det_small.onnx` | 9,929,594 |
| rapidocr `PP-OCRv6_rec_small.onnx` | 21,234,383 |
| rapidocr `ch_ppocr_mobile_v2.0_cls_mobile.onnx` (angle classifier, shipped in the wheel) | 585,532 |
| rapidocr det + rec total | 31,163,977 |

## Results

Two scorings, both in `ocr-results.json`. **Strict** is exact token match. **Folded** applies the same two
repairs to the ground truth and to both engines before matching: (1) thousands separators in money tokens
are dropped (`1.234.56` and `1,234.56` both become `1234.56`); (2) a dash after a date is a separator, not
part of it (`03/01/2025-` becomes `03/01/2025`; a lone `-` token is dropped). Folding changes only
punctuation, never digits, so it cannot hide a digit misread. Folded word totals are 820, not 830, because
the 10 lone `-` tokens are dropped.

Pooled counts (hits over all 10 images) and per-image means differ: a mean weights the small card page
the same as the larger bank page, so read the pooled row for "how many tokens", the mean row for "how
many pages".

| Metric | ocrs strict | ocrs folded | rapidocr strict | rapidocr folded |
| --- | ---: | ---: | ---: | ---: |
| words (pooled hits/total) | 710/830 | 810/820 | 830/830 | 820/820 |
| money (pooled hits/total) | 100/200 | 192/200 | 200/200 | 200/200 |
| dates (pooled hits/total) | 122/130 | 130/130 | 130/130 | 130/130 |
| words (mean of 10 per-image recalls) | 0.876 | 0.990 | 1.000 | 1.000 |
| money (mean of 10 per-image recalls) | 0.607 | 0.973 | 1.000 | 1.000 |
| dates (mean of 10 per-image recalls) | 0.939 | 1.000 | 1.000 | 1.000 |

### Per image, strict

| Image | ocrs words | ocrs money | ocrs dates | rapid words | rapid money | rapid dates |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| bank-columns-scan/clean200 | 0.805 | 0.367 | 0.938 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/rot1 | 0.850 | 0.500 | 0.938 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/blur | 0.796 | 0.300 | 0.938 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/jpegnoise | 0.814 | 0.367 | 0.938 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/up120 | 0.832 | 0.433 | 0.938 | 1.000 | 1.000 | 1.000 |
| card-scan/clean200 | 0.925 | 0.800 | 0.900 | 1.000 | 1.000 | 1.000 |
| card-scan/rot1 | 0.962 | 0.900 | 1.000 | 1.000 | 1.000 | 1.000 |
| card-scan/blur | 0.925 | 0.800 | 1.000 | 1.000 | 1.000 | 1.000 |
| card-scan/jpegnoise | 0.925 | 0.800 | 0.900 | 1.000 | 1.000 | 1.000 |
| card-scan/up120 | 0.925 | 0.800 | 0.900 | 1.000 | 1.000 | 1.000 |

### Per image, folded

| Image | ocrs words | ocrs money | ocrs dates | rapid words | rapid money | rapid dates |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| bank-columns-scan/clean200 | 0.991 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/rot1 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/blur | 0.955 | 0.833 | 1.000 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/jpegnoise | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| bank-columns-scan/up120 | 0.973 | 0.900 | 1.000 | 1.000 | 1.000 | 1.000 |
| card-scan/clean200 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| card-scan/rot1 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| card-scan/blur | 0.981 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| card-scan/jpegnoise | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| card-scan/up120 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |

### Timing (seconds per page)

`ocrs` seconds are one CLI process (include process start and model load, about 0.09 s on a blank image); `rapidocr` seconds are warm
in-process calls. Not like for like; order of magnitude only (about 5x). `rapidocr_init_seconds` in the
JSON is not meaningful: model loading is lazy and falls in the untimed warm-up call.

| Image | ocrs s | rapidocr s |
| --- | ---: | ---: |
| bank-columns-scan/clean200 | 0.43 | 2.59 |
| bank-columns-scan/rot1 | 0.56 | 2.33 |
| bank-columns-scan/blur | 0.59 | 2.41 |
| bank-columns-scan/jpegnoise | 0.58 | 2.37 |
| bank-columns-scan/up120 | 0.56 | 2.28 |
| card-scan/clean200 | 0.27 | 1.71 |
| card-scan/rot1 | 0.34 | 2.12 |
| card-scan/blur | 0.34 | 2.01 |
| card-scan/jpegnoise | 0.34 | 2.06 |
| card-scan/up120 | 0.37 | 1.99 |
| mean | 0.44 | 2.19 |

### Why this disagrees with the fixtures README (at least 95% word recall)

`ocr_words` in `src-tauri/src/pdf_fixtures_tests.rs` folds the same two things before comparing, so the
README's 95% is a folded score. Folded, `ocrs` words here are 0.990 (mean), 810/820 pooled, and every
image is at or above 0.955, which agrees with the README. The strict 0.805 on the clean bank page is the
same page scored without the folding.

### Remaining real misreads (folded)

The strict gap is almost entirely punctuation: of the 100 strict money misses for `ocrs`, 92 are only the
comma read as a period, and every date miss is the dash after a date. What is left, all `ocrs`, all on the
bank page, is 8 money tokens:

- bank `blur` (5): `1,000.00` -> `.000.00`; `2,163.45` -> `2.16345`; `3,663.45` -> `3.663`;
  `3,580.50` -> `3.580`; `23.15` -> `233.15`.
- bank `up120` (3): `2,500.00` -> `500.00`; `1,500.00` -> `[.500.00`; `3,257.35` -> `3.257`.

Two of these change the amount while still looking like valid money (`23.15` -> `233.15`, `2,500.00` ->
`500.00`); the rest are mangled and should be rejected or caught by the coverage and balance checks (not tested).
Digit errors like these are what normalising cannot repair. Both clean 200 dpi pages, `rot1` and
`jpegnoise` score 100% money after folding; so does every card page. `rapidocr` has no remaining misreads
on any of the 10 images, strict or folded.

What the app does today with `ocrs` money: `MONEY_CORE` (`src/core/pdf-statement.ts:36`) rejects
`1.234.56`, so that token is not parsed as money at all. Separately, by code reading only (the regex was
read, not run through an import), `MONEY_TOKEN_RE` (`pdf-statement.ts:113`) would split `$1.234.56` into
`$1.23` and `4.56`, and `lastMoneyToken` takes the last one, so an OCR balance line could be read as 4.56.
Normalising before parsing therefore matters, not just for recall.

## Cost of adopting the alternative

Measured here:
- Python wheel sizes: `onnxruntime` 27.8 MB, `rapidocr` 27.3 MB (includes the 31 MB models as
  bundled files). Installed: `libonnxruntime.so.1.32.0` is 34.8 MB on Linux x86_64. The current
  engine's models are 12.2 MB and its `ocrs` CLI binary is 13.9 MB (release build, Linux).
- Licences from the wheel metadata: `rapidocr` Apache-2.0 (with a separate `MODEL_LICENSES.md`
  to review for the model weights); `onnxruntime` MIT. `ocrs` licence not re-checked here.

Not measured here (marked as unverified; to be confirmed against the named source before relying on them):
- **Rust binding:** the app would need an ONNX Runtime binding such as the `ort` crate, plus
  re-implementing the PP-OCR pre/post-processing in Rust (detection box extraction, recognition
  CTC decode, dictionary file), since `rapidocr` is Python-only. Source to check: crates.io `ort`,
  RapidOCR repository. This is the largest cost and was not estimated.
- **Native library per platform:** ONNX Runtime ships separate builds for Windows (DLL), macOS
  (dylib, x86_64 and arm64) and Linux (so); each must be bundled or downloaded, and signed/notarized
  on macOS. Only the Linux x86_64 size was measured above. Source to check: onnxruntime release page.
- **Runtime speed in Rust, memory, and Windows/macOS behaviour:** not measured.

## Recommendation

**Keep `ocrs`; normalise first; revisit a switch only for blurred or low-resolution scans.**

- On clean and mildly degraded pages the gap closes once two cheap repairs are applied: folded `ocrs`
  scores 192/200 money, 130/130 dates and 810/820 words (pooled), against 200/200, 130/130 and 820/820
  for `rapidocr`. Both clean 200 dpi pages are 100% money after folding.
- The repairs (comma/period in money tokens that end in two decimals, dash after a date) belong in the
  app's OCR path before money parsing. They also fix the parsing hazard above (`1.234.56` rejected;
  `$1.234.56` split by `MONEY_TOKEN_RE`).
- The case for a switch rests on the 8 remaining misses, all on the bank page under blur (5) or 120 dpi
  upscaling (3), 2 of which change an amount to another valid one. That is a real but narrow gap, on
  degraded input, in a flow where the coverage and balance checks and the user's review already exist.
- The price of a switch is large: about 2.5x the model download (31.2 MB vs 12.2 MB), a 35 MB native
  library on Linux alone, a new Rust binding with a port of the PP-OCR pipeline, a model-licence review,
  and about 5x slower pages in this (not like for like) timing.
- Cheap next steps, in order: add the normalisation and a test on these fixtures; offer a higher render
  dpi or a "rescan, image looks blurred" hint; only if real-world blurred scans still fail, plan the switch.

## Limits of this test

- Normalisation was tested only as a scoring step on tokens, not implemented in the app or run through an
  import; the effect on the full pipeline is unmeasured.
- Two synthetic pages (ten renders), clean machine fonts, one layout style each; real scans differ
  (skew, shadows, stamps, other fonts). Perfect PP-OCR scores here do not predict real-world scores.
- Ground truth comes from the same generator that drew the pages, which favours any engine that
  handles simple Helvetica-like text.
- Timing compares a CLI process with warm in-process calls, on 16 pinned cores; not representative of the app.
- `ocrs` was run through `ocrs-cli` text output, not the app's `ocr_image` path; the same models and
  the same 0.14 library are used, but line/run grouping (which the app uses) was not scored.
- Unmeasured items are marked above.
