//! Enabling encryption on a book and locking it. Frozen stubs: task 02 implements them.

use tauri::{AppHandle, State};

use super::{BookCryptoError, BookKeyState, EnableOptions, EnableResult, SetupPrepared};
use crate::db::OpenBookState;

/// Prepare enabling encryption: derive nothing durable yet, generate the recovery key and
/// hold the pending setup. (Task 02.)
#[tauri::command]
#[allow(unused_variables)]
pub fn security_prepare_setup(
    book: State<'_, OpenBookState>,
    keys: State<'_, BookKeyState>,
    path: String,
    passphrase: String,
) -> Result<SetupPrepared, BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_prepare_setup"))
}

/// Confirm the recovery key and convert the book to an encrypted one. (Task 02.)
#[tauri::command]
#[allow(unused_variables)]
pub fn security_enable(
    app: AppHandle,
    book: State<'_, OpenBookState>,
    keys: State<'_, BookKeyState>,
    setup_id: String,
    confirm_groups: Vec<String>,
    options: EnableOptions,
) -> Result<EnableResult, BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_enable"))
}

/// Close the open book and clear the key. (Task 02.)
#[allow(unused_variables)]
pub fn lock_book(app: &AppHandle) -> Result<(), BookCryptoError> {
    Err(BookCryptoError::not_implemented("lock_book"))
}

/// Copy the local key header sidecar to the share. Local books: `Ok(())`. (Task 02.)
#[allow(unused_variables)]
pub fn publish_header(app: &AppHandle) -> Result<(), BookCryptoError> {
    Err(BookCryptoError::not_implemented("publish_header"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::book_crypto::CryptoErrorKind;

    #[test]
    fn stubs_report_not_implemented() {
        let e = BookCryptoError::not_implemented("security_enable");
        assert_eq!(e.kind, CryptoErrorKind::NotImplemented);
    }
}
