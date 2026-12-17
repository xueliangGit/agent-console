use crate::paths::UserPaths;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use url::Url;

fn default_mode() -> String {
    "local".to_string()
}

fn default_port() -> u16 {
    8787
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopConfig {
    pub mode: String,
    pub gateway_url: String,
    pub enroll_secret: String,
    pub host_name: String,
    pub port: u16,
    pub auto_start: bool,
    pub auto_update: bool,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            gateway_url: String::new(),
            enroll_secret: String::new(),
            host_name: String::new(),
            port: default_port(),
            auto_start: false,
            auto_update: default_true(),
        }
    }
}

impl DesktopConfig {
    pub fn normalized(&self) -> Self {
        Self {
            mode: self.mode.trim().to_lowercase(),
            gateway_url: self.gateway_url.trim().trim_end_matches('/').to_string(),
            enroll_secret: self.enroll_secret.trim().to_string(),
            host_name: self.host_name.trim().to_string(),
            port: self.port,
            auto_start: self.auto_start,
            auto_update: self.auto_update,
        }
    }
}

pub fn validate_config(config: &DesktopConfig) -> Result<(), String> {
    if config.mode != "local" && config.mode != "gateway" {
        return Err("模式必须是 local 或 gateway".to_string());
    }
    if config.port == 0 {
        return Err("端口必须在 1-65535 之间".to_string());
    }
    if config.host_name.chars().count() > 128 {
        return Err("主机名不能超过 128 个字符".to_string());
    }
    if config.host_name.contains('\n') || config.host_name.contains('\r') {
        return Err("主机名不能包含换行符".to_string());
    }
    if config.mode == "gateway" {
        let url_text = config.gateway_url.trim();
        if !(url_text.starts_with("http://") || url_text.starts_with("https://")) {
            return Err("网关模式需要填写 http:// 或 https:// 开头的网关地址".to_string());
        }
        if url_text
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
        {
            return Err("网关地址不能包含空格或控制字符".to_string());
        }
        let parsed = Url::parse(url_text)
            .map_err(|_| "网关地址格式不正确，请填写完整地址（如 https://console.example.com）".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("网关模式需要填写 http:// 或 https:// 开头的网关地址".to_string());
        }
        if parsed.host_str().map(|host| host.is_empty()).unwrap_or(true) {
            return Err("网关地址缺少有效主机名".to_string());
        }
        if config.enroll_secret.trim().is_empty() {
            return Err("网关模式需要填写 ENROLL_SECRET".to_string());
        }
    }
    Ok(())
}

pub fn load_config(path: &Path) -> Result<DesktopConfig, String> {
    if !path.exists() {
        return Ok(DesktopConfig::default());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取配置失败: {e}"))?;
    let parsed: DesktopConfig = serde_json::from_str(&raw).map_err(|e| format!("解析配置失败: {e}"))?;
    let config = parsed.normalized();
    validate_config(&config)?;
    Ok(config)
}

pub fn backup_corrupt_config(path: &Path) -> Option<PathBuf> {
    if !path.exists() {
        return None;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    let backup = path.with_extension(format!("json.corrupt.{stamp}"));
    if fs::rename(path, &backup).is_ok() {
        Some(backup)
    } else {
        None
    }
}

fn replace_config_file(tmp: &Path, path: &Path) -> Result<(), String> {
    match fs::rename(tmp, path) {
        Ok(()) => Ok(()),
        Err(first) => {
            #[cfg(windows)]
            {
                let backup = path.with_extension(format!("json.bak.{}", std::process::id()));
                let had_old = path.exists();
                if had_old {
                    if let Err(err) = fs::rename(path, &backup) {
                        let _ = fs::remove_file(tmp);
                        return Err(format!("保存配置失败: {first}; 备份旧配置失败: {err}"));
                    }
                }
                match fs::rename(tmp, path) {
                    Ok(()) => {
                        let _ = fs::remove_file(&backup);
                        Ok(())
                    }
                    Err(err) => {
                        if had_old {
                            let _ = fs::rename(&backup, path);
                        }
                        let _ = fs::remove_file(tmp);
                        Err(format!("保存配置失败: {err}"))
                    }
                }
            }
            #[cfg(not(windows))]
            {
                let _ = fs::remove_file(tmp);
                Err(format!("保存配置失败: {first}"))
            }
        }
    }
}

pub fn save_config(path: &Path, config: &DesktopConfig) -> Result<DesktopConfig, String> {
    let normalized = config.normalized();
    validate_config(&normalized)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(&normalized).map_err(|e| format!("序列化配置失败: {e}"))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    {
        let mut options = fs::OpenOptions::new();
        options.create(true).write(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(|e| format!("写入配置失败: {e}"))?;
        file.write_all(json.as_bytes()).map_err(|e| format!("写入配置失败: {e}"))?;
        file.write_all(b"\n").map_err(|e| format!("写入配置失败: {e}"))?;
        file.sync_all().map_err(|e| format!("同步配置失败: {e}"))?;
    }
    replace_config_file(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(normalized)
}

pub fn host_config_changed(a: &DesktopConfig, b: &DesktopConfig) -> bool {
    let a = a.normalized();
    let b = b.normalized();
    a.mode != b.mode
        || a.gateway_url != b.gateway_url
        || a.enroll_secret != b.enroll_secret
        || a.host_name != b.host_name
        || a.port != b.port
}

pub fn host_env(config: &DesktopConfig, paths: &UserPaths) -> Vec<(String, String)> {
    let config = config.normalized();
    let mut env = vec![
        ("AGENT_CONSOLE_AUTOSTART".to_string(), "1".to_string()),
        (
            "AGENT_CONSOLE_DATA_DIR".to_string(),
            paths.host_data_dir.to_string_lossy().to_string(),
        ),
        ("AGENT_CONSOLE_PORT".to_string(), config.port.to_string()),
        ("AGENT_CONSOLE_HOST".to_string(), "127.0.0.1".to_string()),
        ("NODE_NO_WARNINGS".to_string(), "1".to_string()),
    ];
    if !config.host_name.is_empty() {
        env.push(("AGENT_CONSOLE_NAME".to_string(), config.host_name));
    }
    if config.mode == "gateway" {
        env.push(("AGENT_CONSOLE_GATEWAY_URL".to_string(), config.gateway_url));
        env.push(("AGENT_CONSOLE_ENROLL_SECRET".to_string(), config.enroll_secret));
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ac-desktop-config-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn default_config_is_local_and_valid() {
        let cfg = DesktopConfig::default();
        assert_eq!(cfg.mode, "local");
        assert_eq!(cfg.port, 8787);
        assert!(validate_config(&cfg).is_ok());
    }

    #[test]
    fn missing_file_returns_default() {
        let dir = temp_dir("missing");
        let cfg = load_config(&dir.join("desktop-config.json")).unwrap();
        assert_eq!(cfg, DesktopConfig::default());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn save_and_load_roundtrip_normalizes_fields() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("desktop-config.json");
        let input = DesktopConfig {
            mode: " GATEWAY ".into(),
            gateway_url: " https://console.example.com/ ".into(),
            enroll_secret: " secret ".into(),
            host_name: " my-mac ".into(),
            port: 9001,
            auto_start: true,
            auto_update: false,
        };
        let saved = save_config(&path, &input).unwrap();
        assert_eq!(saved.mode, "gateway");
        assert_eq!(saved.gateway_url, "https://console.example.com");
        assert_eq!(saved.enroll_secret, "secret");
        assert_eq!(saved.host_name, "my-mac");
        let loaded = load_config(&path).unwrap();
        assert_eq!(loaded, saved);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn gateway_mode_requires_url_and_secret() {
        let mut cfg = DesktopConfig { mode: "gateway".into(), ..Default::default() };
        assert!(validate_config(&cfg).is_err());
        cfg.gateway_url = "ftp://bad".into();
        assert!(validate_config(&cfg).is_err());
        cfg.gateway_url = "https://console.example.com".into();
        assert!(validate_config(&cfg).is_err());
        cfg.gateway_url = "https://".into();
        cfg.enroll_secret = "s3cret".into();
        assert!(validate_config(&cfg).is_err());
        cfg.gateway_url = "https://console.example.com/path with space".into();
        assert!(validate_config(&cfg).is_err());
        cfg.gateway_url = "https://console example.com".into();
        assert!(validate_config(&cfg).is_err());
        cfg.gateway_url = "https://console.example.com".into();
        assert!(validate_config(&cfg).is_ok());
    }

    #[test]
    fn backup_corrupt_config_preserves_original_content() {
        let dir = temp_dir("corrupt-backup");
        let path = dir.join("desktop-config.json");
        fs::write(&path, "{bad-json").unwrap();
        let backup = backup_corrupt_config(&path).unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read_to_string(&backup).unwrap(), "{bad-json");
        assert!(backup_corrupt_config(&path).is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn save_overwrites_existing_config_without_leftover_tmp_files() {
        let dir = temp_dir("overwrite");
        let path = dir.join("desktop-config.json");
        let mut first = DesktopConfig::default();
        first.host_name = "first".into();
        save_config(&path, &first).unwrap();
        let mut second = DesktopConfig::default();
        second.host_name = "second".into();
        save_config(&path, &second).unwrap();
        assert_eq!(load_config(&path).unwrap().host_name, "second");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name != "desktop-config.json")
            .collect();
        assert!(leftovers.is_empty(), "存在残留临时文件: {leftovers:?}");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn invalid_mode_and_port_rejected() {
        let cfg = DesktopConfig { mode: "cloud".into(), ..Default::default() };
        assert!(validate_config(&cfg).is_err());
        let cfg = DesktopConfig { port: 0, ..Default::default() };
        assert!(validate_config(&cfg).is_err());
    }

    #[test]
    fn corrupt_config_returns_error() {
        let dir = temp_dir("corrupt");
        let path = dir.join("desktop-config.json");
        fs::write(&path, "{not-json").unwrap();
        assert!(load_config(&path).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn detects_host_affecting_changes() {
        let base = DesktopConfig::default();
        let mut next = base.clone();
        next.auto_update = false;
        next.auto_start = true;
        assert!(!host_config_changed(&base, &next));
        next.mode = "gateway".into();
        assert!(host_config_changed(&base, &next));
        let mut port = base.clone();
        port.port = 8788;
        assert!(host_config_changed(&base, &port));
    }

    #[test]
    fn builds_host_env_for_local_and_gateway() {
        let paths = UserPaths::from_root("/tmp/ac-env-test");
        let local = host_env(&DesktopConfig::default(), &paths);
        assert!(local.contains(&("AGENT_CONSOLE_AUTOSTART".into(), "1".into())));
        assert!(local.contains(&("AGENT_CONSOLE_DATA_DIR".into(), "/tmp/ac-env-test/host-data".into())));
        assert!(local.contains(&("AGENT_CONSOLE_PORT".into(), "8787".into())));
        assert!(!local.iter().any(|(k, _)| k == "AGENT_CONSOLE_GATEWAY_URL"));
        let gateway = host_env(
            &DesktopConfig {
                mode: "gateway".into(),
                gateway_url: "https://gw.example.com".into(),
                enroll_secret: "secret".into(),
                ..Default::default()
            },
            &paths,
        );
        assert!(gateway.contains(&("AGENT_CONSOLE_GATEWAY_URL".into(), "https://gw.example.com".into())));
        assert!(gateway.contains(&("AGENT_CONSOLE_ENROLL_SECRET".into(), "secret".into())));
    }
}
