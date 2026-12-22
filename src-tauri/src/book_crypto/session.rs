//! Unlock, lock, idle timer and device memory. Frozen stubs: task 03 implements them.

use tauri::{AppHandle, State};

use super::{BookCryptoError, BookKeyState, SecurityStatus, UnlockMethod, UnlockResult};

/// Runtime state of the unlock session (idle timer, OS-event watchers). Task 03 fills it.
#[derive(Default)]
pub struct SessionState {}

/// Start the idle timer and OS-event watchers. Called once from `setup`. (Task 03.)
#[allow(unused_variables)]
pub fn start(app: &AppHandle) {}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_status(
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
) -> Result<SecurityStatus, BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_status"))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_unlock(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
    method: UnlockMethod,
    remember: bool,
) -> Result<UnlockResult, BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_unlock"))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_unlock_device(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
) -> Result<Option<UnlockResult>, BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_unlock_device"))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_set_new_passphrase(
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    new_passphrase: String,
) -> Result<(), BookCryptoError> {
    Err(BookCryptoError::not_implemented(
        "security_set_new_passphrase",
    ))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_change_passphrase(
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    current: String,
    new_passphrase: String,
) -> Result<(), BookCryptoError> {
    Err(BookCryptoError::not_implemented(
        "security_change_passphrase",
    ))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_set_convenience(
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    enabled: bool,
) -> Result<(), BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_set_convenience"))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_lock(
    app: AppHandle,
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
) -> Result<(), BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_lock"))
}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_activity(session: State<'_, SessionState>) {}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_set_idle_minutes(session: State<'_, SessionState>, minutes: u32) {}

#[tauri::command]
#[allow(unused_variables)]
pub fn security_forget_device(
    keys: State<'_, BookKeyState>,
    session: State<'_, SessionState>,
    path: String,
    include_convenience: bool,
) -> Result<(), BookCryptoError> {
    Err(BookCryptoError::not_implemented("security_forget_device"))
}

#[cfg(test)]
mod tests {
    use crate::book_crypto::{BookCryptoError, CryptoErrorKind};

    #[test]
    fn stub_error_kind_is_not_implemented() {
        assert_eq!(
            BookCryptoError::not_implemented("security_unlock").kind,
            CryptoErrorKind::NotImplemented
        );
    }
}
