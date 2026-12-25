//! Whether this program runs from a snap package. The Snap Store updates a snap, and some
//! permissions of a snap are off until the user connects them.

use std::ffi::OsStr;
use std::path::Path;

/// `$SNAP` alone is not proof: a program started from another snap's terminal inherits it.
fn runs_inside(exe: &Path, snap_dir: Option<&OsStr>) -> bool {
    snap_dir.is_some_and(|dir| !dir.is_empty() && exe.starts_with(dir))
}

pub fn is_snap() -> bool {
    std::env::current_exe().is_ok_and(|exe| runs_inside(&exe, std::env::var_os("SNAP").as_deref()))
}

/// True when the Snap Store updates this copy, so the in-app updater must stay off.
#[tauri::command]
pub fn updates_from_store() -> bool {
    is_snap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_in_the_snap_folder_is_a_snap() {
        let exe = Path::new("/snap/fin-app/7/usr/bin/fin-app");
        assert!(runs_inside(exe, Some(OsStr::new("/snap/fin-app/7"))));
    }

    #[test]
    fn a_snap_variable_inherited_from_another_snap_does_not_count() {
        let exe = Path::new("/usr/bin/fin-app");
        assert!(!runs_inside(exe, Some(OsStr::new("/snap/code/200"))));
        assert!(!runs_inside(exe, Some(OsStr::new(""))));
        assert!(!runs_inside(exe, None));
    }
}
