use crate::browser;
use crate::health::fetch_health;
use crate::logs::append_log;
use crate::{config_or_default, show_settings_window, AppState};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const CONSOLE_WINDOW_LABEL: &str = "console";
pub const CONSOLE_WINDOW_TITLE: &str = "Agent Console · 控制台";
pub const SETTINGS_SENTINEL_PATH: &str = "/__agent_console_settings";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavigationDecision {
    Allow,
    OpenSettings,
    Block,
}

pub fn should_autoshow_console(hidden_launch: bool) -> bool {
    !hidden_launch
}

pub fn classify_console_navigation(target: &str, console_base: &str) -> NavigationDecision {
    if target == "about:blank" {
        return NavigationDecision::Allow;
    }
    let (Ok(target_url), Ok(base_url)) = (Url::parse(target), Url::parse(console_base)) else {
        return NavigationDecision::Block;
    };
    let same_origin = target_url.scheme() == base_url.scheme()
        && target_url.host_str() == base_url.host_str()
        && target_url.port_or_known_default() == base_url.port_or_known_default();
    if !same_origin {
        return NavigationDecision::Block;
    }
    if target_url.path() == SETTINGS_SENTINEL_PATH {
        return NavigationDecision::OpenSettings;
    }
    NavigationDecision::Allow
}

pub fn console_initialization_script() -> String {
    format!(
        r#"(function () {{
  var sentinel = "{sentinel}";
  function mount() {{
    if (window.location.protocol !== "http:" && window.location.protocol !== "https:") return;
    if (document.getElementById("ac-open-settings")) return;
    var btn = document.createElement("button");
    btn.id = "ac-open-settings";
    btn.type = "button";
    btn.textContent = "设置";
    btn.title = "打开 Agent Console 主机设置";
    btn.setAttribute("style", "position:fixed;right:14px;bottom:14px;z-index:2147483647;padding:8px 14px;border-radius:999px;border:1px solid rgba(255,255,255,0.25);background:#1f2937;color:#ffffff;font:600 12px/1.2 system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,0.35);opacity:0.92;");
    btn.addEventListener("click", function () {{
      window.location.href = sentinel;
    }});
    document.body.appendChild(btn);
  }}
  if (document.readyState === "loading") {{
    document.addEventListener("DOMContentLoaded", mount);
  }} else {{
    mount();
  }}
}})();"#,
        sentinel = SETTINGS_SENTINEL_PATH
    )
}

pub fn create_console_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let blank = Url::parse("about:blank").map_err(|e| format!("解析空白页地址失败: {e}"))?;
    let nav_handle = app.clone();
    let window = WebviewWindowBuilder::new(app, CONSOLE_WINDOW_LABEL, WebviewUrl::External(blank))
        .title(CONSOLE_WINDOW_TITLE)
        .inner_size(1280.0, 860.0)
        .min_inner_size(920.0, 640.0)
        .visible(false)
        .center()
        .initialization_script(console_initialization_script())
        .on_navigation(move |url| {
            let base = {
                let state = nav_handle.state::<Arc<AppState>>();
                browser::console_url(config_or_default(&state).port)
            };
            match classify_console_navigation(url.as_str(), &base) {
                NavigationDecision::Allow => true,
                NavigationDecision::OpenSettings => {
                    let handle = nav_handle.clone();
                    let _ = nav_handle.run_on_main_thread(move || {
                        show_settings_window(&handle);
                    });
                    false
                }
                NavigationDecision::Block => {
                    if let Some(state) = nav_handle.try_state::<Arc<AppState>>() {
                        append_log(
                            &state.paths.desktop_log,
                            &format!("已阻止内嵌控制台跳转到非本机地址: {url}"),
                        );
                    }
                    false
                }
            }
        })
        .build()
        .map_err(|e| format!("创建内嵌控制台窗口失败: {e}"))?;
    crate::attach_close_handler(&window, app);
    Ok(window)
}

pub fn show_console_window(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Arc<AppState>>();
    let port = config_or_default(&state).port;
    let url = browser::console_url(port);
    let window = match app.get_webview_window(CONSOLE_WINDOW_LABEL) {
        Some(window) => window,
        None => create_console_window(app)?,
    };
    let loaded_url = state.console_url.lock().ok().and_then(|g| g.clone());
    let host_ready = state.sidecar.is_running() && fetch_health(port).is_ok();
    if loaded_url.as_deref() != Some(url.as_str()) || !host_ready {
        let parsed = Url::parse(&url).map_err(|e| format!("解析控制台地址失败: {e}"))?;
        window
            .navigate(parsed)
            .map_err(|e| format!("加载控制台页面失败: {e}"))?;
        if let Ok(mut guard) = state.console_url.lock() {
            *guard = if host_ready { Some(url.clone()) } else { None };
        }
    }
    window.show().map_err(|e| format!("显示内嵌控制台失败: {e}"))?;
    let _ = window.unminimize();
    let _ = window.set_focus();
    append_log(&state.paths.desktop_log, &format!("显示内嵌控制台 {url}"));
    Ok(())
}

pub fn spawn_show_console(app: AppHandle) {
    thread::spawn(move || {
        if let Err(err) = show_console_window(&app) {
            if let Some(state) = app.try_state::<Arc<AppState>>() {
                append_log(
                    &state.paths.desktop_log,
                    &format!("显示内嵌控制台失败: {err}"),
                );
            }
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                show_settings_window(&handle);
            });
        }
    });
}

pub fn reload_console_if_loaded(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Arc<AppState>>();
    let loaded = state.console_url.lock().ok().and_then(|g| g.clone());
    if loaded.is_none() {
        return Ok(());
    }
    let Some(window) = app.get_webview_window(CONSOLE_WINDOW_LABEL) else {
        return Ok(());
    };
    let port = config_or_default(&state).port;
    let url = browser::console_url(port);
    if loaded.as_deref() == Some(url.as_str()) {
        return Ok(());
    }
    let parsed = Url::parse(&url).map_err(|e| format!("解析控制台地址失败: {e}"))?;
    window
        .navigate(parsed)
        .map_err(|e| format!("刷新内嵌控制台失败: {e}"))?;
    if let Ok(mut guard) = state.console_url.lock() {
        *guard = Some(url);
    }
    Ok(())
}

pub fn schedule_console_reload_after_restart(app: AppHandle, port: u16) {
    thread::spawn(move || {
        let mut ready = false;
        for _ in 0..80 {
            {
                let state = app.state::<Arc<AppState>>();
                if state.quitting.load(Ordering::SeqCst) {
                    return;
                }
                if state.sidecar.is_running() && fetch_health(port).is_ok() {
                    ready = true;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(150));
        }
        if !ready {
            return;
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Err(err) = reload_console_if_loaded(&handle) {
                if let Some(state) = handle.try_state::<Arc<AppState>>() {
                    append_log(
                        &state.paths.desktop_log,
                        &format!("刷新内嵌控制台失败: {err}"),
                    );
                }
            }
        });
    });
}

pub fn wait_for_host_then_show_console(app: AppHandle, port: u16, autoshow: bool) {
    thread::spawn(move || {
        let mut ready = false;
        for _ in 0..80 {
            {
                let state = app.state::<Arc<AppState>>();
                if state.quitting.load(Ordering::SeqCst) {
                    return;
                }
                let start_error = state.start_error.lock().ok().and_then(|g| g.clone());
                if start_error.is_some() && !state.sidecar.is_running() {
                    break;
                }
                if state.sidecar.is_running() && fetch_health(port).is_ok() {
                    ready = true;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(150));
        }
        if !ready {
            {
                let state = app.state::<Arc<AppState>>();
                if state.quitting.load(Ordering::SeqCst) {
                    return;
                }
                append_log(
                    &state.paths.desktop_log,
                    "等待 Host 就绪超时，未自动显示内嵌控制台",
                );
            }
            if autoshow {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let state = handle.state::<Arc<AppState>>();
                    if !state.quitting.load(Ordering::SeqCst) {
                        show_settings_window(&handle);
                    }
                });
            }
            return;
        }
        if autoshow {
            spawn_show_console(app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_allows_only_console_origin_and_settings_sentinel() {
        let base = browser::console_url(8787);
        assert_eq!(
            classify_console_navigation("http://127.0.0.1:8787/", &base),
            NavigationDecision::Allow
        );
        assert_eq!(
            classify_console_navigation("http://127.0.0.1:8787/app.js?v=1", &base),
            NavigationDecision::Allow
        );
        assert_eq!(
            classify_console_navigation("about:blank", &base),
            NavigationDecision::Allow
        );
        assert_eq!(
            classify_console_navigation("http://127.0.0.1:8787/__agent_console_settings", &base),
            NavigationDecision::OpenSettings
        );
        assert_eq!(
            classify_console_navigation("https://example.com/", &base),
            NavigationDecision::Block
        );
        assert_eq!(
            classify_console_navigation("http://127.0.0.1:9999/", &base),
            NavigationDecision::Block
        );
        assert_eq!(
            classify_console_navigation("http://localhost:8787/", &base),
            NavigationDecision::Block
        );
        assert_eq!(
            classify_console_navigation("javascript:alert(1)", &base),
            NavigationDecision::Block
        );
    }

    #[test]
    fn initialization_script_mounts_settings_entry_without_secrets() {
        let script = console_initialization_script();
        assert!(script.contains("ac-open-settings"));
        assert!(script.contains(SETTINGS_SENTINEL_PATH));
        assert!(!script.to_lowercase().contains("token"));
        assert!(script.contains("document.createElement"));
    }

    #[test]
    fn console_autoshows_for_normal_launch_but_not_hidden() {
        assert!(should_autoshow_console(false));
        assert!(!should_autoshow_console(true));
    }

    #[test]
    fn console_window_constants_are_stable() {
        assert_eq!(CONSOLE_WINDOW_LABEL, "console");
        assert!(CONSOLE_WINDOW_TITLE.contains("控制台"));
        assert!(browser::console_url(8787).starts_with("http://127.0.0.1:"));
    }
}
