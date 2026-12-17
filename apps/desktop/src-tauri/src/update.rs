use crate::logs::{append_log, now_ms};
use serde::Serialize;
use std::env;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};

pub const DEFAULT_INITIAL_DELAY_MS: u64 = 20_000;
pub const DEFAULT_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000;
pub const PUBKEY_PLACEHOLDER: &str = "REPLACE_WITH_TAURI_SIGNER_PUBLIC_KEY";
pub const UPDATER_DISABLED_MESSAGE: &str = "自动更新未启用（开发构建或未配置签名公钥）";

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub status: String,
    pub enabled: bool,
    pub configured: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub progress: Option<f64>,
    pub error: Option<String>,
    pub last_checked_ms: Option<i64>,
}

impl UpdateState {
    pub fn new(current_version: &str, enabled: bool, configured: bool) -> Self {
        Self {
            status: if configured { "idle".to_string() } else { "disabled".to_string() },
            enabled,
            configured,
            current_version: current_version.to_string(),
            version: None,
            notes: None,
            progress: None,
            error: None,
            last_checked_ms: None,
        }
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        if !self.configured {
            self.status = "disabled".to_string();
        } else if self.status == "disabled" {
            self.status = "idle".to_string();
        }
    }

    pub fn begin_check(&mut self, now: i64) -> Result<(), String> {
        if !self.configured {
            return Err(UPDATER_DISABLED_MESSAGE.to_string());
        }
        self.status = "checking".to_string();
        self.error = None;
        self.version = None;
        self.notes = None;
        self.progress = None;
        self.last_checked_ms = Some(now);
        Ok(())
    }

    pub fn on_available(&mut self, version: String, notes: Option<String>) {
        self.status = "available".to_string();
        self.version = Some(version);
        self.notes = notes;
        self.progress = None;
        self.error = None;
    }

    pub fn on_downloading(&mut self) {
        self.status = "downloading".to_string();
        self.progress = Some(0.0);
        self.error = None;
    }

    pub fn on_progress(&mut self, downloaded: u64, total: Option<u64>) -> Option<f64> {
        if self.status != "downloading" {
            self.on_downloading();
        }
        let percent = match total {
            Some(total) if total > 0 => {
                let value = ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0);
                (value * 10.0).round() / 10.0
            }
            _ => 0.0,
        };
        self.progress = Some(percent);
        Some(percent)
    }

    pub fn on_downloaded(&mut self, version: String) {
        self.status = "downloaded".to_string();
        self.version = Some(version);
        self.progress = Some(100.0);
        self.error = None;
    }

    pub fn on_up_to_date(&mut self) {
        self.status = "up-to-date".to_string();
        self.version = None;
        self.notes = None;
        self.progress = None;
        self.error = None;
    }

    pub fn on_error(&mut self, message: String) {
        self.status = "error".to_string();
        self.error = Some(message);
        self.progress = None;
    }

    pub fn can_install(&self) -> bool {
        self.status == "downloaded"
    }

    pub fn should_auto_check(&self) -> bool {
        self.enabled && self.configured
    }
}

pub fn is_updater_configured(pubkey: &str) -> bool {
    let trimmed = pubkey.trim();
    !trimmed.is_empty() && !trimmed.contains("REPLACE_WITH")
}

pub fn updater_active(packaged: bool, force_env: Option<&str>, configured: bool) -> bool {
    configured && (packaged || force_env == Some("1"))
}

fn read_updater_config(app: &AppHandle) -> (String, Vec<String>) {
    let Some(cfg) = app.config().plugins.0.get("updater") else {
        return (String::new(), Vec::new());
    };
    let pubkey = cfg
        .get("pubkey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let endpoints = cfg
        .get("endpoints")
        .and_then(|v| v.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    (pubkey, endpoints)
}

pub fn updater_enabled_for_runtime(app: &AppHandle) -> bool {
    let (pubkey, endpoints) = read_updater_config(app);
    let configured = is_updater_configured(&pubkey) && !endpoints.is_empty();
    let force = env::var("AGENT_CONSOLE_FORCE_UPDATER").ok();
    updater_active(!cfg!(debug_assertions), force.as_deref(), configured)
}

struct PendingUpdate {
    update: Update,
    bytes: Vec<u8>,
}

pub struct UpdateController {
    app: AppHandle,
    log_path: PathBuf,
    state: Mutex<UpdateState>,
    pending: Mutex<Option<PendingUpdate>>,
    busy: AtomicBool,
}

impl UpdateController {
    pub fn new(app: AppHandle, log_path: PathBuf, state: UpdateState) -> Self {
        Self {
            app,
            log_path,
            state: Mutex::new(state),
            pending: Mutex::new(None),
            busy: AtomicBool::new(false),
        }
    }

    pub fn snapshot(&self) -> UpdateState {
        self.state.lock().map(|s| s.clone()).unwrap_or_else(|_| UpdateState {
            status: "error".to_string(),
            enabled: false,
            configured: false,
            current_version: String::new(),
            version: None,
            notes: None,
            progress: None,
            error: Some("更新状态锁已损坏".to_string()),
            last_checked_ms: None,
        })
    }

    pub fn set_enabled(&self, enabled: bool) {
        if let Ok(mut state) = self.state.lock() {
            state.set_enabled(enabled);
        }
    }

    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    fn log(&self, message: &str) {
        append_log(&self.log_path, message);
    }

    pub fn check_now(self: &Arc<Self>, manual: bool) {
        {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            if !state.configured {
                state.error = Some(UPDATER_DISABLED_MESSAGE.to_string());
                self.log("跳过更新检查：未启用或未配置签名公钥");
                return;
            }
            if !state.enabled && !manual {
                return;
            }
        }
        if self.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let Ok(mut state) = self.state.lock() else {
                self.busy.store(false, Ordering::SeqCst);
                return;
            };
            if let Err(err) = state.begin_check(now_ms()) {
                state.error = Some(err.clone());
                drop(state);
                self.log(&format!("跳过更新检查：{err}"));
                self.busy.store(false, Ordering::SeqCst);
                return;
            }
        }
        self.log("开始检查更新");
        let this = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            this.run_check().await;
            this.busy.store(false, Ordering::SeqCst);
        });
    }

    async fn run_check(self: &Arc<Self>) {
        let updater = match self.app.updater() {
            Ok(u) => u,
            Err(err) => {
                self.set_error(format!("初始化更新器失败: {err}"));
                return;
            }
        };
        let update = match updater.check().await {
            Ok(Some(update)) => update,
            Ok(None) => {
                if let Ok(mut state) = self.state.lock() {
                    state.on_up_to_date();
                }
                self.log("当前已是最新版本");
                return;
            }
            Err(err) => {
                self.set_error(format!("检查更新失败: {err}"));
                return;
            }
        };
        let version = update.version.clone();
        let notes = update.body.clone();
        if let Ok(mut state) = self.state.lock() {
            state.on_available(version.clone(), notes);
        }
        self.log(&format!("发现新版本 v{version}，开始后台下载"));
        self.download_update(update).await;
    }

    async fn download_update(self: &Arc<Self>, update: Update) {
        let version = update.version.clone();
        if let Ok(mut state) = self.state.lock() {
            state.on_downloading();
        }
        let mut downloaded: u64 = 0;
        let mut last_reported = -1.0_f64;
        let result = update
            .download(
                |chunk_len, content_len| {
                    downloaded += chunk_len as u64;
                    let percent = match content_len {
                        Some(total) if total > 0 => {
                            (downloaded as f64 / total as f64 * 100.0).clamp(0.0, 100.0)
                        }
                        _ => 0.0,
                    };
                    if last_reported < 0.0 || percent - last_reported >= 1.0 || percent >= 100.0 {
                        last_reported = percent;
                        if let Ok(mut state) = self.state.lock() {
                            state.on_progress(downloaded, content_len);
                        }
                    }
                },
                || {},
            )
            .await;
        match result {
            Ok(bytes) => {
                if let Ok(mut state) = self.state.lock() {
                    state.on_downloaded(version.clone());
                }
                if let Ok(mut pending) = self.pending.lock() {
                    *pending = Some(PendingUpdate { update, bytes });
                }
                self.log(&format!("新版本 v{version} 下载完成，等待重启安装"));
            }
            Err(err) => {
                self.set_error(format!("下载更新失败: {err}"));
            }
        }
    }

    fn set_error(&self, message: String) {
        self.log(&message);
        if let Ok(mut state) = self.state.lock() {
            state.on_error(message);
        }
    }

    pub fn install_pending(&self) -> Result<(), String> {
        let pending = {
            let mut guard = self.pending.lock().map_err(|_| "更新缓存锁已损坏".to_string())?;
            guard.take()
        };
        let Some(PendingUpdate { update, bytes }) = pending else {
            return Err("没有已下载的更新".to_string());
        };
        self.log("开始安装已下载的更新");
        let result = update.install(&bytes);
        if let Err(err) = result {
            let message = format!("安装更新失败: {err}");
            self.set_error(message.clone());
            return Err(message);
        }
        #[cfg(windows)]
        {
            return Ok(());
        }
        #[cfg(not(windows))]
        {
            self.app.restart()
        }
    }
}

pub fn start_update_scheduler(controller: Arc<UpdateController>) {
    let initial_delay = env::var("AGENT_CONSOLE_UPDATE_INITIAL_DELAY_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(DEFAULT_INITIAL_DELAY_MS);
    let interval = env::var("AGENT_CONSOLE_UPDATE_INTERVAL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_INTERVAL_MS);
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(initial_delay));
        loop {
            if controller.snapshot().should_auto_check() {
                controller.check_now(false);
            }
            thread::sleep(Duration::from_millis(interval));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_transitions_through_check_and_download() {
        let mut state = UpdateState::new("0.1.0", true, true);
        assert_eq!(state.status, "idle");
        assert!(state.begin_check(1234).is_ok());
        assert_eq!(state.status, "checking");
        assert_eq!(state.last_checked_ms, Some(1234));
        state.on_available("0.2.0".into(), Some("notes".into()));
        assert_eq!(state.status, "available");
        assert_eq!(state.version.as_deref(), Some("0.2.0"));
        state.on_downloading();
        assert_eq!(state.progress, Some(0.0));
        assert_eq!(state.on_progress(50, Some(100)), Some(50.0));
        assert_eq!(state.on_progress(51, Some(100)), Some(51.0));
        state.on_downloaded("0.2.0".into());
        assert!(state.can_install());
        assert_eq!(state.progress, Some(100.0));
    }

    #[test]
    fn state_handles_up_to_date_and_errors() {
        let mut state = UpdateState::new("0.1.0", true, true);
        state.on_available("0.2.0".into(), None);
        state.on_up_to_date();
        assert_eq!(state.status, "up-to-date");
        assert!(state.version.is_none());
        assert!(!state.can_install());
        state.on_error("boom".into());
        assert_eq!(state.status, "error");
        assert_eq!(state.error.as_deref(), Some("boom"));
        assert!(state.progress.is_none());
    }

    #[test]
    fn disabled_when_not_configured_and_toggle_keeps_disabled() {
        let mut state = UpdateState::new("0.1.0", false, false);
        assert_eq!(state.status, "disabled");
        assert_eq!(state.begin_check(1).unwrap_err(), UPDATER_DISABLED_MESSAGE);
        assert_eq!(UPDATER_DISABLED_MESSAGE, "自动更新未启用（开发构建或未配置签名公钥）");
        state.set_enabled(true);
        assert_eq!(state.status, "disabled");
        assert!(!state.should_auto_check());
    }

    #[test]
    fn toggle_controls_auto_check() {
        let mut state = UpdateState::new("0.1.0", true, true);
        assert!(state.should_auto_check());
        state.set_enabled(false);
        assert!(!state.should_auto_check());
        assert_eq!(state.status, "idle");
        state.set_enabled(true);
        assert!(state.should_auto_check());
    }

    #[test]
    fn progress_without_total_is_indeterminate() {
        let mut state = UpdateState::new("0.1.0", true, true);
        state.on_downloading();
        assert_eq!(state.on_progress(100, None), Some(0.0));
        assert_eq!(state.progress, Some(0.0));
        assert_eq!(state.on_progress(100, Some(0)), Some(0.0));
    }

    #[test]
    fn detects_updater_configuration_and_dev_gating() {
        assert!(!is_updater_configured(""));
        assert!(!is_updater_configured(PUBKEY_PLACEHOLDER));
        assert!(is_updater_configured("RWQ123456realPubKey"));
        assert!(updater_active(false, Some("1"), true));
        assert!(!updater_active(false, None, true));
        assert!(!updater_active(true, None, false));
        assert!(!updater_active(false, None, false));
        assert!(updater_active(true, None, true));
    }
}
