pub const MAIN_WINDOW_LABEL: &str = "main";
pub const TRAY_ID: &str = "agent-console-tray";
pub const TRAY_AUTOSAVE_NAME: &str = "com.agentconsole.desktop.tray";
pub const TRAY_OPEN_SETTINGS_ID: &str = "open-settings";
pub const TRAY_OPEN_SETTINGS_LABEL: &str = "打开设置";
pub const TRAY_OPEN_CONSOLE_ID: &str = "open-console";
pub const TRAY_OPEN_CONSOLE_LABEL: &str = "打开控制台";
pub const TRAY_OPEN_CONSOLE_BROWSER_ID: &str = "open-console-browser";
pub const TRAY_OPEN_CONSOLE_BROWSER_LABEL: &str = "在浏览器中打开控制台";
pub const TRAY_SHOW_PAIRING_ID: &str = "show-pairing";
pub const TRAY_SHOW_PAIRING_LABEL: &str = "显示配对码";
pub const TRAY_CHECK_UPDATE_ID: &str = "check-update";
pub const TRAY_CHECK_UPDATE_LABEL: &str = "检查更新";
pub const TRAY_QUIT_ID: &str = "quit";
pub const TRAY_QUIT_LABEL: &str = "退出";
pub const MACOS_ACTIVATION_SWITCH_DELAY_MS: u64 = 250;

pub fn macos_should_hide_dock(tray_created: bool) -> bool {
    tray_created
}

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

    #[test]
    fn tray_menu_exposes_open_settings_and_quit() {
        assert_eq!(TRAY_OPEN_SETTINGS_ID, "open-settings");
        assert_eq!(TRAY_OPEN_SETTINGS_LABEL, "打开设置");
        assert_eq!(TRAY_QUIT_ID, "quit");
        assert_eq!(TRAY_QUIT_LABEL, "退出");
        let labels = [
            TRAY_OPEN_SETTINGS_LABEL,
            TRAY_OPEN_CONSOLE_LABEL,
            TRAY_OPEN_CONSOLE_BROWSER_LABEL,
            TRAY_SHOW_PAIRING_LABEL,
            TRAY_CHECK_UPDATE_LABEL,
            TRAY_QUIT_LABEL,
        ];
        assert!(labels.contains(&"打开设置"));
        assert!(labels.contains(&"退出"));
        let ids = [
            TRAY_OPEN_SETTINGS_ID,
            TRAY_OPEN_CONSOLE_ID,
            TRAY_OPEN_CONSOLE_BROWSER_ID,
            TRAY_SHOW_PAIRING_ID,
            TRAY_CHECK_UPDATE_ID,
            TRAY_QUIT_ID,
        ];
        for (index, id) in ids.iter().enumerate() {
            assert!(!id.is_empty());
            assert!(!ids[..index].contains(id));
        }
    }

    #[test]
    fn macos_only_hides_dock_after_tray_is_created() {
        assert!(macos_should_hide_dock(true));
        assert!(!macos_should_hide_dock(false));
        assert!(MACOS_ACTIVATION_SWITCH_DELAY_MS >= 100);
        assert!(!TRAY_AUTOSAVE_NAME.is_empty());
    }

    #[test]
    fn tray_template_icon_is_non_blank_and_transparent() {
        let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))
            .expect("template tray icon should decode");
        assert!(icon.width() >= 32);
        assert_eq!(icon.width(), icon.height());
        let pixels = icon.rgba();
        assert!(pixels.chunks_exact(4).any(|px| px[3] == 0));
        assert!(pixels.chunks_exact(4).any(|px| px[3] >= 200));
    }
}
