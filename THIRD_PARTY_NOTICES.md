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

## Data-broker registry data

- Used by: `src/core/privacy/data-broker-catalog.json` (the data-broker removal module).
- Upstream: <https://github.com/gary23w/f-ck_data_brokers>, `data/brokers.json` at commit
  `26930d3a5a6e4f106cdb40789b8dee218d26d287`, which compiles the public data-broker registries
  of California, Oregon and Texas. Converted through <https://github.com/kdcllc/data-broker-removal>
  (MIT, same owner): only role mailboxes and https pages on the broker's own domain are kept.
- **Refresh catalog** (0.44.0) downloads the same upstream list at run time
  (`src/fuck_data_brokers/data/brokers.json` on the `main` branch) when the user asks; the reviewed
  result is stored in the user's book, not in the app.
- License: MIT. Text:

  MIT License

  Copyright (c) 2026 The fuck_data_brokers contributors

  Permission is hereby granted, free of charge, to any person obtaining a copy
  of this software and associated documentation files (the "Software"), to deal
  in the Software without restriction, including without limitation the rights
  to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  copies of the Software, and to permit persons to whom the Software is
  furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in all
  copies or substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
  SOFTWARE.
