pub mod browser;
pub mod config;
pub mod console_window;
pub mod health;
pub mod logs;
pub mod paths;
pub mod sidecar;
pub mod tray_host;
pub mod update;

use config::{
    backup_corrupt_config, host_config_changed, load_config, save_config as save_config_file,
    DesktopConfig,
};
use health::{
    fetch_devices, fetch_health, read_pairing_now, revoke_device as revoke_remote_device,
    DeviceInfo, HealthInfo, PairingInfo, ProbeCache,
};
use logs::{append_log, tail_lines};
use paths::UserPaths;
use sidecar::{resolve_resource_root, HostLaunchSpec, SidecarManager};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_opener::OpenerExt;
use update::{start_update_scheduler, updater_enabled_for_runtime, UpdateController, UpdateState};

pub struct AppState {
    pub paths: UserPaths,
    pub resource_root: PathBuf,
    pub config: Mutex<DesktopConfig>,
    pub sidecar: Arc<SidecarManager>,
    pub updater: Arc<UpdateController>,
    pub start_error: Mutex<Option<String>>,
    pub autostart_warning: Mutex<Option<String>>,
    pub tray: Mutex<Option<TrayIcon>>,
    pub quitting: AtomicBool,
    pub cleaned: AtomicBool,
    pub tray_ready: AtomicBool,
    pub console_url: Mutex<Option<String>>,
    pub health_cache: ProbeCache<HealthInfo>,
    pub devices_cache: ProbeCache<Vec<DeviceInfo>>,
}

const AUTOSTART_WARNING: &str = "开机自启设置失败，请检查系统权限后重试（详见 desktop.log）";
const HEALTH_CACHE_TTL: Duration = Duration::from_secs(1);
const HEALTH_ERROR_CACHE_TTL: Duration = Duration::from_millis(500);
const DEVICES_CACHE_TTL: Duration = Duration::from_secs(30);
const DEVICES_ERROR_CACHE_TTL: Duration = Duration::from_secs(5);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathsInfo {
    pub root: String,
    pub config_file: String,
    pub host_data_dir: String,
    pub logs_dir: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRuntimeState {
    pub process_running: bool,
    pub pid: Option<u32>,
    pub healthy: bool,
    pub status: String,
    pub port: u16,
    pub local_url: String,
    pub host_id: Option<String>,
    pub agent_version: Option<String>,
    pub host_name: Option<String>,
    pub protocol_version: Option<String>,
    pub adapters: serde_json::Value,
    pub pairing: Option<PairingInfo>,
    pub devices: Vec<DeviceInfo>,
    pub devices_error: Option<String>,
    pub last_error: Option<String>,
    pub uptime_ms: Option<i64>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopState {
    pub config: DesktopConfig,
    pub paths: PathsInfo,
    pub host: HostRuntimeState,
    pub update: UpdateState,
    pub app_version: String,
    pub data_dir: String,
    pub tray_ready: bool,
    pub autostart_warning: Option<String>,
}

pub(crate) fn config_or_default(state: &AppState) -> DesktopConfig {
    state
        .config
        .lock()
        .map(|c| c.clone())
        .unwrap_or_else(|_| DesktopConfig::default())
}

fn set_start_error(state: &AppState, message: Option<String>) {
    if let Ok(mut guard) = state.start_error.lock() {
        *guard = message;
    }
}

fn set_autostart_warning(state: &AppState, message: Option<String>) {
    if let Ok(mut guard) = state.autostart_warning.lock() {
        *guard = message;
    }
}

fn clear_probe_caches(state: &AppState) {
    state.health_cache.clear();
    state.devices_cache.clear();
}

fn start_host(state: &AppState) {
    clear_probe_caches(state);
    let config = config_or_default(state);
    match HostLaunchSpec::from_config(&config, &state.paths, &state.resource_root) {
        Ok(spec) => match state.sidecar.start(&spec) {
            Ok(pid) => {
                append_log(&state.paths.desktop_log, &format!("Host Agent 已启动 pid={pid}"));
                set_start_error(state, None);
            }
            Err(err) => {
                append_log(&state.paths.desktop_log, &format!("启动 Host Agent 失败: {err}"));
                set_start_error(state, Some(err));
            }
        },
        Err(err) => {
            append_log(&state.paths.desktop_log, &format!("准备 Host Agent 失败: {err}"));
            set_start_error(state, Some(err));
        }
    }
}

fn restart_host_internal(state: &AppState) {
    append_log(&state.paths.desktop_log, "重启 Host Agent");
    clear_probe_caches(state);
    state.sidecar.stop();
    thread::sleep(Duration::from_millis(120));
    start_host(state);
}

fn build_state(state: &AppState) -> DesktopState {
    let config = config_or_default(state);
    let pid = state.sidecar.pid();
    let process_running = pid.is_some();
    let uptime_ms = state.sidecar.uptime_ms();
    let mut healthy = false;
    let mut status = "stopped".to_string();
    let mut health_error = None;
    let mut host_id = None;
    let mut agent_version = None;
    let mut host_name = None;
    let mut protocol_version = None;
    let mut adapters = serde_json::Value::Null;
    if process_running {
        match state
            .health_cache
            .get_or_fetch(HEALTH_CACHE_TTL, HEALTH_ERROR_CACHE_TTL, || {
                fetch_health(config.port)
            })
        {
            Ok(info) => {
                healthy = true;
                status = "running".to_string();
                host_id = info.host_id;
                agent_version = info.agent_version;
                host_name = info.name;
                protocol_version = info.protocol_version;
                adapters = info.adapters;
            }
            Err(err) => {
                let recent = uptime_ms.map(|ms| ms < 8000).unwrap_or(false);
                status = if recent { "starting" } else { "unhealthy" }.to_string();
                health_error = Some(err);
            }
        }
    }
    let pairing = read_pairing_now(&state.paths.host_data_dir);
    let mut devices = Vec::new();
    let mut devices_error = None;
    if healthy && config.mode == "gateway" {
        match state
            .devices_cache
            .get_or_fetch(DEVICES_CACHE_TTL, DEVICES_ERROR_CACHE_TTL, || {
                fetch_devices(config.port, &state.paths.host_data_dir)
            })
        {
            Ok(list) => devices = list,
            Err(err) => devices_error = Some(err),
        }
    }
    let start_error = state.start_error.lock().ok().and_then(|g| g.clone());
    let last_error = if !process_running {
        start_error
    } else if status == "unhealthy" {
        health_error
    } else {
        None
    };
    let local_url = browser::console_url(config.port);
    let port = config.port;
    let autostart_warning = state.autostart_warning.lock().ok().and_then(|g| g.clone());
    DesktopState {
        config,
        paths: PathsInfo {
            root: state.paths.root.to_string_lossy().to_string(),
            config_file: state.paths.config_file.to_string_lossy().to_string(),
            host_data_dir: state.paths.host_data_dir.to_string_lossy().to_string(),
            logs_dir: state.paths.logs_dir.to_string_lossy().to_string(),
        },
        host: HostRuntimeState {
            process_running,
            pid,
            healthy,
            status,
            port,
            local_url,
            host_id,
            agent_version,
            host_name,
            protocol_version,
            adapters,
            pairing,
            devices,
            devices_error,
            last_error,
            uptime_ms,
        },
        update: state.updater.snapshot(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        data_dir: state.paths.root.to_string_lossy().to_string(),
        tray_ready: state.tray_ready.load(Ordering::SeqCst),
        autostart_warning,
    }
}

fn apply_autostart(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    let result = if enabled { manager.enable() } else { manager.disable() };
    result.map_err(|e| e.to_string())
}

fn open_console_external_internal(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Arc<AppState>>();
    let port = config_or_default(&state).port;
    let url = browser::console_url(port);
    append_log(&state.paths.desktop_log, &format!("在浏览器打开控制台 {url}"));
    match browser::open_url(&url) {
        Ok(program) => {
            append_log(&state.paths.desktop_log, &format!("已通过 {program} 打开控制台"));
            Ok(())
        }
        Err(failure) => {
            append_log(
                &state.paths.desktop_log,
                &format!("打开控制台失败，已尝试: {}", failure.attempted.join(", ")),
            );
            Err(failure.friendly)
        }
    }
}

fn reveal_window(app: &AppHandle, window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.show();
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    let _ = window.emit("window-shown", ());
    let _ = app;
}

#[cfg(target_os = "macos")]
fn schedule_macos_tray_policy(app: &AppHandle, tray_created: bool) {
    let handle = app.clone();
    let hide_dock = tray_host::macos_should_hide_dock(tray_created);
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(tray_host::MACOS_ACTIVATION_SWITCH_DELAY_MS));
        let inner = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if hide_dock {
                if let Err(err) =
                    inner.set_activation_policy(tauri::ActivationPolicy::Accessory)
                {
                    if let Some(state) = inner.try_state::<Arc<AppState>>() {
                        append_log(
                            &state.paths.desktop_log,
                            &format!("设置菜单栏托盘模式失败: {err}"),
                        );
                    }
                    return;
                }
                let _ = inner.set_dock_visibility(false);
                if let Some(state) = inner.try_state::<Arc<AppState>>() {
                    append_log(&state.paths.desktop_log, "macOS 菜单栏托盘模式已启用");
                }
            } else if let Some(state) = inner.try_state::<Arc<AppState>>() {
                append_log(
                    &state.paths.desktop_log,
                    "托盘创建失败，保持 Dock 图标显示",
                );
            }
        });
    });
}

pub(crate) fn show_settings_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(tray_host::MAIN_WINDOW_LABEL) {
        reveal_window(app, &window);
        return;
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == tray_host::MAIN_WINDOW_LABEL)
        .cloned();
    let Some(config) = config else {
        return;
    };
    match WebviewWindowBuilder::from_config(app, &config).and_then(|builder| builder.build()) {
        Ok(window) => {
            attach_close_handler(&window, app);
            reveal_window(app, &window);
        }
        Err(err) => {
            if let Some(state) = app.try_state::<Arc<AppState>>() {
                append_log(
                    &state.paths.desktop_log,
                    &format!("重新创建设置窗口失败: {err}"),
                );
            }
        }
    }
}

fn hide_window_to_tray(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.emit("window-hidden", ());
        let _ = window.hide();
    }
}

pub(crate) fn attach_close_handler(window: &tauri::WebviewWindow, app_handle: &AppHandle) {
    let close_handle = app_handle.clone();
    let label = window.label().to_string();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let st = close_handle.state::<Arc<AppState>>();
            let action = tray_host::decide_close_action(
                st.quitting.load(Ordering::SeqCst),
                st.tray_ready.load(Ordering::SeqCst),
            );
            match action {
                tray_host::CloseAction::AllowClose => {}
                tray_host::CloseAction::HideToTray => {
                    api.prevent_close();
                    hide_window_to_tray(&close_handle, &label);
                    if tray_host::hides_console_with_settings(&label) {
                        hide_window_to_tray(
                            &close_handle,
                            console_window::CONSOLE_WINDOW_LABEL,
                        );
                        append_log(&st.paths.desktop_log, "关闭设置窗口，已隐藏到托盘");
                    }
                    if let Some(tray) = st.tray.lock().ok().and_then(|guard| guard.clone()) {
                        let _ = tray.set_visible(true);
                    }
                }
                tray_host::CloseAction::MinimizeToTaskbar => {
                    api.prevent_close();
                    if let Some(w) = close_handle.get_webview_window(&label) {
                        let _ = w.unminimize();
                        let _ = w.minimize();
                    }
                    if label == tray_host::MAIN_WINDOW_LABEL {
                        append_log(
                            &st.paths.desktop_log,
                            "未检测到系统托盘宿主，关闭窗口已最小化到任务栏",
                        );
                    } else {
                        append_log(
                            &st.paths.desktop_log,
                            &format!("未检测到系统托盘宿主，关闭窗口({label})已最小化到任务栏"),
                        );
                    }
                    let _ = close_handle.emit("tray-unavailable", ());
                }
            }
        }
    });
}

fn cleanup_and_exit(app: &AppHandle, state: &AppState) {
    state.quitting.store(true, Ordering::SeqCst);
    if !state.cleaned.swap(true, Ordering::SeqCst) {
        append_log(&state.paths.desktop_log, "退出应用，停止 Host Agent");
        state.sidecar.stop();
    }
    app.exit(0);
}

fn setup_tray(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let settings_item = MenuItem::with_id(
        app,
        tray_host::TRAY_OPEN_SETTINGS_ID,
        tray_host::TRAY_OPEN_SETTINGS_LABEL,
        true,
        None::<&str>,
    )?;
    let open_item = MenuItem::with_id(
        app,
        tray_host::TRAY_OPEN_CONSOLE_ID,
        tray_host::TRAY_OPEN_CONSOLE_LABEL,
        true,
        None::<&str>,
    )?;
    let open_browser_item = MenuItem::with_id(
        app,
        tray_host::TRAY_OPEN_CONSOLE_BROWSER_ID,
        tray_host::TRAY_OPEN_CONSOLE_BROWSER_LABEL,
        true,
        None::<&str>,
    )?;
    let pairing_item = MenuItem::with_id(
        app,
        tray_host::TRAY_SHOW_PAIRING_ID,
        tray_host::TRAY_SHOW_PAIRING_LABEL,
        true,
        None::<&str>,
    )?;
    let update_item = MenuItem::with_id(
        app,
        tray_host::TRAY_CHECK_UPDATE_ID,
        tray_host::TRAY_CHECK_UPDATE_LABEL,
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(
        app,
        tray_host::TRAY_QUIT_ID,
        tray_host::TRAY_QUIT_LABEL,
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(
        app,
        &[
            &settings_item,
            &open_item,
            &open_browser_item,
            &pairing_item,
            &update_item,
            &separator,
            &quit_item,
        ],
    )?;
    let builder = TrayIconBuilder::with_id(tray_host::TRAY_ID)
        .tooltip("Agent Console")
        .menu(&menu)
        .autosave_name(tray_host::TRAY_AUTOSAVE_NAME)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            tray_host::TRAY_OPEN_SETTINGS_ID => {
                show_settings_window(app);
            }
            tray_host::TRAY_OPEN_CONSOLE_ID => {
                console_window::spawn_show_console(app.clone());
            }
            tray_host::TRAY_OPEN_CONSOLE_BROWSER_ID => {
                if let Err(err) = open_console_external_internal(app) {
                    let state = app.state::<Arc<AppState>>();
                    append_log(
                        &state.paths.desktop_log,
                        &format!("在浏览器打开控制台失败: {err}"),
                    );
                }
            }
            tray_host::TRAY_SHOW_PAIRING_ID => {
                show_settings_window(app);
                let _ = app.emit("show-pairing", ());
            }
            tray_host::TRAY_CHECK_UPDATE_ID => {
                let state = app.state::<Arc<AppState>>();
                state.updater.check_now(true);
            }
            tray_host::TRAY_QUIT_ID => {
                let state = app.state::<Arc<AppState>>();
                cleanup_and_exit(app, state.inner());
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_settings_window(tray.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    let builder = {
        let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
        builder.icon_templated(icon)
    };
    #[cfg(not(target_os = "macos"))]
    let builder = {
        let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/128x128.png"))?;
        builder.icon(icon)
    };
    let tray = builder.build(app)?;
    Ok(tray)
}

#[tauri::command]
fn get_desktop_state(state: State<'_, Arc<AppState>>) -> DesktopState {
    build_state(state.inner())
}

#[tauri::command]
fn get_window_visible(window: tauri::WebviewWindow) -> bool {
    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
}

#[tauri::command]
fn save_config(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    config: DesktopConfig,
) -> Result<DesktopState, String> {
    let previous = config_or_default(state.inner());
    let saved = save_config_file(&state.paths.config_file, &config)?;
    if let Ok(mut guard) = state.config.lock() {
        *guard = saved.clone();
    }
    clear_probe_caches(state.inner());
    append_log(
        &state.paths.desktop_log,
        &format!(
            "保存配置 mode={} port={} autoStart={} autoUpdate={}",
            saved.mode, saved.port, saved.auto_start, saved.auto_update
        ),
    );
    if let Err(err) = apply_autostart(&app, saved.auto_start) {
        append_log(&state.paths.desktop_log, &format!("应用开机自启设置失败: {err}"));
        set_autostart_warning(state.inner(), Some(AUTOSTART_WARNING.to_string()));
    } else {
        set_autostart_warning(state.inner(), None);
    }
    state.updater.set_enabled(saved.auto_update);
    if host_config_changed(&previous, &saved) || !state.sidecar.is_running() {
        restart_host_internal(state.inner());
        console_window::schedule_console_reload_after_restart(app.clone(), saved.port);
    }
    Ok(build_state(state.inner()))
}

#[tauri::command]
fn restart_host(app: AppHandle, state: State<'_, Arc<AppState>>) -> DesktopState {
    restart_host_internal(state.inner());
    let port = config_or_default(state.inner()).port;
    console_window::schedule_console_reload_after_restart(app, port);
    build_state(state.inner())
}

#[tauri::command]
fn revoke_device(
    state: State<'_, Arc<AppState>>,
    device_id: String,
) -> Result<(), String> {
    let config = config_or_default(state.inner());
    if config.mode != "gateway" {
        return Err("仅网关模式可管理已连接设备".to_string());
    }
    revoke_remote_device(config.port, &state.paths.host_data_dir, &device_id)?;
    state.devices_cache.clear();
    append_log(
        &state.paths.desktop_log,
        &format!("已移除已连接设备 deviceId={}", device_id.trim()),
    );
    Ok(())
}

#[tauri::command]
async fn open_console(app: AppHandle) -> Result<(), String> {
    console_window::show_console_window(&app)
}

#[tauri::command]
fn open_console_external(app: AppHandle) -> Result<(), String> {
    open_console_external_internal(&app)
}

#[tauri::command]
fn open_data_dir(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let _ = state.paths.ensure();
    app.opener()
        .open_path(state.paths.root.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("打开数据目录失败: {e}"))
}

#[tauri::command]
fn open_logs_dir(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let _ = state.paths.ensure();
    app.opener()
        .open_path(state.paths.logs_dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("打开日志目录失败: {e}"))
}

#[tauri::command]
fn read_log(state: State<'_, Arc<AppState>>, log: String, lines: Option<usize>) -> Result<String, String> {
    let path = state
        .paths
        .log_for(&log)
        .ok_or_else(|| format!("未知日志类型: {log}"))?;
    let limit = lines.unwrap_or(200).clamp(1, 2000);
    Ok(tail_lines(path, limit, 256 * 1024))
}

#[tauri::command]
fn check_update(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    if !state.updater.snapshot().configured {
        return Err(update::UPDATER_DISABLED_MESSAGE.to_string());
    }
    state.updater.check_now(true);
    Ok(())
}

#[tauri::command]
fn install_update(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let snapshot = state.updater.snapshot();
    if !snapshot.can_install() {
        return Err("没有已下载的更新".to_string());
    }
    state.quitting.store(true, Ordering::SeqCst);
    if !state.cleaned.swap(true, Ordering::SeqCst) {
        append_log(&state.paths.desktop_log, "安装更新前停止 Host Agent");
        state.sidecar.stop();
    }
    let result = state.updater.install_pending();
    if let Err(err) = result {
        state.cleaned.store(false, Ordering::SeqCst);
        state.quitting.store(false, Ordering::SeqCst);
        start_host(state.inner());
        return Err(err);
    }
    #[cfg(windows)]
    {
        app.exit(0);
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
    Ok(())
}

#[tauri::command]
fn quit_app(app: AppHandle, state: State<'_, Arc<AppState>>) {
    cleanup_and_exit(&app, state.inner());
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || show_settings_window(&handle));
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_desktop_state,
            get_window_visible,
            save_config,
            restart_host,
            revoke_device,
            open_console,
            open_console_external,
            open_data_dir,
            open_logs_dir,
            read_log,
            check_update,
            install_update,
            quit_app
        ])
        .setup(|app| {
            let app_handle = app.handle().clone();
            let paths = UserPaths::resolve();
            paths
                .ensure()
                .map_err(|e| format!("创建数据目录失败: {e}"))?;
            let config = match load_config(&paths.config_file) {
                Ok(cfg) => cfg,
                Err(err) => {
                    append_log(&paths.desktop_log, &format!("读取配置失败，使用默认配置: {err}"));
                    if let Some(backup) = backup_corrupt_config(&paths.config_file) {
                        append_log(
                            &paths.desktop_log,
                            &format!("已备份损坏配置到 {}", backup.display()),
                        );
                    }
                    let default_cfg = DesktopConfig::default();
                    match save_config_file(&paths.config_file, &default_cfg) {
                        Ok(_) => append_log(&paths.desktop_log, "已重写默认配置"),
                        Err(save_err) => {
                            append_log(&paths.desktop_log, &format!("写入默认配置失败: {save_err}"));
                        }
                    }
                    default_cfg
                }
            };
            if !paths.config_file.exists() {
                if let Err(err) = save_config_file(&paths.config_file, &config) {
                    append_log(&paths.desktop_log, &format!("写入默认配置失败: {err}"));
                }
            }
            let resource_dir = app
                .path()
                .resource_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let dev_resources = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");
            let resource_root = resolve_resource_root(&resource_dir, &dev_resources);
            append_log(
                &paths.desktop_log,
                &format!(
                    "启动 Agent Console 桌面应用 version={} dataDir={} resources={}",
                    env!("CARGO_PKG_VERSION"),
                    paths.root.display(),
                    resource_root.display()
                ),
            );
            let updater_enabled = updater_enabled_for_runtime(&app_handle);
            let update_state = UpdateState::new(env!("CARGO_PKG_VERSION"), config.auto_update, updater_enabled);
            let updater = Arc::new(UpdateController::new(
                app_handle.clone(),
                paths.update_log.clone(),
                update_state,
            ));
            let sidecar = Arc::new(SidecarManager::new(paths.host_log.clone()));
            let state = Arc::new(AppState {
                paths,
                resource_root,
                config: Mutex::new(config.clone()),
                sidecar,
                updater,
                start_error: Mutex::new(None),
                autostart_warning: Mutex::new(None),
                tray: Mutex::new(None),
                quitting: AtomicBool::new(false),
                cleaned: AtomicBool::new(false),
                tray_ready: AtomicBool::new(false),
                console_url: Mutex::new(None),
                health_cache: ProbeCache::new(),
                devices_cache: ProbeCache::new(),
            });
            app.manage(state.clone());
            start_host(&state);
            if config.auto_start {
                if let Err(err) = apply_autostart(&app_handle, true) {
                    append_log(&state.paths.desktop_log, &format!("应用开机自启设置失败: {err}"));
                    set_autostart_warning(&state, Some(AUTOSTART_WARNING.to_string()));
                }
            }
            let tray_created = match setup_tray(&app_handle) {
                Ok(tray) => {
                    if let Ok(mut guard) = state.tray.lock() {
                        *guard = Some(tray);
                    }
                    append_log(&state.paths.desktop_log, "托盘图标已创建");
                    true
                }
                Err(err) => {
                    append_log(
                        &state.paths.desktop_log,
                        &format!("创建托盘失败（将不常驻托盘）: {err}"),
                    );
                    false
                }
            };
            let host_available = tray_host::tray_host_available();
            let tray_ready = tray_host::effective_tray_ready(tray_created, host_available);
            state.tray_ready.store(tray_ready, Ordering::SeqCst);
            if tray_created && !host_available {
                append_log(
                    &state.paths.desktop_log,
                    "未检测到系统托盘宿主，关闭窗口将最小化到任务栏",
                );
            }
            #[cfg(target_os = "macos")]
            schedule_macos_tray_policy(&app_handle, tray_created);
            if let Some(window) = app_handle.get_webview_window(tray_host::MAIN_WINDOW_LABEL) {
                attach_close_handler(&window, &app_handle);
            }
            if let Err(err) = console_window::create_console_window(&app_handle) {
                append_log(
                    &state.paths.desktop_log,
                    &format!("创建内嵌控制台窗口失败: {err}"),
                );
            }
            let hidden = std::env::args().any(|arg| arg == "--hidden");
            let tray_ready = state.tray_ready.load(Ordering::SeqCst);
            if hidden && !tray_ready {
                show_settings_window(&app_handle);
            }
            console_window::wait_for_host_then_show_console(
                app_handle.clone(),
                config.port,
                console_window::should_autoshow_console(hidden),
            );
            start_update_scheduler(state.updater.clone());
            #[cfg(unix)]
            {
                let term = Arc::new(AtomicBool::new(false));
                let _ = signal_hook::flag::register(signal_hook::consts::SIGTERM, term.clone());
                let _ = signal_hook::flag::register(signal_hook::consts::SIGINT, term.clone());
                let handle = app_handle.clone();
                thread::spawn(move || {
                    while !term.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(50));
                    }
                    let st = handle.state::<Arc<AppState>>();
                    st.quitting.store(true, Ordering::SeqCst);
                    if !st.cleaned.swap(true, Ordering::SeqCst) {
                        append_log(&st.paths.desktop_log, "收到退出信号，停止 Host Agent");
                        st.sidecar.stop();
                    }
                    handle.exit(0);
                });
            }
            Ok(())
        });
    let app = builder
        .build(tauri::generate_context!())
        .expect("初始化 Agent Console 桌面应用失败");
    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { code, api, .. } => {
            if code.is_none() {
                if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                    let any_visible = app_handle
                        .webview_windows()
                        .values()
                        .any(|window| window.is_visible().unwrap_or(false));
                    if tray_host::should_prevent_exit(
                        state.quitting.load(Ordering::SeqCst),
                        state.tray_ready.load(Ordering::SeqCst),
                        any_visible,
                    ) {
                        api.prevent_exit();
                        return;
                    }
                }
            }
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                if !state.cleaned.swap(true, Ordering::SeqCst) {
                    state.quitting.store(true, Ordering::SeqCst);
                    append_log(&state.paths.desktop_log, "应用退出，停止 Host Agent");
                    state.sidecar.stop();
                }
            }
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                if !state.cleaned.swap(true, Ordering::SeqCst) {
                    state.quitting.store(true, Ordering::SeqCst);
                    append_log(&state.paths.desktop_log, "应用退出，停止 Host Agent");
                    state.sidecar.stop();
                }
            }
        }
        _ => {}
    });
}
