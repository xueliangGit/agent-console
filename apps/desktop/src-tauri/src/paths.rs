use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserPaths {
    pub root: PathBuf,
    pub config_file: PathBuf,
    pub host_data_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub host_log: PathBuf,
    pub desktop_log: PathBuf,
    pub update_log: PathBuf,
}

impl UserPaths {
    pub fn from_root(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let logs_dir = root.join("logs");
        Self {
            config_file: root.join("desktop-config.json"),
            host_data_dir: root.join("host-data"),
            host_log: logs_dir.join("host.log"),
            desktop_log: logs_dir.join("desktop.log"),
            update_log: logs_dir.join("update.log"),
            logs_dir,
            root,
        }
    }

    pub fn resolve() -> Self {
        Self::from_root(default_root())
    }

    pub fn ensure(&self) -> std::io::Result<()> {
        fs::create_dir_all(&self.root)?;
        fs::create_dir_all(&self.host_data_dir)?;
        fs::create_dir_all(&self.logs_dir)?;
        Ok(())
    }

    pub fn log_for(&self, name: &str) -> Option<&Path> {
        match name {
            "host" => Some(&self.host_log),
            "desktop" => Some(&self.desktop_log),
            "update" => Some(&self.update_log),
            _ => None,
        }
    }
}

pub fn default_root() -> PathBuf {
    if let Ok(value) = env::var("AGENT_CONSOLE_DESKTOP_USER_DATA") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if cfg!(target_os = "windows") {
        if let Ok(appdata) = env::var("APPDATA") {
            if !appdata.trim().is_empty() {
                return PathBuf::from(appdata).join("agent-console");
            }
        }
    }
    if cfg!(target_os = "macos") {
        if let Ok(home) = env::var("HOME") {
            if !home.trim().is_empty() {
                return PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("agent-console");
            }
        }
    }
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("agent-console");
        }
    }
    if let Ok(home) = env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join(".config").join("agent-console");
        }
    }
    PathBuf::from(".agent-console")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_user_paths_from_root() {
        let paths = UserPaths::from_root("/tmp/ac-desktop-test");
        assert_eq!(paths.config_file, PathBuf::from("/tmp/ac-desktop-test/desktop-config.json"));
        assert_eq!(paths.host_data_dir, PathBuf::from("/tmp/ac-desktop-test/host-data"));
        assert_eq!(paths.host_log, PathBuf::from("/tmp/ac-desktop-test/logs/host.log"));
        assert_eq!(paths.update_log, PathBuf::from("/tmp/ac-desktop-test/logs/update.log"));
    }

    #[test]
    fn ensure_creates_directories_and_log_lookup() {
        let root = env::temp_dir().join(format!("ac-desktop-paths-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let paths = UserPaths::from_root(&root);
        paths.ensure().unwrap();
        assert!(paths.host_data_dir.is_dir());
        assert!(paths.logs_dir.is_dir());
        assert_eq!(paths.log_for("host"), Some(paths.host_log.as_path()));
        assert_eq!(paths.log_for("nope"), None);
        let _ = fs::remove_dir_all(&root);
    }
}
