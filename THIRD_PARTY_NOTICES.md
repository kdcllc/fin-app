# Third-party notices

fin-app's PDF import uses the components below. This file credits them; it is not a complete list
of every Cargo/npm dependency (see `src-tauri/Cargo.lock` and `package-lock.json`, and each
package's own license file).

## PDFium

- Upstream: <https://pdfium.googlesource.com/pdfium/>
- License: BSD-3-Clause (with Apache-2.0 for included third-party parts). License text:
  `LICENSE` in the PDFium source repository, and in the `LICENSE` file shipped inside each
  pdfium-binaries archive.
- Binaries: prebuilt from <https://github.com/bblanchon/pdfium-binaries>, pinned to release
  `chromium/7543` (see `scripts/fetch-pdfium.mjs`). They are fetched into `src-tauri/pdfium/` at
  build time and bundled with the app.

## pdfium-render

- Upstream: <https://github.com/ajrcarey/pdfium-render>
- License: MIT or Apache-2.0. Text: `LICENSE.md` in the upstream repository.

## ocrs

- Upstream: <https://github.com/robertknight/ocrs>
- License: MIT or Apache-2.0. Text: `LICENSE-MIT.txt` / `LICENSE-APACHE.txt` in the upstream repository.

## rten

- Upstream: <https://github.com/robertknight/rten>
- License: MIT or Apache-2.0. Text: `LICENSE-MIT.txt` / `LICENSE-APACHE.txt` in the upstream repository.

## OCR models (text-detection.onnx, text-recognition.onnx)

- Source: the `ocrs-models` project, <https://github.com/robertknight/ocrs-models>, as listed in
  the `ocrs` download script and pinned (URL, size, SHA-256) in `scripts/fetch-ocr-models.mjs` and
  `src-tauri/src/ocr.rs`.
- Not bundled with the app: downloaded on first use (or by `scripts/fetch-ocr-models.mjs` in CI).
- The models are trained partly on data licensed CC-BY-SA; attribution is given here and the
  training sources are documented in the ocrs-models repository. Check that repository for the
  license terms that apply to the model files.
