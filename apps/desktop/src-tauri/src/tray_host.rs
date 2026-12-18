pub const MAIN_WINDOW_LABEL: &str = "main";

pub fn hides_console_with_settings(label: &str) -> bool {
    label == MAIN_WINDOW_LABEL
}

pub fn should_prevent_exit(quitting: bool, tray_ready: bool, any_window_visible: bool) -> bool {
    !quitting && tray_ready && !any_window_visible
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    AllowClose,
    HideToTray,
    MinimizeToTaskbar,
}

pub fn decide_close_action(quitting: bool, tray_ready: bool) -> CloseAction {
    if quitting {
        CloseAction::AllowClose
    } else if tray_ready {
        CloseAction::HideToTray
    } else {
        CloseAction::MinimizeToTaskbar
    }
}

pub fn effective_tray_ready(tray_created: bool, host_available: bool) -> bool {
    tray_created && host_available
}

#[cfg(target_os = "linux")]
pub fn tray_host_available() -> bool {
    status_notifier_watcher_available() || xembed_tray_available()
}

#[cfg(not(target_os = "linux"))]
pub fn tray_host_available() -> bool {
    true
}

#[cfg(target_os = "linux")]
fn status_notifier_watcher_available() -> bool {
    use std::time::Duration;
    let Ok(connection) = dbus::blocking::Connection::new_session() else {
        return false;
    };
    for name in [
        "org.kde.StatusNotifierWatcher",
        "org.freedesktop.StatusNotifierWatcher",
    ] {
        let proxy = connection.with_proxy(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            Duration::from_millis(300),
        );
        let result: Result<(bool,), _> =
            proxy.method_call("org.freedesktop.DBus", "NameHasOwner", (name,));
        if matches!(result, Ok((true,))) {
            return true;
        }
    }
    false
}

#[cfg(target_os = "linux")]
fn xembed_tray_available() -> bool {
    use std::ffi::CString;
    let Some(display) = std::env::var_os("DISPLAY") else {
        return false;
    };
    if display.is_empty() {
        return false;
    }
    let Ok(lib) = x11_dl::xlib::Xlib::open() else {
        return false;
    };
    unsafe {
        let handle = (lib.XOpenDisplay)(std::ptr::null());
        if handle.is_null() {
            return false;
        }
        let screen = (lib.XDefaultScreen)(handle);
        let Some(atom_name) = CString::new(format!("_NET_SYSTEM_TRAY_S{screen}")).ok() else {
            (lib.XCloseDisplay)(handle);
            return false;
        };
        let atom = (lib.XInternAtom)(handle, atom_name.as_ptr(), 1);
        let owner = if atom == 0 {
            0
        } else {
            (lib.XGetSelectionOwner)(handle, atom)
        };
        (lib.XCloseDisplay)(handle);
        owner != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_action_prefers_hide_with_tray_and_minimize_without() {
        assert_eq!(decide_close_action(true, true), CloseAction::AllowClose);
        assert_eq!(decide_close_action(true, false), CloseAction::AllowClose);
        assert_eq!(decide_close_action(false, true), CloseAction::HideToTray);
        assert_eq!(
            decide_close_action(false, false),
            CloseAction::MinimizeToTaskbar
        );
    }

    #[test]
    fn tray_ready_requires_both_creation_and_host() {
        assert!(effective_tray_ready(true, true));
        assert!(!effective_tray_ready(true, false));
        assert!(!effective_tray_ready(false, true));
        assert!(!effective_tray_ready(false, false));
    }

    #[test]
    fn settings_close_hides_console_window() {
        assert!(hides_console_with_settings(MAIN_WINDOW_LABEL));
        assert!(!hides_console_with_settings("console"));
        assert!(!hides_console_with_settings("other"));
    }

    #[test]
    fn exit_is_prevented_only_when_tray_resident_with_hidden_windows() {
        assert!(should_prevent_exit(false, true, false));
        assert!(!should_prevent_exit(true, true, false));
        assert!(!should_prevent_exit(false, false, false));
        assert!(!should_prevent_exit(false, true, true));
    }
}
