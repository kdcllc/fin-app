mod archive_files;
mod backup;
mod bill_files;
#[cfg(test)]
mod bill_files_tests;
mod book_crypto;
#[cfg(test)]
mod business_ux_scenarios;
mod data_brokers;
#[cfg(test)]
mod data_brokers_ipc_tests;
mod db;
mod export_file;
mod gnucash_book;
#[cfg(test)]
mod gnucash_push_e2e_tests;
mod gnucash_reader;
mod gnucash_writer;
mod gnucash_xml;
mod hardware;
mod import_archive;
mod invoice_archive;
mod invoice_render;
mod llm_ollama;
mod llm_types;
mod module_schema;
mod ocr;
mod outlook;
mod outlook_auth;
#[cfg(test)]
mod outlook_ipc_tests;
mod outlook_store;
mod pdf;
#[cfg(test)]
mod pdf_fixtures_tests;
mod price_quotes;
#[cfg(test)]
mod price_quotes_ipc_tests;
mod readonly_sql;
mod receipt_image;
mod report_csv;
mod report_pdf;
mod report_xlsx;
mod shared_book;
#[cfg(test)]
mod shared_book_scenarios;
mod shared_lock;
mod shared_sync;
mod shared_types;
mod snap;
mod statement_file;
mod statement_render;
mod tracker_reader;
mod txf_file;
mod window_layout;
mod xlsx_reader;
#[cfg(test)]
mod xlsx_upgrade_regression_tests;

use std::fs::OpenOptions;
use std::path::Path;

/// Ensure the selected book path can be opened as a SQLite file.
///
/// Creates parent folders as needed and creates the file when missing.
pub(crate) fn materialize_book_file(book_path: &Path) -> Result<(), String> {
    if let Some(parent) = book_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create book folder {}: {e}", parent.display()))?;
    }

    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(book_path)
        .map_err(|e| format!("cannot create/open book file {}: {e}", book_path.display()))?;

    Ok(())
}

/// Id of the custom Quit item that routes through the window close request.
#[cfg(desktop)]
const APP_QUIT_ID: &str = "app-quit";

/// Default app menu with the macOS app submenu's predefined Quit replaced by a
/// custom item, so Cmd+Q goes through the window's close flow (save overlay).
#[cfg(desktop)]
fn app_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};

    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(first)) = menu.items()?.into_iter().next() {
        let count = first.items()?.len();
        if count > 0 && matches!(first.items()?.last(), Some(MenuItemKind::Predefined(_))) {
            first.remove_at(count - 1)?;
            first.append(&MenuItem::with_id(
                app,
                APP_QUIT_ID,
                "Quit fin-app",
                true,
                Some("CmdOrCtrl+Q"),
            )?)?;
            return Ok(menu);
        }
    }
    eprintln!("app menu: no predefined Quit item found; keeping the default menu");
    Ok(menu)
}

/// First launch (no saved window-state file): ~80% of the current monitor, centered.
/// Otherwise the restored rect is clamped onto a connected monitor. Best effort.
#[cfg(desktop)]
fn apply_window_layout(app: &tauri::AppHandle) {
    use tauri::{Manager, PhysicalPosition, PhysicalSize};
    use window_layout::Rect;

    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let to_rect = |m: &tauri::Monitor| {
        let a = m.work_area();
        Rect {
            x: a.position.x as i64,
            y: a.position.y as i64,
            w: a.size.width as i64,
            h: a.size.height as i64,
        }
    };
    let has_saved_state = app
        .path()
        .app_config_dir()
        .map(|dir| {
            dir.join(tauri_plugin_window_state::DEFAULT_FILENAME)
                .is_file()
        })
        .unwrap_or(false);

    if !has_saved_state {
        let monitor = window
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| window.primary_monitor().ok().flatten());
        if let Some(monitor) = monitor {
            // Position from the size we set, not `center()` (which would read the stale size).
            let r = window_layout::first_launch_rect(to_rect(&monitor));
            let _ = window.set_size(PhysicalSize::new(r.w as u32, r.h as u32));
            let _ = window.set_position(PhysicalPosition::new(r.x as i32, r.y as i32));
        }
        return;
    }

    if window.is_maximized().unwrap_or(false) {
        return;
    }
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return;
    };
    let mut monitors: Vec<Rect> = Vec::new();
    if let Ok(Some(primary)) = window.primary_monitor() {
        monitors.push(to_rect(&primary));
    }
    if let Ok(all) = window.available_monitors() {
        for m in &all {
            let r = to_rect(m);
            if !monitors.contains(&r) {
                monitors.push(r);
            }
        }
    }
    let current = Rect {
        x: pos.x as i64,
        y: pos.y as i64,
        w: size.width as i64,
        h: size.height as i64,
    };
    let clamped = window_layout::clamp_to_monitors(current, &monitors);
    if clamped != current {
        let _ = window.set_size(PhysicalSize::new(clamped.w as u32, clamped.h as u32));
        let _ = window.set_position(PhysicalPosition::new(clamped.x as i32, clamped.y as i32));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::new().build());

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init())
            .plugin(tauri_plugin_window_state::Builder::new().build());
    }

    #[cfg(desktop)]
    {
        builder = builder.on_menu_event(|app, event| {
            if event.id() == APP_QUIT_ID {
                use tauri::Manager;
                let closed = app
                    .get_webview_window("main")
                    .is_some_and(|w| w.close().is_ok());
                if !closed {
                    app.exit(0);
                }
            }
        });
    }

    builder
        .manage(db::OpenBookState::new())
        .manage(shared_book::SharedSession::new())
        .manage(book_crypto::BookKeyState::default())
        .manage(book_crypto::session::SessionState::default())
        .manage(llm_ollama::LlmState::default())
        .manage(outlook::OutlookState::default())
        .manage(price_quotes::PriceQuotesState::production())
        .manage(data_brokers::DataBrokersState::production())
        .setup(|app| {
            #[cfg(desktop)]
            if cfg!(target_os = "macos") {
                app.set_menu(app_menu(app.handle())?)?;
            }
            {
                use tauri::Manager;
                if let Ok(dir) = app.path().resource_dir() {
                    pdf::set_resource_dir(dir.join("pdfium"));
                }
            }
            book_crypto::session::start(app.handle());
            price_quotes::clear_retired_keys_in_background();
            #[cfg(desktop)]
            apply_window_layout(app.handle());
            let handle = app.handle().clone();
            std::thread::Builder::new()
                .name("shared-book-heartbeat".into())
                .spawn(move || shared_book::heartbeat_loop(handle))?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db::open_book,
            book_crypto::keys::security_check_passphrase,
            book_crypto::lifecycle::security_prepare_setup,
            book_crypto::lifecycle::security_enable,
            book_crypto::session::security_status,
            book_crypto::session::security_unlock,
            book_crypto::session::security_unlock_device,
            book_crypto::session::security_set_new_passphrase,
            book_crypto::session::security_change_passphrase,
            book_crypto::session::security_set_convenience,
            book_crypto::session::security_lock,
            book_crypto::session::security_activity,
            book_crypto::session::security_set_idle_minutes,
            book_crypto::session::security_forget_device,
            db::db_select,
            db::db_execute,
            db::db_batch,
            db::apply_module_schema,
            module_schema::module_schema_status,
            db::backup_now,
            db::list_backups,
            db::restore_backup,
            shared_book::shared_book_probe,
            shared_book::shared_book_open,
            shared_book::shared_book_status,
            shared_book::shared_book_save,
            shared_book::shared_book_close,
            shared_book::move_book_to_shared,
            xlsx_reader::read_xlsx_workbook_raw,
            report_pdf::export_report_pdf,
            report_csv::export_report_csv,
            report_xlsx::export_report_xlsx,
            gnucash_reader::gnucash_probe_book,
            gnucash_reader::gnucash_list_accounts,
            gnucash_reader::gnucash_list_transactions,
            gnucash_book::gnucash_read_book,
            gnucash_writer::gnucash_push_transactions,
            statement_file::read_statement_file,
            pdf::pdf_extract_text,
            pdf::pdf_render_page,
            pdf::pdf_extract_page_range,
            pdf::pdf_extract_page_region,
            receipt_image::image_preview_png,
            receipt_image::image_extract_region,
            ocr::ocr_models_status,
            ocr::ocr_models_download,
            ocr::ocr_pdf_page,
            ocr::ocr_image_file,
            txf_file::write_txf_file,
            export_file::write_export_file,
            import_archive::archive_import_file,
            import_archive::list_statement_archive_files,
            bill_files::bills_archive_file,
            bill_files::bills_scan_source,
            bill_files::bills_scan_library,
            bill_files::bills_write_index,
            bill_files::bills_open_file,
            bill_files::bills_reveal_file,
            bill_files::bills_library_file_path,
            bill_files::bills_rename_file,
            bill_files::bills_delete_file,
            archive_files::rename_archived_statements,
            archive_files::delete_invoice_files,
            archive_files::delete_statement_files,
            llm_ollama::llm_status,
            llm_ollama::llm_list_models,
            llm_ollama::llm_loaded_models,
            llm_ollama::llm_chat,
            llm_ollama::llm_cancel,
            llm_ollama::llm_embed,
            hardware::hardware_profile,
            snap::updates_from_store,
            readonly_sql::readonly_sql_query,
            invoice_archive::archive_invoice_documents,
            invoice_archive::attach_invoice_file,
            invoice_archive::read_logo_png,
            tracker_reader::read_tracker_workbook,
            invoice_archive::archive_estimate_documents,
            invoice_archive::archive_statement_pdf,
            outlook::outlook_connect,
            outlook::outlook_cancel_connect,
            outlook::outlook_send,
            outlook::outlook_disconnect,
            outlook::outlook_has_sign_in,
            outlook::outlook_check_connection,
            outlook::outlook_export_sign_in,
            outlook::outlook_import_sign_in,
            outlook::outlook_list_messages,
            price_quotes::price_quotes_key_status,
            price_quotes::price_quotes_set_key,
            price_quotes::price_quotes_clear_key,
            price_quotes::price_quotes_fetch,
            data_brokers::data_brokers_tavily_key_status,
            data_brokers::data_brokers_tavily_set_key,
            data_brokers::data_brokers_tavily_clear_key,
            data_brokers::data_brokers_tavily_search,
            data_brokers::data_brokers_fetch_catalog,
            data_brokers::data_brokers_read_export,
            price_quotes::price_quotes_usage
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                #[cfg(desktop)]
                {
                    use tauri_plugin_window_state::{AppHandleExt, StateFlags};
                    if let Err(e) = app.save_window_state(StateFlags::all()) {
                        eprintln!("window state: save on exit failed: {e}");
                    }
                }
                shared_book::on_app_exit(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::materialize_book_file;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_test_dir() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time went backwards")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "fin-app-register-book-{nanos}-{}",
            std::process::id()
        ))
    }

    #[test]
    fn materialize_book_file_creates_parent_and_db_file() {
        let root = unique_test_dir();
        let book_path = root.join("chosen").join("nested").join("fin-app.db");

        materialize_book_file(&book_path).expect("book file should be materialized");

        assert!(book_path.exists(), "expected db file at selected path");
        assert!(book_path.is_file(), "expected selected path to be a file");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn materialize_book_file_is_idempotent_for_existing_file() {
        let root = unique_test_dir();
        let book_path = root.join("existing").join("fin-app.db");

        materialize_book_file(&book_path).expect("first materialization should succeed");
        materialize_book_file(&book_path)
            .expect("second materialization should reopen existing file");

        assert!(book_path.exists(), "expected db file to still exist");

        let _ = fs::remove_dir_all(root);
    }
}
