//! Operating-system lock and sleep events that lock the book.
//!
//! An `OsLockSource` reports `OsEvent`s to a sink; `dispatch` turns an event into a lock
//! (only while a key is held). A source that cannot start logs one line (no secrets) and the
//! app keeps running: the idle timer and the sleep-jump check still apply.

use std::sync::Arc;

use super::super::LockReason;

/// What the operating system told us.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OsEvent {
    ScreenLocked,
    Sleeping,
}

/// Receives events from a source (called on the source's own thread).
pub type OsEventSink = Arc<dyn Fn(OsEvent) + Send + Sync>;

/// A platform source of lock and sleep events.
pub trait OsLockSource: Send {
    /// Start watching. Returns at once; events arrive on `sink` from another thread.
    fn start(&self, sink: OsEventSink) -> Result<(), String>;
}

/// The lock reason an event maps to.
pub fn reason_for(event: OsEvent) -> LockReason {
    match event {
        OsEvent::ScreenLocked => LockReason::OsLock,
        OsEvent::Sleeping => LockReason::Sleep,
    }
}

/// Lock for `event` when a key is held; a plaintext book (no key) is never locked.
/// Returns whether `lock` was called.
pub fn dispatch(event: OsEvent, holds_key: bool, lock: impl FnOnce(LockReason)) -> bool {
    if !holds_key {
        return false;
    }
    lock(reason_for(event));
    true
}

/// Start every platform source, logging one line for each that cannot start.
pub fn start_all(sources: Vec<Box<dyn OsLockSource>>, sink: OsEventSink) {
    for source in sources {
        if let Err(why) = source.start(sink.clone()) {
            eprintln!("book lock: an operating-system lock source did not start: {why}");
        }
    }
}

/// The sources for this operating system.
pub fn platform_sources(app: &tauri::AppHandle) -> Vec<Box<dyn OsLockSource>> {
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        vec![Box::new(linux::Logind), Box::new(linux::ScreenSaver)]
    }
    #[cfg(windows)]
    {
        vec![Box::new(windows_impl::SessionNotifications {
            app: app.clone(),
        })]
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        vec![Box::new(macos::Notifications)]
    }
    #[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
    {
        let _ = app;
        Vec::new()
    }
}

// ---------------------------------------------------------------------------
// Linux: logind (system bus) and the screen saver (session bus)
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
mod linux {
    use super::{OsEvent, OsEventSink, OsLockSource};

    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::OwnedObjectPath;

    const LOGIND_PATH: &str = "/org/freedesktop/login1";

    fn obj(path: &str) -> Result<OwnedObjectPath, String> {
        OwnedObjectPath::try_from(path).map_err(|e| format!("{path}: {e}"))
    }

    /// Try the session by name first, then by process id; both failures are reported.
    fn pick_session(
        by_name: impl FnOnce() -> Result<OwnedObjectPath, String>,
        by_pid: impl FnOnce() -> Result<OwnedObjectPath, String>,
    ) -> Result<OwnedObjectPath, String> {
        by_name().or_else(|first| {
            by_pid().map_err(|second| format!("session lookup failed: {first}; {second}"))
        })
    }

    /// The real logind session object path (the `auto` alias never matches signals).
    fn resolve_session(conn: &Connection) -> Result<OwnedObjectPath, String> {
        let mgr = Proxy::new(
            conn,
            "org.freedesktop.login1",
            LOGIND_PATH,
            "org.freedesktop.login1.Manager",
        )
        .map_err(|e| format!("logind: {e}"))?;
        pick_session(
            || {
                mgr.call("GetSession", &("auto",))
                    .map_err(|e| format!("GetSession: {e}"))
            },
            || {
                mgr.call("GetSessionByPID", &(std::process::id(),))
                    .map_err(|e| format!("GetSessionByPID: {e}"))
            },
        )
    }

    #[allow(clippy::too_many_arguments)]
    /// Watch `signal` on `proxy` from a new thread; `map` turns a signal body into an event.
    fn watch(
        name: &'static str,
        conn: Connection,
        dest: &'static str,
        path: OwnedObjectPath,
        iface: &'static str,
        signal: &'static str,
        sink: OsEventSink,
        map: fn(&zbus::Message) -> Option<OsEvent>,
    ) -> Result<(), String> {
        let proxy = Proxy::new(&conn, dest, path, iface).map_err(|e| format!("{name}: {e}"))?;
        let signals = proxy
            .receive_signal(signal)
            .map_err(|e| format!("{name}: {e}"))?;
        std::thread::Builder::new()
            .name(format!("book-lock-{name}"))
            .spawn(move || {
                let _keep = (&conn, &proxy);
                for msg in signals {
                    if let Some(ev) = map(&msg) {
                        sink(ev);
                    }
                }
            })
            .map(|_| ())
            .map_err(|e| format!("{name}: {e}"))
    }

    fn bool_true(msg: &zbus::Message) -> bool {
        msg.body().deserialize::<bool>().unwrap_or(false)
    }

    fn sleeping(msg: &zbus::Message) -> Option<OsEvent> {
        bool_true(msg).then_some(OsEvent::Sleeping)
    }

    fn locked(_msg: &zbus::Message) -> Option<OsEvent> {
        Some(OsEvent::ScreenLocked)
    }

    fn active(msg: &zbus::Message) -> Option<OsEvent> {
        bool_true(msg).then_some(OsEvent::ScreenLocked)
    }

    /// logind: `PrepareForSleep(true)` and the session `Lock` signal (system bus).
    pub struct Logind;

    impl OsLockSource for Logind {
        fn start(&self, sink: OsEventSink) -> Result<(), String> {
            let conn = Connection::system().map_err(|e| format!("logind: {e}"))?;
            watch(
                "logind-sleep",
                conn.clone(),
                "org.freedesktop.login1",
                obj(LOGIND_PATH)?,
                "org.freedesktop.login1.Manager",
                "PrepareForSleep",
                sink.clone(),
                sleeping,
            )?;
            let session = resolve_session(&conn)?;
            watch(
                "logind-lock",
                conn,
                "org.freedesktop.login1",
                session,
                "org.freedesktop.login1.Session",
                "Lock",
                sink,
                locked,
            )
        }
    }

    /// `org.freedesktop.ScreenSaver.ActiveChanged(true)` on the session bus, when available.
    pub struct ScreenSaver;

    impl OsLockSource for ScreenSaver {
        fn start(&self, sink: OsEventSink) -> Result<(), String> {
            let conn = Connection::session().map_err(|e| format!("screensaver: {e}"))?;
            watch(
                "screensaver",
                conn,
                "org.freedesktop.ScreenSaver",
                obj("/org/freedesktop/ScreenSaver")?,
                "org.freedesktop.ScreenSaver",
                "ActiveChanged",
                sink,
                active,
            )
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn session_lookup_falls_back_to_pid_then_reports_both() {
            let real = obj("/org/freedesktop/login1/session/_32").unwrap();
            let got = pick_session(|| Err("no name".into()), || Ok(real.clone())).unwrap();
            assert_eq!(got, real);
            let first = pick_session(|| Ok(real.clone()), || Err("unused".into())).unwrap();
            assert_eq!(first, real);
            let err = pick_session(|| Err("a".into()), || Err("b".into())).unwrap_err();
            assert!(err.contains('a') && err.contains('b'));
            assert!(obj("not a path").is_err());
        }
    }
}

// ---------------------------------------------------------------------------
// Windows: session-change and power notifications through a window subclass
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod windows_impl {
    use std::sync::OnceLock;

    use tauri::Manager;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::RemoteDesktop::{
        WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION,
    };
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        PBT_APMSUSPEND, WM_POWERBROADCAST, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK,
    };

    use super::{OsEvent, OsEventSink, OsLockSource};

    static SINK: OnceLock<OsEventSink> = OnceLock::new();
    const SUBCLASS_ID: usize = 0x46_49_4e; // "FIN"

    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if let Some(sink) = SINK.get() {
            if msg == WM_WTSSESSION_CHANGE && wparam.0 as u32 == WTS_SESSION_LOCK {
                sink(OsEvent::ScreenLocked);
            } else if msg == WM_POWERBROADCAST && wparam.0 as u32 == PBT_APMSUSPEND {
                sink(OsEvent::Sleeping);
            }
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    pub struct SessionNotifications {
        pub app: tauri::AppHandle,
    }

    impl OsLockSource for SessionNotifications {
        fn start(&self, sink: OsEventSink) -> Result<(), String> {
            let window = self
                .app
                .get_webview_window("main")
                .ok_or_else(|| "no main window".to_string())?;
            let raw = window.hwnd().map_err(|e| e.to_string())?;
            let hwnd = HWND(raw.0 as *mut core::ffi::c_void);
            let _ = SINK.set(sink);
            // SAFETY: `hwnd` is the live main window; the subclass proc is `extern "system"`
            // with the SUBCLASSPROC signature and reads only a process-wide static.
            unsafe {
                WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION)
                    .map_err(|e| e.to_string())?;
                if !SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0).as_bool() {
                    return Err("window subclass failed".into());
                }
            }
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------
// macOS: screen-lock distributed notification and workspace will-sleep
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod macos {
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2_app_kit::{NSWorkspace, NSWorkspaceWillSleepNotification};
    use objc2_foundation::{NSDistributedNotificationCenter, NSNotification, NSString};

    use super::{OsEvent, OsEventSink, OsLockSource};

    pub struct Notifications;

    impl OsLockSource for Notifications {
        fn start(&self, sink: OsEventSink) -> Result<(), String> {
            let locked_sink = sink.clone();
            let locked = RcBlock::new(move |_n: NonNull<NSNotification>| {
                locked_sink(OsEvent::ScreenLocked);
            });
            let sleep = RcBlock::new(move |_n: NonNull<NSNotification>| {
                sink(OsEvent::Sleeping);
            });
            // SAFETY: the blocks are `Fn` closures that only call a `Send + Sync` sink; the
            // observers are leaked on purpose so they live as long as the app.
            unsafe {
                let name = NSString::from_str("com.apple.screenIsLocked");
                let distributed = NSDistributedNotificationCenter::defaultCenter();
                let o1 = distributed.addObserverForName_object_queue_usingBlock(
                    Some(&name),
                    None,
                    None,
                    &locked,
                );
                std::mem::forget(o1);
                let center = NSWorkspace::sharedWorkspace().notificationCenter();
                let o2 = center.addObserverForName_object_queue_usingBlock(
                    Some(NSWorkspaceWillSleepNotification),
                    None,
                    None,
                    &sleep,
                );
                std::mem::forget(o2);
            }
            std::mem::forget(locked);
            std::mem::forget(sleep);
            Ok(())
        }
    }
}
