fn main() {
    // bundle.resources lists "pdfium"; create it (empty if the library was not fetched)
    // so the build script never fails on a fresh checkout.
    std::fs::create_dir_all("pdfium")
        .unwrap_or_else(|e| panic!("failed to create resource dir `pdfium`: {e}"));
    tauri_build::build()
}
